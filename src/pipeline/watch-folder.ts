// Watch-folder ingest (issue #16).
//
// When a file is uploaded directly to the MinIO source bucket (bypassing the
// API upload route — e.g. an operator drops a file via mc/rclone or another
// system writes into a workspace prefix), the watch-folder service detects it
// and creates an asset record so the object becomes a first-class asset that
// flows through the rest of the pipeline (ffprobe metadata extraction, etc.).
//
// Two detection strategies, preferred in order:
//   1. MinIO bucket notifications — `listenBucketNotification` streams
//      `s3:ObjectCreated:*` events. This is event-driven (low latency, no
//      polling load) and is the primary path.
//   2. Polling fallback — if notification streaming is unavailable on the
//      deployment (some S3-compatible backends do not expose it), we poll
//      `listObjectsV2` every WATCH_FOLDER_POLL_INTERVAL_SECONDS and diff
//      against the set of keys we have already processed.
//
// Key model: WorkspaceStorage stores objects under `<workspaceId>/<localKey>`
// (see data/storage.ts + guard.objectPrefix). The watch-folder parses the
// leading path segment as the workspaceId and the remainder as the
// workspace-local object key, which is what the asset record + onObjectStored
// callback expect.
//
// Idempotency: an in-memory set of processed keys prevents duplicate asset
// creation within a single process lifetime. On restart we re-scan the bucket;
// objects uploaded through the normal API route already have an asset record,
// but the watch-folder has no cross-process memory, so it would re-create
// assets for keys it ingested before the restart. To avoid that we ONLY ingest
// keys that look like direct drops, NOT keys under the API's own `sources/`
// prefix (those already have asset records created by the upload route). This
// keeps the feature additive and safe to enable alongside the upload route.
//
// Resilience: a bad/unparseable object key (e.g. one with no workspace prefix)
// is logged and skipped — the service never crashes on a single bad object.
//
// Stack identity (issue #1099): one instance watches ONE bucket on ONE client,
// so on a multi-stack installation there is one instance PER provisioned stack
// (wired by services/watch-folder-wiring.ts). Each instance is handed a
// `runInStackContext` wrapper that runs its ingest inside that stack's identity,
// so the assets it creates are written to the stack whose bucket received the
// file rather than to the first listed stack.

import type { Client as MinioClient } from 'minio';
import type { AssetRepository } from '../data/asset-repo.js';
import type { StorageQuotaGuard } from '../data/storage-quota.js';

// Logger surface we depend on (subset of Fastify's logger). Injected so the
// service stays decoupled from Fastify and is trivial to stub in tests.
export type WatchFolderLogger = {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
};

export const DEFAULT_POLL_INTERVAL_SECONDS = 30;

// Resolve the configured poll interval (12-factor: config via env). Falls back
// to the 30s default when unset or invalid.
export function pollIntervalSeconds(): number {
  const raw = process.env['WATCH_FOLDER_POLL_INTERVAL_SECONDS'];
  if (!raw) return DEFAULT_POLL_INTERVAL_SECONDS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_POLL_INTERVAL_SECONDS;
}

// Opt-in flag. The service is disabled by default; an operator must set
// WATCH_FOLDER_ENABLED=true to turn it on.
export function watchFolderEnabled(): boolean {
  return process.env['WATCH_FOLDER_ENABLED'] === 'true';
}

// The object-storage connection variable watch-folder ingest depends on. Named
// as a constant so the fail-loud error message and the config check reference
// the exact same symbol (no drift between the check and the message).
export const WATCH_FOLDER_STORAGE_ENV_VAR = 'MINIO_URL';

// The ingest method name surfaced in the fail-loud error (matches
// AssetSourceMethod 'watch-folder' in data/asset-repo.ts).
export const WATCH_FOLDER_INGEST_METHOD = 'watch-folder';

// Outcome of validating watch-folder config at startup (issue #642). The three
// cases are mutually exclusive:
//   - 'disabled'      — WATCH_FOLDER_ENABLED is not 'true'; the feature is off
//                       by design, so there is nothing to warn about.
//   - 'misconfigured' — the operator turned the feature ON (WATCH_FOLDER_ENABLED
//                       =true) but the required object-storage connection
//                       variable is ABSENT. This is the silent-no-op trap: the
//                       feature was requested but cannot run. The caller MUST
//                       fail loud (log a clear, actionable error naming the
//                       missing config + affected ingest method) rather than
//                       silently doing nothing.
//   - 'ready'         — enabled AND the storage variable is present, so the
//                       service can be wired and started.
export type WatchFolderConfigState = 'disabled' | 'misconfigured' | 'ready';

// Classify watch-folder ingest config (issue #642). PURE + exported for unit
// testing: takes the two inputs explicitly rather than reading the environment,
// so a test can drive every branch deterministically.
//   - enabled:        whether WATCH_FOLDER_ENABLED=true (see watchFolderEnabled).
//   - storagePresent: whether the required object-storage connection is present
//                     (MINIO_URL set OR a provisioned parameter store — the same
//                     `storageAvailable` signal main.ts already computes).
export function classifyWatchFolderConfig(
  enabled: boolean,
  storagePresent: boolean
): WatchFolderConfigState {
  if (!enabled) return 'disabled';
  return storagePresent ? 'ready' : 'misconfigured';
}

// Build the clear, actionable error message for the misconfigured case (issue
// #642). NAMES the missing configuration variable and the ingest method it
// affects, per the acceptance criteria, so an operator can act without reading
// source or guessing. Pure + exported so the message is asserted verbatim in a
// test and reused by both the log line and any future status surface (#644).
export function watchFolderMisconfiguredMessage(): string {
  return (
    `${WATCH_FOLDER_INGEST_METHOD} ingest is enabled ` +
    `(WATCH_FOLDER_ENABLED=true) but the required object-storage connection ` +
    `variable ${WATCH_FOLDER_STORAGE_ENV_VAR} is not set — ${WATCH_FOLDER_INGEST_METHOD} ` +
    `ingest is UNAVAILABLE and will ingest nothing. Set ${WATCH_FOLDER_STORAGE_ENV_VAR} ` +
    `to the object-storage endpoint, or unset WATCH_FOLDER_ENABLED to disable ` +
    `${WATCH_FOLDER_INGEST_METHOD} ingest.`
  );
}

// Object keys created by the direct-upload route live under `sources/...`
// (see routes/asset-upload.sourceObjectKey). Those already have an asset
// record, so the watch-folder ignores them to avoid duplicating assets for
// objects the API itself wrote.
const API_MANAGED_LOCAL_PREFIX = 'sources/';

// Validate a bucket object key. Objects are stored directly under their local
// key (OSC provides structural isolation — no workspace prefix). Rejects
// leading/trailing slashes (folder markers). Pure + exported for unit testing.
export function parseObjectKey(
  fullKey: string
): { localKey: string } | undefined {
  if (fullKey.length === 0 || fullKey.startsWith('/') || fullKey.endsWith('/')) {
    return undefined;
  }
  return { localKey: fullKey };
}

export type WatchFolderOptions = {
  client: MinioClient;
  bucket: string;
  repository: AssetRepository;
  log: WatchFolderLogger;
  // Same callback the upload route fires post-upload (issue #6 ffprobe). When
  // provided, a newly ingested object triggers fire-and-forget extraction.
  // `stackName` is the asset's PERSISTED stack identity (`Asset.stackName`,
  // issue #1097), passed for symmetry with the upload route
  // (src/routes/asset-upload.ts) so the detached continuation re-enters the
  // stack the asset was actually written to instead of relying on the ambient
  // context it happens to inherit from the sweep. Undefined on a watch-folder
  // asset created with no ambient stack, which keeps today's behaviour.
  onObjectStored?: (
    assetId: string,
    objectKey: string,
    storage?: undefined,
    stackName?: string
  ) => void;
  // Operator-configured total storage cap (issue #579, ADR-020). Watch-folder
  // ingest is an operator/other-system dropping bytes DIRECTLY into the bucket,
  // bypassing the API — the bytes already exist and there is nothing to reject
  // at admission. So for this path the cap is maintained by ACCOUNTING: when a
  // direct-drop object is ingested we record its statObject size as a committed
  // delta on the running total, so it correctly reduces headroom for subsequent
  // API ingests (and the reconciliation sweep is the ground-truth backstop).
  // Absent => no accounting, behaviour unchanged (opt-in).
  quota?: StorageQuotaGuard;
  // Run every ingest side-effect inside the stack identity this watcher belongs
  // to (issue #1099). One instance is wired PER provisioned stack
  // (services/watch-folder-wiring.ts), and `repository` is the stack-delegating
  // PerWorkspaceAssetRepository, which keys on the ambient request stack
  // (services/request-stack-context.ts `currentRequestStackName`). main.ts
  // supplies `runWithRequestStack(stackName, fn)` here so the asset + job
  // documents a drop produces are written to the SAME stack whose source bucket
  // the file was dropped into, instead of the first listed stack. Absent =>
  // `fn()` is called directly, which is the pre-#1099 default-stack behaviour
  // (the single-stack and env-override paths).
  runInStackContext?: <T>(fn: () => Promise<T>) => Promise<T>;
  // Polling cadence; defaults to the env-derived value.
  pollIntervalMs?: number;
  // Injectable timers for fast, deterministic tests.
  setIntervalFn?: (handler: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (handle: ReturnType<typeof setInterval>) => void;
};

export class WatchFolderService {
  private readonly client: MinioClient;
  private bucket: string;
  private readonly repo: AssetRepository;
  private readonly log: WatchFolderLogger;
  private readonly onObjectStored?: (
    assetId: string,
    objectKey: string,
    storage?: undefined,
    stackName?: string
  ) => void;
  private readonly quota?: StorageQuotaGuard;
  private readonly runInStackContext: <T>(fn: () => Promise<T>) => Promise<T>;
  private readonly pollIntervalMs: number;
  private readonly setIntervalFn: (handler: () => void, ms: number) => ReturnType<typeof setInterval>;
  private readonly clearIntervalFn: (handle: ReturnType<typeof setInterval>) => void;

  // Keys we have already turned into assets this process lifetime.
  private readonly processed = new Set<string>();
  private running = false;
  private pollHandle?: ReturnType<typeof setInterval>;
  // The active notification stream (MinIO EventEmitter-like). Typed loosely
  // because the minio types model it as a NodeJS.EventEmitter.
  private notificationStream?: { stop?: () => void };

  constructor(opts: WatchFolderOptions) {
    this.client = opts.client;
    this.bucket = opts.bucket;
    this.repo = opts.repository;
    this.log = opts.log;
    this.onObjectStored = opts.onObjectStored;
    this.quota = opts.quota;
    this.runInStackContext = opts.runInStackContext ?? ((fn) => fn());
    this.pollIntervalMs = opts.pollIntervalMs ?? pollIntervalSeconds() * 1000;
    this.setIntervalFn = opts.setIntervalFn ?? ((h, ms) => setInterval(h, ms));
    this.clearIntervalFn = opts.clearIntervalFn ?? ((handle) => clearInterval(handle));
  }

  isRunning(): boolean {
    return this.running;
  }

  processedCount(): number {
    return this.processed.size;
  }

  // The bucket currently being watched. Callers (e.g. the storage router's
  // per-bucket toggle) read this to decide whether the watch-folder is active
  // on a given bucket.
  currentBucket(): string {
    return this.bucket;
  }

  // Repoint the watcher at a different source bucket. Stops the current watcher
  // (detaching any notification listener + poll timer), swaps the bucket, and
  // restarts if it was running so the change takes effect immediately. A no-op
  // when the bucket is unchanged. The processed-key set is cleared so the new
  // bucket is scanned from scratch (its keys are independent of the old one).
  setBucket(bucket: string): void {
    if (bucket === this.bucket) return;
    const wasRunning = this.running;
    if (wasRunning) this.stop();
    this.bucket = bucket;
    this.processed.clear();
    if (wasRunning) this.start();
  }

  // Begin watching. Tries to attach a bucket-notification listener; if that is
  // unavailable (the SDK call throws or the backend does not support it) it
  // falls back to polling. Always also runs an initial poll so objects already
  // present (or dropped while the service was down) are picked up promptly.
  start(): void {
    if (this.running) return;
    this.running = true;

    this.attachNotificationListener();

    // Kick off an immediate scan, then schedule periodic polling. The poll is
    // cheap (a prefix-less listing diffed against the processed set) and also
    // serves as a safety net for any notification the listener missed.
    void this.poll();
    this.pollHandle = this.setIntervalFn(() => void this.poll(), this.pollIntervalMs);

    this.log.info(
      { bucket: this.bucket, pollIntervalMs: this.pollIntervalMs },
      'watch-folder ingest started'
    );
  }

  // Stop watching: detach the notification listener and clear the poll timer.
  stop(): void {
    if (!this.running) return;
    this.running = false;
    if (this.pollHandle) {
      this.clearIntervalFn(this.pollHandle);
      this.pollHandle = undefined;
    }
    if (this.notificationStream?.stop) {
      try {
        this.notificationStream.stop();
      } catch {
        // Best-effort detach; nothing more to do on teardown.
      }
    }
    this.notificationStream = undefined;
    this.log.info({ bucket: this.bucket }, 'watch-folder ingest stopped');
  }

  // Attach a MinIO bucket-notification listener for object-created events. Any
  // failure here is non-fatal: we log and rely on the polling fallback.
  private attachNotificationListener(): void {
    const listen = (
      this.client as unknown as {
        listenBucketNotification?: (
          bucket: string,
          prefix: string,
          suffix: string,
          events: string[]
        ) => { on: (event: string, cb: (record: unknown) => void) => void; stop?: () => void };
      }
    ).listenBucketNotification;
    if (typeof listen !== 'function') {
      this.log.warn(
        { bucket: this.bucket },
        'listenBucketNotification unavailable — using polling only'
      );
      return;
    }
    try {
      const emitter = listen.call(this.client, this.bucket, '', '', ['s3:ObjectCreated:*']);
      emitter.on('notification', (record: unknown) => {
        const key = extractKeyFromNotification(record);
        if (key) void this.ingestKey(key);
      });
      emitter.on('error', (err: unknown) => {
        this.log.warn({ err, bucket: this.bucket }, 'watch-folder notification stream error');
      });
      this.notificationStream = emitter;
    } catch (err) {
      this.log.warn(
        { err, bucket: this.bucket },
        'failed to attach bucket-notification listener — using polling only'
      );
    }
  }

  // List the bucket and ingest any not-yet-processed object. Never throws: a
  // listing error is logged so the periodic poll keeps running.
  async poll(): Promise<void> {
    try {
      const keys = await this.listAllKeys();
      for (const key of keys) {
        if (!this.processed.has(key)) {
          await this.ingestKey(key);
        }
      }
    } catch (err) {
      this.log.warn({ err, bucket: this.bucket }, 'watch-folder poll failed');
    }
  }

  private listAllKeys(): Promise<string[]> {
    return new Promise<string[]>((resolve, reject) => {
      const keys: string[] = [];
      const stream = this.client.listObjectsV2(this.bucket, '', true);
      stream.on('data', (obj) => {
        if (obj.name) keys.push(obj.name);
      });
      stream.on('end', () => resolve(keys));
      stream.on('error', reject);
    });
  }

  // Turn one bucket object key into an asset (idempotent + defensive). Marks the
  // key processed before any awaited work so a concurrent notification + poll
  // for the same key cannot double-create. NEVER throws.
  async ingestKey(fullKey: string): Promise<void> {
    if (this.processed.has(fullKey)) return;

    const parsed = parseObjectKey(fullKey);
    if (!parsed) {
      this.log.warn({ key: fullKey }, 'watch-folder: skipping unparseable object key');
      this.processed.add(fullKey); // do not retry a permanently-bad key every poll
      return;
    }

    // Ignore objects the API's own upload route manages; they already have an
    // asset record (see file header).
    if (parsed.localKey.startsWith(API_MANAGED_LOCAL_PREFIX)) {
      this.processed.add(fullKey);
      return;
    }

    // Reserve the key first so a racing poll/notification is a no-op.
    this.processed.add(fullKey);

    try {
      // EVERY side-effect below runs inside this watcher's stack identity
      // (issue #1099): the repository writes, the quota accounting, and the
      // fire-and-forget onObjectStored continuation — which itself resolves this
      // stack's object storage synchronously from the ambient stack name
      // (main.ts `storageFor` -> makeRequestScopedStorageFactory). Wrapping the
      // whole block, rather than each call, keeps the document writes and the
      // byte reads on one stack even for work detached with `void` inside
      // onObjectStored (AsyncLocalStorage propagates along the async chain).
      await this.runInStackContext(async () => {
        const name = parsed.localKey.split('/').pop() || parsed.localKey;
        // Immutable creator (issue #1370, completing #1369). CHOSEN BEHAVIOUR:
        // watch-folder ingest records `createdBy: null`, written EXPLICITLY here
        // so it reads as a decision rather than an omission.
        //
        // Why null and not a principal: there is no calling principal on this
        // path (a bucket notification or a poll tick, not a request — so
        // `getActingPrincipal`, the single mechanism the request-bound create
        // paths use, has no request to resolve), AND the configuration that owns
        // the watcher names no service principal to fall back on. Verified
        // against the whole config surface: `WatchFolderOptions` (this file) has
        // no principal/owner member; the boot wiring is environment-only
        // (`WATCH_FOLDER_ENABLED` + `MINIO_URL`, see watchFolderEnabled and
        // WATCH_FOLDER_STORAGE_ENV_VAR above, wired in src/main.ts) and the
        // per-stack wiring passes only client/bucket
        // (`reconcileWatchFolders`, src/services/watch-folder-wiring.ts); the
        // per-bucket toggle route is a transient in-memory switch over
        // `setBucket`/`start`/`stop` that persists no owner
        // (src/routes/storage.ts). Inventing an id here ("system", the operator
        // principal) would fabricate an identity the auth model does not define
        // (ADR-018 decision 1 / the #551 spike) — the same reason the audit model
        // records a system-origin mutation with `principalId: null`
        // (`originActor`, src/data/audit-emit.ts).
        //
        // CONTRACT: `CreateAssetInput.createdBy` (`CreatedBy | null |
        // undefined`) and `normalizeCreatedBy` (src/data/asset-repo.ts) — `null`
        // stores NO creator, so the asset reads `createdBy: null`, the documented
        // "no creator recorded" value on the read contract.
        const asset = await this.repo.create({
          name,
          objectKey: parsed.localKey,
          createdBy: null
        });
        // Account the direct-drop bytes against the running total (issue #579).
        // Best-effort: a stat failure must not abort ingest (the reconciliation
        // sweep is the backstop), so it is caught and logged.
        if (this.quota) {
          try {
            const stat = await this.client.statObject(this.bucket, fullKey);
            await this.quota.recordDelta(stat.size ?? 0);
          } catch (err) {
            this.log.warn({ err, key: fullKey }, 'watch-folder: quota accounting failed');
          }
        }
        // Advance to processing and fire metadata extraction, mirroring the
        // upload route's post-upload behaviour.
        await this.repo.update(asset.id, { status: 'processing' });
        // The asset's own persisted stack (issue #1097), not the ambient
        // context. Under the per-stack wiring (issue #1099) the two now agree
        // by construction: `create` above ran inside this watcher's
        // `runInStackContext`, so asset-repo.ts stamped `stackName` from
        // `currentDocumentStackName()` — i.e. the stack whose source bucket
        // received the drop. Passing the PERSISTED value keeps the detached
        // continuation correct even for the env-override/no-context path, where
        // `runInStackContext` is the identity wrapper.
        // `storage` stays undefined: the watch-folder has no per-request storage
        // handle, and the callback falls back to its own `storageFor()` resolved
        // INSIDE the stack this argument re-enters.
        this.onObjectStored?.(asset.id, parsed.localKey, undefined, asset.stackName);
        this.log.info(
          { assetId: asset.id, objectKey: parsed.localKey },
          'watch-folder: ingested direct-drop object'
        );
      });
    } catch (err) {
      // Un-reserve so a later poll can retry a transient failure.
      this.processed.delete(fullKey);
      this.log.error({ err, key: fullKey }, 'watch-folder: failed to ingest object');
    }
  }
}

// Extract the object key from a MinIO bucket-notification record. The record
// follows the S3 event shape: { Records: [{ s3: { object: { key } } }] }. S3
// URL-encodes the key (spaces -> '+', etc.); we decode it. Returns undefined
// for an unexpected shape so a malformed event is skipped rather than crashing.
export function extractKeyFromNotification(record: unknown): string | undefined {
  const r = record as {
    Records?: { s3?: { object?: { key?: string } } }[];
    s3?: { object?: { key?: string } };
  };
  // MinIO emits one record per 'notification' event, but be lenient about
  // whether it is wrapped in a Records array or delivered bare.
  const s3 = r?.s3 ?? r?.Records?.[0]?.s3;
  const rawKey = s3?.object?.key;
  if (typeof rawKey !== 'string' || rawKey.length === 0) return undefined;
  try {
    return decodeURIComponent(rawKey.replace(/\+/g, ' '));
  } catch {
    return rawKey;
  }
}
