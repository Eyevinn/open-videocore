import type { FastifyPluginAsync } from 'fastify';
import type {
  ZodTypeProvider
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  Context,
  createInstance,
  getInstance,
  getPortsForInstance,
  saveSecret
} from '@osaas/client-core';
// Readiness waits go through this bounded helper, NOT @osaas/client-core's
// waitForInstanceReady (issue #1038). The SDK helper has no deadline and does
// not wrap its getInstanceHealth call in a try (lib/core.js:343-353, v0.24.0),
// so one transient `fetch failed` mid-wait aborted the entire stack provision.
import {
  DEFAULT_INSTANCE_READY_POLL_INTERVAL_MS,
  DEFAULT_INSTANCE_READY_TIMEOUT_MS,
  waitForInstanceReadyBounded
} from '../services/instance-readiness.js';
import { Client as MinioClient } from 'minio';
import nano from 'nano';
// The jobs listing's covering index, created here with the admin credential
// (#1346 review finding 2) from the single definition the reader uses.
import { JOBS_LIST_INDEX } from '../data/couch-job-repo.js';
import {
  deprovisionStack,
  deprovisionStackFromConfig,
  foldTeardownResults,
  type ServiceTeardownResult,
  type StackTeardownResult
} from '../services/deprovision.js';
import {
  type ParamStore,
  type StackConfig,
  type StorageBackendConfig,
  NonRetryableParamStoreError,
  isReadyStack,
  stripCredentials,
  LEGACY_STACK_CREATED_AT
} from '../services/param-store.js';
import { STACK_CONFIG_NAMESPACE } from '../services/workspace-stack.js';
// Re-enter the just-provisioned stack when seeding its profile store (issue
// #1164): the seed resolves the ambient stack, and a provision request names the
// new stack in its body rather than in X-Stack-Name.
import { runWithRequestStack } from '../services/request-stack-context.js';
import {
  AUTO_SUBTITLES_SERVICE_ID,
  OBJECT_STORE_SERVICE_ID,
  PACKAGER_SERVICE_ID,
  QUEUE_SERVICE_ID,
  STACK_SERVICES
} from '../services/stack.js';
// The configured default object store for NEW stacks (issue #1403). This route
// is the write side: it records the resolved id on every stack it provisions.
import {
  objectStoreProvisionRefusal,
  resolveDefaultObjectStoreServiceId
} from '../services/object-store-service-id.js';
import {
  LEGACY_OBJECT_STORE_ACCESS_KEY_ID,
  MINIMUM_OBJECT_STORE_SEED_ENTROPY_BITS,
  MINIMUM_OBJECT_STORE_SEED_LENGTH,
  assessObjectStoreCredentialSeed,
  newObjectStoreCredentialGeneration,
  planObjectStoreCredential,
  type ObjectStoreCredentialPlan
} from '../services/object-store-credentials.js';
import {
  packagerOscApiFromContext,
  packagerTeardownAsServiceResults,
  teardownOnDemandPackager,
  type PackagerTeardownResult
} from '../services/packager-provisioning.js';
// The profiles bucket name and its anonymous-read policy document are owned by
// the publisher module (ADR-026 D1/D3, issue #1207) and imported here rather
// than re-declared, so the bucket provisioning below and the publish path can
// never drift about which bucket is served or which policy it carries.
import {
  PROFILES_BUCKET,
  profilesBucketAnonymousReadPolicy
} from '../services/profile-index-publisher.js';
import { computeStackReadiness } from '../services/stack-readiness.js';
// Custom source/packaged bucket support (issue #1301). The default bucket names,
// the `HONOUR_CUSTOM_BUCKETS` flag reader, the per-run bucket resolution and the
// two fail-loud finding sets all live in one module so the provision route and
// the runtime bindings share a single definition.
import {
  DEFAULT_PACKAGED_BUCKET,
  DEFAULT_SOURCE_BUCKET,
  bindStackBuckets,
  bucketRebindRejections,
  honourCustomBucketsEnabled,
  identicalBucketRejections,
  resolveStackBuckets,
  validateCustomBucketSupport
} from '../services/custom-buckets.js';
import {
  checkStackReachability,
  type StackReachabilityDeps,
  type StackReachabilityResult
} from '../services/stack-reachability.js';
import {
  EXTERNAL_STORAGE_SERVICE_IDS,
  type ExternalStorageCredentials,
  type ServiceCredentialMapping,
  encoreCredentialMapping,
  ffmpegS3CredentialMapping
} from '../services/external-storage-credentials.js';
import type { OperationStore } from '../services/operation-store.js';
import {
  resolveTeardownBounds,
  withTeardownTimeout,
  type TeardownBoundsOverrides
} from '../services/teardown-bounds.js';
import type { WorkspaceEncoreScalerRegistry } from '../encore-scaler/workspace-registry.js';

// Buckets created on the freshly provisioned MinIO instance. These names are
// referenced by Encore (input/source) and, downstream, by the on-demand Encore
// packager (OutputFolder) when packaging is first executed (epic #226).
//
// These are the DEFAULTS. Since issue #1301 the operator may name a different
// bucket per role (`sourceStorage.bucket` / `packagedStorage.bucket`) and, with
// `HONOUR_CUSTOM_BUCKETS` on, that name is what this run creates and persists —
// see requiredBucketsFor() and services/custom-buckets.ts. The single source of
// truth for the default names is that module, so the provision route and the
// runtime bindings cannot disagree about them.
const SOURCE_BUCKET = DEFAULT_SOURCE_BUCKET;
const PACKAGED_BUCKET = DEFAULT_PACKAGED_BUCKET;

// The object store this route can actually CREATE: the `storage` entry of
// STACK_SERVICES, the single source of truth for what a provision run creates.
// The fallback keeps this total for the type checker only; STACK_SERVICES
// always carries a storage role.
const PROVISIONABLE_OBJECT_STORE_SERVICE_ID: string =
  STACK_SERVICES.find((s) => s.role === 'storage')?.serviceId ??
  OBJECT_STORE_SERVICE_ID;

// The object-store serviceId this route RECORDS on every stack it provisions
// (issue #1403, StackConfig.objectStoreServiceId): the deployment's configured
// default for new stacks, DEFAULT_OBJECT_STORE_SERVICE_ID. Read at module scope
// so an unrecognised value refuses startup (the same refusal main.ts makes) and
// so one run cannot record a different id from another.
//
// Setting the variable therefore changes what new stacks record — before this
// the resolved default was only logged and the record was pinned to the legacy
// id, which is what review finding 1 on PR #1407 rejected.
//
// It does NOT change what is created. The create call below carries the legacy
// object store's own create body, and the create/namespace mapping for any
// other accepted id needs live catalog introspection, which is deferred to the
// #1401 consumer tickets (#1404/#1405). So a configured default this route
// cannot create is REFUSED per request (objectStoreRecordRefusal) rather
// than recorded against an instance of a different service: a stack whose
// record named a store it was not built on would send every later reader to the
// wrong place, the silent mis-route ADR-027 / #1093 forbid.
const PROVISIONED_OBJECT_STORE_SERVICE_ID: string =
  resolveDefaultObjectStoreServiceId();

// Whether this build may provision at all with the configured default: the
// record and the created instance are one fact, and this route may not split
// them. The rule and its message live in services/object-store-service-id.ts
// (objectStoreProvisionRefusal) so they are unit-testable; undefined means the
// two agree (the normal case: the variable is unset, or set to the legacy id).
function objectStoreRecordRefusal(): string | undefined {
  return objectStoreProvisionRefusal(
    PROVISIONED_OBJECT_STORE_SERVICE_ID,
    PROVISIONABLE_OBJECT_STORE_SERVICE_ID
  );
}

// The two buckets a provisioned stack CANNOT work without: ingest lands in the
// source bucket and packaged output lands in the packaged bucket, so a failure
// to create either must fail the provision. The profiles bucket
// (PROFILES_BUCKET, issue #1208) is deliberately NOT in this list — it has a
// working fallback (ADR-026 D2) and is therefore created best-effort below.
//
// Per-run rather than a constant since #1301: the required set is whatever
// buckets THIS stack is bound to. De-duplicated, because an operator may name
// the SAME bucket for both roles and `makeBucket` on an existing bucket is a
// pointless second round-trip (bucketExists already makes the loop idempotent).
export function requiredBucketsFor(buckets: {
  sourceBucket: string;
  packagedBucket: string;
}): string[] {
  return [...new Set([buckets.sourceBucket, buckets.packagedBucket])];
}

// Sensitive credentials are supplied by the operator as environment variables
// (ADR-002, 12-factor config) — never in the request body. During provisioning
// each value is registered as a per-service OSC secret and referenced via
// {{secrets.<name>}}; the literal value never reaches a createInstance body.
// Optional external S3-compatible storage block (issue #211). When supplied for
// a role (source or packaged), the stack uses this operator-provided bucket
// instead of the per-stack MinIO default. `secretAccessKey`/`sessionToken` are
// secrets: they are validated here but NEVER echoed in a response and NEVER
// written to the parameter store (only the non-secret coordinates are). Actual
// credential injection into services is the follow-up sub-issue (#212).
const externalStorageSchema = z.object({
  // Honoured only when the API runs with HONOUR_CUSTOM_BUCKETS enabled (issue
  // #1301). The bucket is then created on, and read/written against, the
  // stack's OWN object-storage endpoint and credentials — not an external
  // endpoint. With the flag off, jobs use the stack's default bucket and this
  // value only affects the stored coordinates and emitted delivery URLs (#1299).
  bucket: z
    .string()
    .min(1)
    .describe(
      'Bucket name for this role. Honoured only when the API is started with ' +
        'HONOUR_CUSTOM_BUCKETS enabled, in which case the stack creates and ' +
        "uses this bucket on its OWN object-storage endpoint. Re-provisioning " +
        'an existing stack with a different bucket is rejected: existing ' +
        'objects are not migrated.'
    ),
  accessKeyId: z.string().min(1),
  secretAccessKey: z.string().min(1),
  region: z.string().min(1).optional(),
  endpointUrl: z.string().url().optional(),
  sessionToken: z.string().min(1).optional(),
  // OPTIONAL public origin fronting the bucket (e.g. a CDN origin) for operators
  // who serve the packaged/source objects through a public host rather than the
  // raw object-store endpoint (issue #213). NON-SECRET: a plain origin URL, it
  // OVERRIDES the derived endpointUrl-based host when delivery URLs are emitted.
  // When unset, delivery URLs are derived from endpointUrl/region + bucket.
  publicBaseUrl: z.string().url().optional()
});

type ExternalStorage = z.infer<typeof externalStorageSchema>;

// Fail-loud storage-redirection validation (issue #640).
//
// A storage block (`sourceStorage`/`packagedStorage`) may only redirect the
// *bucket name*; the bytes are still read and written against the SAME
// OSC-hosted object-storage endpoint and credentials the stack already uses
// (per #638/#639, which honour the per-stack bucket on that endpoint). The
// transcode/packaging path builds `s3://<bucket>/...` URIs against a single
// fixed endpoint — the packager receives `S3EndpointUrl: <stack MinIO>` with
// the stack's own credentials (packager-provisioning.ts:buildPackagerCreateBody),
// and submitTranscode (pipeline/transcode.ts) forms bucket-only S3 URIs. It has
// no per-job endpoint or credential override.
//
// Therefore a request that asks to redirect to a DIFFERENT (external, non-default)
// object-storage endpoint via `endpointUrl` cannot be honoured. Historically the
// route accepted such a block and returned success while jobs silently wrote to
// the default endpoint — the worst failure mode because it looks like success.
// We now reject it, naming the offending `<role>.endpointUrl` field, rather than
// accept-and-ignore. Supporting a real external endpoint + credentials is tracked
// separately (#641) and will lift this restriction when the pipeline can honour it.
//
// `publicBaseUrl` is deliberately NOT rejected: it only overrides the *emitted*
// delivery/manifest host for objects already written to the honoured bucket
// (packaging.ts:externalPublicBaseUrl); it does not redirect where bytes land.
const UNSUPPORTED_REDIRECTION_FIELDS = ['endpointUrl'] as const;

// One unsupported redirection finding: the dotted request path of the offending
// field and a human-readable reason. Returned to the caller so the message names
// exactly which field the pipeline cannot honour.
export type StorageRedirectionError = {
  field: string;
  message: string;
};

// Inspect the supplied storage blocks and return a finding for every requested
// redirection the pipeline cannot currently honour. An empty array means every
// requested redirection is supported and the request may proceed unchanged.
export function validateStorageRedirection(input: {
  sourceStorage?: ExternalStorage;
  packagedStorage?: ExternalStorage;
}): StorageRedirectionError[] {
  const findings: StorageRedirectionError[] = [];
  const roles: Array<['sourceStorage' | 'packagedStorage', ExternalStorage | undefined]> = [
    ['sourceStorage', input.sourceStorage],
    ['packagedStorage', input.packagedStorage]
  ];
  for (const [role, block] of roles) {
    if (!block) continue;
    for (const field of UNSUPPORTED_REDIRECTION_FIELDS) {
      if (block[field] !== undefined) {
        findings.push({
          field: `${role}.${field}`,
          message:
            `${role}.${field} requests redirection to an external, non-default ` +
            `object-storage endpoint, which the transcode/packaging pipeline ` +
            `cannot honour yet (issue #641). Only the bucket name can be ` +
            `redirected; remove ${role}.${field} to use the stack's object-storage ` +
            `endpoint, or omit the block for the zero-config default.`
        });
      }
    }
  }
  return findings;
}

const requestSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(63)
    .regex(/^[a-z0-9]+$/, 'name must be lowercase alphanumeric'),
  // Optional external source bucket. Omit for the zero-config MinIO default.
  sourceStorage: externalStorageSchema.optional(),
  // Optional external packaged-output bucket. Omit for the MinIO default.
  packagedStorage: externalStorageSchema.optional(),
  // Optional pipeline steps the operator opts into at provision time (issue
  // #216). Both flags default false: when opted out the step stays disabled
  // (zero cost). `autoSubtitles` provisions a long-lived OSC instance AFTER the
  // core stack is up and records its name in the stored StackConfig.
  // `sceneDetect` provisions NOTHING (issue #1193, ADR-027 D1/D5): detection
  // runs as an ephemeral eyevinn-ffmpeg-s3 job per run, so the flag only records
  // activation (StackConfig.sceneDetectEnabled) for the resolver to read.
  options: z
    .object({
      autoSubtitles: z.boolean().default(false),
      sceneDetect: z.boolean().default(false)
    })
    .optional()
});

const responseSchema = z.object({
  name: z.string(),
  minioEndpoint: z.string(),
  couchdbUrl: z.string(),
  redisUrl: z.string()
});

const provisionedEntrySchema = z.object({
  serviceId: z.string(),
  name: z.string()
});

const errorSchema = z.object({
  error: z.string(),
  failedService: z.string().optional(),
  provisioned: z.array(provisionedEntrySchema)
});

// 400 body for a rejected storage redirection (issue #640). `unsupported` names
// every offending `<role>.<field>` so the caller can see exactly which requested
// redirection the pipeline cannot honour, rather than accept-and-ignore.
const redirectionErrorSchema = z.object({
  error: z.string(),
  unsupported: z.array(
    z.object({
      field: z.string(),
      message: z.string()
    })
  )
});

type ProvisionedEntry = z.infer<typeof provisionedEntrySchema>;

// Shared name validation for the :name path parameter on DELETE. Mirrors the
// rules used when the stack was provisioned.
const nameParamSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(63)
    .regex(/^[a-z0-9]+$/, 'name must be lowercase alphanumeric')
});

const serviceTeardownResultSchema = z.object({
  serviceId: z.string(),
  role: z.string(),
  status: z.enum(['removed', 'not_found', 'failed']),
  error: z.string().optional()
});

const teardownResponseSchema = z.object({
  name: z.string(),
  status: z.enum(['removed', 'not_found', 'partial', 'failed']),
  services: z.array(serviceTeardownResultSchema)
});

type ProvisionRouterOptions = {
  osc: Context;
  // OSC parameter store (issue #31). When provided, a successful provision
  // persists the stack's non-secret coordinates here and GET /:name reads them
  // back. When undefined the store is not configured: provision still succeeds
  // but skips persistence (logged), and GET /:name responds 501.
  paramStore?: ParamStore;
  // Invoked after a stack is provisioned or torn down so the caller can drop any
  // cached per-workspace connections for that workspace (see
  // WorkspaceStackResolver.invalidate). The value passed is
  // STACK_CONFIG_NAMESPACE — the deployment-wide constant (issue #804), not a
  // derived identifier. Optional: when omitted no cache invalidation is
  // signalled.
  onStackChange?: (workspaceId: string) => void;
  // Invoked with the STACK NAME at the very start of DELETE /:name's teardown —
  // before the scaler teardown and before any instance is removed (#1213).
  //
  // This is where a caller releases everything it is running AGAINST that
  // stack's backing services, while they still exist. main.ts stops the Encore
  // callback poller(s) bound to the stack's Valkey here: the poller's dedicated
  // blocking connection otherwise retried the removed Valkey about once a
  // second with ECONNREFUSED, and the reconcile that used to be the only thing
  // that stopped it runs at the END of a successful teardown only, so a
  // teardown reporting failures left it retrying for the process's lifetime.
  //
  // Best-effort and bounded by the caller's per-service teardown budget: a hook
  // that throws or hangs is logged and the teardown continues, because leaving
  // a stack provisioned is worse than leaving a poller running.
  onStackTeardownStart?: (name: string) => void | Promise<void>;
  // Report whether the stack's QUEUE (Valkey) instance is still there, for the
  // paths that leave the stored StackConfig in place (#1213).
  //
  // A caller that binds background work to a stack's Valkey cannot read that
  // from the stored config: the config is the stack's COORDINATES, and a
  // teardown that reported failures deliberately keeps it (so the DELETE can be
  // retried) even though the services it points at are being removed one by
  // one. TEARDOWN_ORDER (services/stack.ts) removes the queue SECOND, so a run
  // that removed the Valkey and then failed on the database or the storage ends
  // as `failed` with a stored config whose `redisUrl` now points at nothing.
  // Anything re-derived from that config — a poller re-armed by a post-teardown
  // reconcile, say — would bind straight back to the removed store.
  //
  // Called with `present: false` when a run that is KEEPING the config
  // established the queue instance is gone (removed by this run, or confirmed
  // already absent), and with `present: true` when the queue is known to be
  // there: its removal failed, or the stack has just been provisioned. Not
  // called on a fully successful teardown — the config is deleted there, so the
  // stack stops being enumerable at all.
  //
  // Synchronous and best-effort: it only updates the caller's own bookkeeping.
  onStackQueuePresence?: (name: string, present: boolean) => void;
  // Late-bound accessor for the scaler registry. The registry is created lazily
  // in main.ts *after* this router registers (only once a stack exists), so it
  // cannot be passed by value at registration time. This getter reads the
  // outer module-level binding, resolving the ordering: it returns the current
  // registry when one is active and undefined otherwise. Mirrors the deferred
  // onStackChange precedent. The DELETE route uses it to reach
  // WorkspaceEncoreScalerRegistry.teardown(workspaceId) (#122; teardown call
  // itself is #123). Optional: when omitted the router has no registry to reach.
  getScalerRegistry?: () => WorkspaceEncoreScalerRegistry | undefined;
  // In-memory store for async provision/deprovision operations. POST / and
  // DELETE /:name return 202 immediately with an operationId; the caller polls
  // GET /operations/:id for completion.
  operationStore: OperationStore;
  // Public base URL (e.g. https://api.example.com) used to build callback URLs
  // for OSC services. Optional: when omitted, callback URLs are left unset and
  // services that need them (eyevinn-encore-packager) fall back to their
  // defaults or operate without callbacks.
  publicBaseUrl?: string;
  // Builds the per-stack reachability probe clients (queue + storage) for a
  // resolved StackConfig (issue #617). Injected so the diagnostics endpoint can
  // be exercised without live network I/O (mirrors the injected probe-client
  // factory in services/external-backend-validation.ts). When omitted, the
  // reachability diagnostics endpoint responds 501 (not wired), exactly like the
  // paramStore-not-configured degradation — it never guesses coordinates.
  reachabilityProbeFactory?: (config: StackConfig) => StackReachabilityDeps;
  // Seed the newly-provisioned stack's profile store (issue #701). Invoked ONCE
  // after a successful provision persists the stack `status: 'ready'` AND
  // onStackChange has invalidated the resolver cache — so a profile-repository
  // resolve now reaches the new stack's real store instead of the pre-provision
  // no-storage in-memory fallback. Without this the provisioned stack's profile
  // store is empty by construction (startup bootstrap only ever seeded the
  // in-memory fallback), so GET /profiles/index.yml serves `{}` and Encore fails
  // every job with "Could not find location for profile program! Profiles: {}".
  // Must be idempotent (bootstrapProfiles is: it skips the remote seed when
  // non-built-in profiles already exist and upserts otherwise), so a retried
  // provision against the same stack is safe. Best-effort: a failure is logged by
  // the caller and does NOT fail the provision — the stack is live and an
  // operator can retry via POST /api/v1/profiles/bootstrap. Optional: when
  // omitted (e.g. no profile repository wired) seeding is skipped.
  seedProfiles?: () => Promise<void>;
  // Bound (ms) on how long each backing instance's readiness wait polls before
  // the provision gives up and rolls back (issue #1038). Unset uses
  // DEFAULT_INSTANCE_READY_TIMEOUT_MS (5 min). main.ts wires
  // PROVISION_READY_TIMEOUT_MS; tests inject a few milliseconds.
  readyTimeoutMs?: number;
  // Cadence (ms) between health probes inside that wait. Unset uses
  // DEFAULT_INSTANCE_READY_POLL_INTERVAL_MS (1s, the SDK's own cadence).
  readyPollIntervalMs?: number;
  // Bounds applied to stack teardown (issue #1212): the per-service deadline,
  // the whole-operation deadline, and the bounded retry/backoff for transient
  // OSC failures. Unset resolves from the environment
  // (STACK_TEARDOWN_* in services/teardown-bounds.ts) and falls back to the
  // defaults there; tests inject millisecond budgets and a fake sleep.
  teardownBounds?: TeardownBoundsOverrides;
};

// Async operation view returned by GET /operations and GET /operations/:id.
const operationSchema = z.object({
  id: z.string(),
  type: z.enum(['provision', 'deprovision']),
  name: z.string(),
  status: z.enum(['pending', 'running', 'done', 'failed']),
  startedAt: z.number(),
  completedAt: z.number().optional(),
  result: z.unknown().optional(),
  error: z.string().optional()
});

// Per-dependency reachability record for the diagnostics endpoint (issue #617).
// `dependency` + `reason`/`failure` are machine-readable; `endpoint` is the
// CHECKED endpoint with credentials stripped (acceptance criterion). Mirrors
// DependencyReachability in services/stack-reachability.ts.
const dependencyReachabilitySchema = z.object({
  dependency: z.enum(['queue', 'encore', 'storage']),
  endpoint: z.string().optional(),
  reachable: z.boolean(),
  reason: z.enum(['unreachable', 'not_configured']).optional(),
  failure: z.enum(['timeout', 'connect_error']).optional()
});

// GET /:name/reachability response (issue #617). `healthy` is true only when
// every CONFIGURED dependency answered.
const reachabilitySchema = z.object({
  stackName: z.string().optional(),
  healthy: z.boolean(),
  dependencies: z.array(dependencyReachabilitySchema)
});

// 202 Accepted payload for POST / and DELETE /:name.
const acceptedSchema = z.object({
  operationId: z.string(),
  name: z.string(),
  status: z.literal('pending')
});

// Map a finished teardown onto the async operation's TERMINAL state (issue
// #1210).
//
// The DELETE route used to close every teardown as `status: 'done'` and leave
// the real outcome buried in `result.status`. A teardown that left the
// packager, the database and the object store running therefore reported the
// operation as done — and every consumer that switches on the operation state
// (public/app.js pollDeprovisionOp: `op.status === 'done'` -> "✓ removed" and
// it drops the row) read a partial failure as a clean removal.
//
// So: an operation whose teardown reports `failed` (StackTeardownResult.status,
// services/deprovision.ts:42 — set when ANY service failed to tear down or its
// absence could not be confirmed) is itself `failed`. Every other teardown
// status ('removed' | 'partial' | 'not_found') means nothing is left running,
// which is a `done` operation.
//
// The full StackTeardownResult is carried on `result` either way, so the
// per-service statuses (ServiceTeardownResult[], deprovision.ts:29 — serviceId,
// role, status, error) are available for both outcomes; `error` additionally
// names the services still in place, because that is the only field the
// existing failure-rendering consumers show (`op.error`).
//
// Reuses the EXISTING OperationStatus enum ('pending' | 'running' | 'done' |
// 'failed', services/operation-store.ts:3, mirrored by the operationSchema
// above): no new operation state is introduced, so every existing poller keeps
// working and already distinguishes this case.
function teardownOperationPatch(result: StackTeardownResult): {
  status: 'done' | 'failed';
  completedAt: number;
  result: StackTeardownResult;
  error?: string;
} {
  if (result.status !== 'failed') {
    return { status: 'done', completedAt: Date.now(), result };
  }
  const stillThere = result.services
    .filter((s) => s.status === 'failed')
    .map((s) => `${s.role} (${s.serviceId})`);
  return {
    status: 'failed',
    completedAt: Date.now(),
    result,
    error:
      `stack teardown did not complete: ${stillThere.length} service(s) ` +
      `still in place: ${stillThere.join(', ')}. The stack remains listed as ` +
      `delete_failed; retry the delete to finish removing them.`
  };
}

// Non-secret storage backend metadata for one role, mirrors
// StorageBackendConfig in param-store.ts. NO secret fields (issue #211).
const storageBackendSchema = z.object({
  backend: z.enum(['minio', 'external']),
  bucket: z.string(),
  endpointUrl: z.string().optional(),
  region: z.string().optional(),
  // Optional public/CDN origin fronting the bucket (issue #213). Absent for
  // configs written before this field existed, and for the minio backend.
  publicBaseUrl: z.string().optional()
});

// Stored-config view returned by GET /:name. Mirrors StackConfig but is
// declared as a schema for response validation.
const storedConfigSchema = z.object({
  // Packaging-aware readiness (issue #338). This is COMPUTED at read time from
  // the stored lifecycle status AND the actual service inventory (services[]) —
  // it is NOT the raw stored StackConfig.status. 'ready' means the stack can
  // complete the full ingest -> transcode -> package -> deliver flow; 'degraded'
  // means a required capability (e.g. packaging) is missing; the lifecycle
  // states 'provisioning'/'failed' mean the stack never finished coming up;
  // 'deleting'/'delete_failed' mean a teardown is in flight or left services
  // behind (issue #1210) — the stack stays listed until every service is gone.
  status: z
    .enum([
      'provisioning',
      'ready',
      'failed',
      'degraded',
      'deleting',
      'delete_failed'
    ])
    .optional(),
  // Machine-readable explanation, present ONLY when status !== 'ready' (issue
  // #338). `code` is a stable enum a consumer switches on; `capability` names
  // the specific missing capability for the *_capability_missing codes.
  reason: z
    .object({
      code: z.enum([
        'stack_provisioning',
        'stack_provisioning_failed',
        'stack_deleting',
        'stack_delete_failed',
        'core_capability_missing',
        'packaging_capability_missing'
      ]),
      capability: z
        .enum(['storage', 'database', 'queue', 'packaging'])
        .optional(),
      message: z.string()
    })
    .optional(),
  minioEndpoint: z.string(),
  couchdbUrl: z.string(),
  redisUrl: z.string(),
  sourceBucket: z.string(),
  packagedBucket: z.string(),
  // Optional pipeline service instance names (issue #215). Optional/back-compat:
  // stored configs written before these fields existed omit them and still
  // validate. Mirrors StackConfig.autoSubtitlesInstanceName.
  autoSubtitlesInstanceName: z.string().optional(),
  // LEGACY (issue #1193): the instance name of the retired scene-detection
  // media function, written only by stacks provisioned before #1193. It is NOT
  // written any more — it is still accepted and still read as that stack's
  // scene-detect ACTIVATION marker so detection keeps working there on the
  // ephemeral eyevinn-ffmpeg-s3 runner. New stacks record
  // `sceneDetectEnabled` instead.
  sceneDetectInstanceName: z.string().optional(),
  // Scene-detect activation for stacks provisioned from #1193 onward. A plain
  // boolean because the step has no instance: it runs as an ephemeral
  // eyevinn-ffmpeg-s3 job (ADR-027 D1), so there is no name to record.
  sceneDetectEnabled: z.boolean().optional(),
  // Derived, read-only optional-service activation summary (issue #218). Surfaces
  // which opt-in services a stack has activated as plain booleans so a consumer
  // does not have to know that activation is signalled by the presence of the
  // *InstanceName fields above. ADDITIVE + back-compat: this is NOT part of the
  // stored StackConfig — the GET handler adds it ONLY when at least one optional
  // service is active, so a config with no optional services serialises exactly
  // as it was stored (existing GET /:name equality contract is preserved).
  options: z
    .object({ autoSubtitles: z.boolean(), sceneDetect: z.boolean() })
    .optional(),
  // Optional per-role storage backend metadata (issue #211). Absent for configs
  // written before this field existed (both roles then default to MinIO).
  storage: z
    .object({ source: storageBackendSchema, packaged: storageBackendSchema })
    .optional(),
  services: z.array(
    z.object({ serviceId: z.string(), instanceName: z.string() })
  )
});

const notFoundSchema = z.object({ error: z.string() });
const notConfiguredSchema = z.object({ error: z.string() });
// Structured upstream-dependency failure (issue #439). Mirrors the project-wide
// 502 convention used across the other routes: `error` is a machine-readable
// code, `message` a human-readable detail (e.g. asset-upload.ts:94,
// profiles.ts:176). Used when the parameter store itself fails to resolve the
// stored coordinates — distinct from a genuine 404 "no such stack".
const upstreamFailureSchema = z.object({
  error: z.string(),
  message: z.string().optional()
});

type Instance = { url?: string } & Record<string, unknown>;

// Resolve the public HTTP service URL from a freshly created instance object.
// Suitable for services accessed over HTTP (MinIO console/S3 endpoint, CouchDB,
// Encore, callback listener). NOT suitable for raw TCP cache
// connections (Valkey) — see redisUrlFrom.
function instanceUrl(instance: Instance): string {
  if (typeof instance.url === 'string' && instance.url.length > 0) {
    return instance.url;
  }
  throw new Error('instance did not return a usable url');
}

// Valkey (Redis-compatible) connection string.
// OSC Valkey instances use internal-only cluster DNS (publicAccess=false).
// The internal DNS follows the pattern:
//   oscaidev-<name>.valkey-io-valkey.svc.cluster.local:6379
// This is only reachable from within the OSC cluster — correct for
// open-videocore running as an OSC service.
async function redisUrlFrom(
  osc: Context,
  serviceId: string,
  name: string
): Promise<string> {
  const sat = await osc.getServiceAccessToken(serviceId);
  const ports = await getPortsForInstance(osc, serviceId, name, sat);
  if (ports && ports.length > 0) {
    // Public TCP endpoint available (non-default config)
    const { externalIp, externalPort } = ports[0];
    return `redis://${externalIp}:${externalPort}`;
  }
  // Internal-only: the instance URL is
  //   https://oscaidev-<name>.valkey-io-valkey.auto.prod.osaas.io
  // Strip to the cluster-DNS form:
  //   oscaidev-<name>.valkey-io-valkey.svc.cluster.local:6379
  const instance = await getInstance(osc, serviceId, name, sat);
  const instanceHostname = new URL(instance.url as string).hostname;
  const clusterHost = instanceHostname.replace(
    /\.auto\.prod\.osaas\.io$/,
    '.svc.cluster.local'
  );
  return `redis://${clusterHost}:6379`;
}

// Every parameter-store key this route writes uses the CONSTANT namespace
// segment STACK_CONFIG_NAMESPACE (src/services/workspace-stack.ts), which is
// exactly what the runtime resolver READS under — so the write key and the read
// key are identical by construction rather than by two derivations happening to
// agree (issue #804).
//
// Nothing is derived because there is nothing to derive. The parameter store is
// a single eyevinn-app-config-svc instance per deployment
// (DEFAULT_PARAM_STORE_INSTANCE_NAME = 'ovcconfig', param-store.ts:704),
// resolved through the deployment's own authenticated Context
// (param-store.ts:759), and one deployment serves exactly one tenant (ADR-018
// "One deployed stack == one tenant's workspace"; ADR-020 Decision 1 "One
// deployed open-videocore instance is one tenant ... MUST NOT introduce a
// per-request tenant/workspace dimension"). The middle segment can therefore
// only ever hold ONE value inside any given store. Stacks stay separated by the
// LAST segment, the stack name, which is already the discriminator.
//
// The provision/deprovision routes are NOT caller-authenticated: the OSC SDK
// authenticates to OSC with the deployment's own OSC_ACCESS_TOKEN (carried on
// the `osc` Context). No tenant identity is read from a caller token here,
// preserving #64's removal of per-REQUEST tenant resolution.

// Reliably persist the fully-resolved StackConfig as the FINAL provisioning
// step (issue #416). Storage-dependent endpoints (e.g. POST
// /api/v1/assets/ingest-url -> storageFor()) can only resolve a usable stack
// once this write lands: the resolver reads back the SAME key this writes
// (stackConfigKey(STACK_CONFIG_NAMESPACE, name), param-store.ts:131). A
// silently-swallowed write
// failure therefore leaves nothing to read back and every storage endpoint
// reports "object storage is not configured for this stack".
//
// Decide the `createdAt` a provision write should persist, or undefined to omit
// the field entirely (issue #1165 review, blocking finding 2).
//
// Exported because this one decision is the whole of the "a retried provision
// must not move the default stack" guarantee, and it is worth testing directly
// rather than only through a full provision run.
//
// The three cases, in precedence:
//   1. An instant is already recorded for this stack (read at pre-flight, or
//      re-read immediately before the write) — carry it forward verbatim. This
//      is what keeps a retry in the same listing position.
//   2. No instant recorded and the store DEFINITIVELY has no record for this
//      stack (`storedRecordKnownAbsent`, set only when a completed read
//      returned a 404 miss) — stamp this run's instant. The stack is new, so
//      appending it last is correct.
//   3. No instant recorded and we could not establish whether a record exists
//      (the pre-flight threw and was swallowed so provisioning could continue)
//      — write NOTHING. `undefined` here means "omit `createdAt`", which leaves
//      the stack unstamped and ordered with the legacy stacks. That is strictly
//      better than stamping "now": a fresh stamp on an existing stack rewrites
//      its position to the end of the listing, and since the listing has no
//      status filter, a stack that is still provisioning can land at element 0
//      and become the no-X-Stack-Name default.
export function decideStackCreatedAt(input: {
  recordedCreatedAt?: string;
  storedRecordKnownAbsent: boolean;
  provisionStartedAt: string;
}): string | undefined {
  if (input.recordedCreatedAt !== undefined) return input.recordedCreatedAt;
  return input.storedRecordKnownAbsent ? input.provisionStartedAt : undefined;
}

// This helper AWAITS the write and RETRIES a bounded number of times on
// transient failure. If every attempt fails it RE-THROWS so the caller marks
// the provision operation `failed` rather than `done` — the failure is surfaced
// on the operation instead of being logged and discarded. The write is
// idempotent (POST overwrites, param-store.ts:272), so a retry after a partial
// network failure converges. `delayMs` is injectable so tests run without
// real timers.
export async function persistStackConfig(opts: {
  paramStore: ParamStore;
  workspaceId: string;
  name: string;
  config: StackConfig;
  maxAttempts?: number;
  delayMs?: (attempt: number) => Promise<void>;
}): Promise<void> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const delayMs =
    opts.delayMs ??
    ((attempt: number) =>
      new Promise<void>((r) => setTimeout(r, attempt * 2_000)));
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await opts.paramStore.storeStackConfig(
        opts.workspaceId,
        opts.name,
        opts.config
      );
      return;
    } catch (err) {
      lastErr = err;
      if (attempt === maxAttempts) break;
      await delayMs(attempt);
    }
  }
  throw new Error(
    `failed to persist stack config for "${opts.name}" after ${maxAttempts} attempt(s): ${
      lastErr instanceof Error ? lastErr.message : String(lastErr)
    }`
  );
}

// What a teardown run established about the stack's QUEUE (Valkey) instance
// (#1213), read off the per-service results the run reports.
//
// `false` — the queue instance is gone: this run removed it, or confirmed it
//           was already absent. `not_found` counts, because it is the
//           CONFIRMED-absent status (deprovision.ts TeardownStatus), not a
//           "could not check" — an unconfirmable absence is reported `failed`.
// `true`  — the queue instance is still there: its own removal failed, so the
//           store is (as far as this run could tell) alive.
// `undefined` — this run says nothing about the queue: it never reached it
//           (the stored services[] did not include it, or the run was
//           store-less). The caller must not change its mind on no evidence.
//
// Matching is by serviceId identity (QUEUE_SERVICE_ID, services/stack.ts), not
// by role string or by position, so it holds for both the stored-config
// teardown and the static TEARDOWN_ORDER one.
export function queueInstancePresentAfterTeardown(
  result: StackTeardownResult
): boolean | undefined {
  const queue = result.services.find((s) => s.serviceId === QUEUE_SERVICE_ID);
  if (!queue) return undefined;
  return queue.status === 'failed';
}

export const provisionRouter: FastifyPluginAsync<ProvisionRouterOptions> = async (
  fastify,
  opts
) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const {
    osc,
    paramStore,
    onStackChange,
    onStackTeardownStart,
    onStackQueuePresence,
    getScalerRegistry,
    operationStore: ops,
    publicBaseUrl,
    seedProfiles,
    readyTimeoutMs,
    readyPollIntervalMs
  } = opts;

  // Teardown bounds (issue #1212), resolved ONCE at registration so the DELETE
  // route, the on-demand packager teardown, the scaler teardown and the
  // provision-rollback teardown all run under one policy. Environment-driven by
  // default (12-factor); explicit overrides win, which is how tests collapse the
  // budgets to milliseconds.
  const teardownBounds = resolveTeardownBounds(opts.teardownBounds);

  // Readiness-wait budget shared by every backing instance this route creates
  // (issue #1038). Resolved once here so all five waits use one bound, and so
  // tests can drive the deadline without touching the environment.
  const readinessOptions = {
    timeoutMs: readyTimeoutMs ?? DEFAULT_INSTANCE_READY_TIMEOUT_MS,
    pollIntervalMs: readyPollIntervalMs ?? DEFAULT_INSTANCE_READY_POLL_INTERVAL_MS
  } as const;

  // Wait for one backing instance to report `running`, bounded. Every readiness
  // wait in this route goes through here: @osaas/client-core's
  // waitForInstanceReady polls getInstanceHealth in a `while (!instanceOk)` loop
  // with no deadline AND no try (lib/core.js:343-353, v0.24.0), so a single
  // dropped poll (`fetch failed`) rejected the wait and aborted the whole stack
  // even when the instance came up moments later. The shared helper retries a
  // failed probe until the deadline and, on timeout, throws an error naming the
  // service plus the last probe error — which lands in the catch below and runs
  // the existing rollback instead of surfacing a bare `fetch failed`.
  const awaitReady = (serviceId: string, instanceName: string, label: string) =>
    waitForInstanceReadyBounded(osc, serviceId, instanceName, {
      ...readinessOptions,
      label
    });

  // The parameter-store namespace this route WRITES under (issue #804): the
  // deployment-wide CONSTANT, identical to the one the runtime resolver reads
  // under. Nothing is resolved at runtime, so there is no derivation that can
  // disagree with the read side, no value to memoise, and no boot-to-boot drift.
  // See the block comment above persistStackConfig for why a derived value could
  // never have carried information here.

  // Operator-supplied credentials (ADR-002). Read once at registration time so
  // a misconfigured deployment fails fast at startup rather than mid-provision.
  // These are the only places these literals live in process memory — they are
  // written to OSC as per-service secrets and never echoed in a response.
  const minioRootPassword = process.env['MINIO_ROOT_PASSWORD'];
  const couchdbAdminPassword = process.env['COUCHDB_ADMIN_PASSWORD'];
  if (!minioRootPassword) {
    throw new Error('MINIO_ROOT_PASSWORD environment variable is required');
  }
  if (!couchdbAdminPassword) {
    throw new Error('COUCHDB_ADMIN_PASSWORD environment variable is required');
  }

  // MINIO_ROOT_PASSWORD is also the per-stack credential derivation SEED
  // (issue #1094). Presence alone is not enough for that second role: the
  // derived secret is handed to spawned transcoders and per-job instances as a
  // plaintext field, so a WEAK seed would let one leaked stack credential be
  // turned back into the seed offline — and with it, every other stack's
  // credential. Checked ONCE here, at registration time, so the operator sees
  // it in the startup log rather than discovering it per provision.
  //
  // A weak seed is NOT fatal: planObjectStoreCredential keeps such a deployment
  // on the legacy deployment-wide credential, which is byte-identically the
  // pre-#1094 behaviour. Failing startup would break working deployments for a
  // property they never had. But it is not a WARNING either: it means stack
  // isolation (#1089) is OFF for every stack provisioned from here, so it is
  // reported at ERROR, with the remediation and the exact floors, and repeated
  // per affected provision below. Unless the operator has explicitly
  // acknowledged running without per-stack credentials via
  // ALLOW_SHARED_OBJECT_STORE_CREDENTIAL, in which case the same facts are
  // reported once at WARN — the state is deliberate, not a surprise.
  //
  // The log line carries only the assessment, never the seed or any part of it.
  const sharedObjectStoreCredentialAcknowledged =
    (process.env['ALLOW_SHARED_OBJECT_STORE_CREDENTIAL'] ?? '')
      .trim()
      .toLowerCase() === 'true';
  const objectStoreSeedAssessment =
    assessObjectStoreCredentialSeed(minioRootPassword);
  if (!objectStoreSeedAssessment.acceptable) {
    const report = {
      reason: objectStoreSeedAssessment.reason,
      estimatedEntropyBits: objectStoreSeedAssessment.estimatedEntropyBits,
      minimumLength: MINIMUM_OBJECT_STORE_SEED_LENGTH,
      minimumEntropyBits: MINIMUM_OBJECT_STORE_SEED_ENTROPY_BITS,
      acknowledged: sharedObjectStoreCredentialAcknowledged,
      perStackObjectStoreCredentials: 'disabled'
    };
    const message =
      'MINIO_ROOT_PASSWORD is too weak to derive per-stack object-store ' +
      'credentials from (issue #1094): PER-STACK OBJECT-STORE CREDENTIALS ARE ' +
      'DISABLED and every newly provisioned stack will share the ' +
      'deployment-wide object-store credential. Replace it with a generated ' +
      `value of at least ${MINIMUM_OBJECT_STORE_SEED_LENGTH} characters ` +
      `(>= ${MINIMUM_OBJECT_STORE_SEED_ENTROPY_BITS} estimated bits), e.g. ` +
      "`openssl rand -base64 32`, or set " +
      'ALLOW_SHARED_OBJECT_STORE_CREDENTIAL=true to acknowledge the shared ' +
      'credential deliberately';
    if (sharedObjectStoreCredentialAcknowledged) {
      app.log.warn(report, message);
    } else {
      app.log.error(report, message);
    }
  }

  // OpenAI API key for eyevinn-auto-subtitles' Whisper transcription (issue
  // #216). Unlike the passwords above this is NOT required at startup: it is
  // only needed when a request opts into autoSubtitles. Read here (ADR-002,
  // 12-factor) so the literal lives in one place; when opted in it is
  // registered as a per-service OSC secret via secretRef and referenced as
  // {{secrets.*}} in the create body — never a plaintext param, never logged.
  // Empty/absent is enforced per-request with a fail-fast error when opted in.
  const openaiApiKey = process.env['OPENAI_API_KEY'];

  // Secret naming convention (ADR-002): <stackName>.<purpose>. Secrets are
  // per-service-scoped (a secret saved for one serviceId cannot be referenced
  // from another) and write-once / never-read-back. Each consuming service
  // still needs its own saveSecret call. (The packager's own secrets are minted
  // by the on-demand ensure step now, not here — epic #226 / issue #243.)
  const ROOTPASSWORD = 'rootpassword';
  const ADMINPASSWORD = 'adminpassword';
  // Secret purpose for the OpenAI key handed to eyevinn-auto-subtitles (#216).
  const OPENAIKEY = 'openaikey';
  // Role-qualified secret purpose for external-storage SOURCE credentials (#212).
  // The credential-mapping layer appends the field-specific suffix (e.g.
  // `.awssecretaccesskey`) so the source secrets never collide when saved under
  // the same serviceId. (The PACKAGED-role secrets are minted by the on-demand
  // packager ensure step now, not here — epic #226 / issue #243.)
  const EXT_SOURCE = 'extsource';
  // Role-qualified secret purpose for the stack's OWN per-stack object-store
  // credential (issue #1094), kept distinct from EXT_SOURCE so an operator who
  // ALSO supplied an external source bucket gets two separate secrets under the
  // same consuming serviceId instead of one overwriting the other. The
  // credential-mapping layer appends the field-specific suffix (e.g.
  // `.s3secretaccesskey`), exactly as it does for the #212 external credentials.
  const OBJECT_STORE = 'objectstore';

  // Provision/deprovision/lookup are stack-lifecycle operations performed by
  // the deployment itself. They are NOT caller-authenticated: the OSC SDK
  // middleware authenticates to OSC using this deployment's own OSC_ACCESS_TOKEN
  // (ADR-002), and there is no per-caller token for these routes. Parameter
  // store keys use the constant STACK_CONFIG_NAMESPACE segment (issue #804).

  // In-flight provisioning guard (issue #417). Repeated or concurrent POST /
  // calls for the SAME stack name must not each spawn a fresh set of companion
  // object-storage / document-store instances (which was minting new
  // companion-password secret generations each retry). This per-process Set
  // holds the names whose background provisioning closure is currently running;
  // a second call that arrives while one is in flight converges to the existing
  // work instead of starting a duplicate set. It is a fast in-process guard that
  // complements the persisted 'provisioning' marker written to the parameter
  // store below (which additionally covers repeats across process restarts and
  // is the durable source of truth for convergence).
  const inFlightProvisions = new Set<string>();

  app.post(
    '/',
    {
      schema: {
        body: requestSchema,
        response: {
          202: acceptedSchema,
          400: redirectionErrorSchema,
          // Server-side misconfiguration: the configured default object store
          // cannot be provisioned by this build (issue #1403, review finding A
          // on PR #1407). DECLARED rather than left to the error path, because
          // a caller that gets this status needs it in the contract — the same
          // misconfiguration class the GET / route on this very prefix already
          // declares (`501: notConfiguredSchema`, the parameter-store-not-
          // configured refusal), so this route family answers for it in one
          // shape.
          //
          // Described rather than left as the "Default Response" placeholder so
          // the generated reference renders it (scripts/generate-docs.ts
          // `documentedErrorResponses` prints only 4xx/5xx responses carrying a
          // real description) and README's documented 501 has a counterpart in
          // the spec and the docs site. Same `.describe()` idiom as the
          // documented failures on DELETE /api/v1/collections/{id}
          // (routes/collections.ts `errorSchema.describe(...)`, issue #925).
          501: notConfiguredSchema.describe(
            'Provisioning refused by this deployment’s own configuration: ' +
              'DEFAULT_OBJECT_STORE_SERVICE_ID names an object store this ' +
              'build cannot create, so a stack would be recorded against a ' +
              'store it was not built on. `error` names both the configured ' +
              'and the provisionable service id. Nothing is created and no ' +
              'stack record is written; unset the variable, or set it to the ' +
              'provisionable id, to provision.'
          )
        }
      }
    },
    async (request, reply) => {
      const { name, sourceStorage, packagedStorage, options } = request.body;

      // Fail-loud storage-redirection validation (issue #640). Reject BEFORE any
      // operation is created if the request asks for a redirection the pipeline
      // cannot honour (e.g. an external, non-default object-storage endpoint per
      // #641). Never accept-and-ignore: the caller gets a 400 naming the exact
      // offending field(s) instead of a silent success that writes to the wrong
      // place.
      const redirectionErrors = validateStorageRedirection({
        sourceStorage,
        packagedStorage
      });
      if (redirectionErrors.length > 0) {
        return reply.code(400).send({
          error:
            'requested storage redirection cannot be honoured: ' +
            redirectionErrors.map((e) => e.field).join(', '),
          unsupported: redirectionErrors
        });
      }

      // The stack's object-store record and the instance this run creates must
      // be the same fact (issue #1403). If the configured default names an
      // object store this build cannot create, refuse BEFORE anything is
      // created, naming both ids — the same fail-loud shape as the startup
      // refusal of an unknown value, rather than provisioning one store and
      // recording another.
      const objectStoreRefusal = objectStoreRecordRefusal();
      if (objectStoreRefusal) {
        app.log.error(
          {
            configured: PROVISIONED_OBJECT_STORE_SERVICE_ID,
            provisionable: PROVISIONABLE_OBJECT_STORE_SERVICE_ID
          },
          'provision refused: configured default object store cannot be provisioned by this build'
        );
        // Sent as the DECLARED 501 of this route (schema above), not thrown on
        // Fastify's error path: the refusal message names both ids and must
        // reach the caller intact, and a declared response schema is also what
        // serialises an error payload for a status it covers — so an error-path
        // throw here would be narrowed to Fastify's own
        // `{error: 'Not Implemented'}` and lose the message. Shape and idiom are
        // the GET / refusal on this prefix verbatim: `reply.code(501).send({
        // error: ... })` against `notConfiguredSchema`.
        return reply.code(501).send({ error: objectStoreRefusal });
      }
      // Which optional pipeline services this request opted into (#216). Absent
      // `options` (or absent flags) means opted out — nothing extra is created.
      const wantAutoSubtitles = options?.autoSubtitles ?? false;
      const wantSceneDetect = options?.sceneDetect ?? false;

      // Build the NON-SECRET storage backend metadata (issue #211) for each
      // role from the validated request. When a block is omitted the role uses
      // the per-stack MinIO default (zero-config). Only bucket/endpointUrl/region
      // are captured here; accessKeyId/secretAccessKey/sessionToken are secrets
      // and are deliberately NOT read into this object — they never reach the
      // param store or the response. Credential wiring into services is #212.
      const storageBackendFor = (
        block: ExternalStorage | undefined,
        defaultBucket: string
      ): StorageBackendConfig =>
        block
          ? {
              backend: 'external',
              bucket: block.bucket,
              ...(block.endpointUrl ? { endpointUrl: block.endpointUrl } : {}),
              ...(block.region ? { region: block.region } : {}),
              // Optional public/CDN origin fronting the bucket (issue #213).
              // NON-SECRET: a plain origin URL. When present it overrides the
              // endpointUrl-derived host for emitted delivery/manifest URLs.
              ...(block.publicBaseUrl ? { publicBaseUrl: block.publicBaseUrl } : {})
            }
          : { backend: 'minio', bucket: defaultBucket };

      // Custom-bucket honouring (issue #1301), decided ONCE per request and
      // used by every bucket-touching step below — bucket creation, the
      // anonymous-read packaged policy, the object-store credential record and
      // all three `storeStackConfig` writes — so the bucket the pipeline reads
      // and writes, the bucket the policy is applied to, and the bucket reported
      // in `StackConfig` cannot diverge.
      //
      // OFF by default: with `HONOUR_CUSTOM_BUCKETS` unset these resolve to
      // SOURCE_BUCKET/PACKAGED_BUCKET, which is exactly the pre-#1301
      // behaviour. `validateCustomBucketSupport` is the matching fail-loud
      // finding set for that state (the #1300 guard); it is exported rather
      // than wired here because wiring it is #1300's own contract change.
      const honourCustomBuckets = honourCustomBucketsEnabled();
      const requestedBuckets = resolveStackBuckets(
        { sourceStorage, packagedStorage },
        { honourCustomBuckets }
      );
      // ONE bucket for BOTH roles is rejected here, before anything is bound,
      // created or policied (review finding 1 on #1301). Step 1d below makes
      // the PACKAGED bucket anonymously readable so tokenless players can GET
      // manifests and segments (#199), and `requiredBucketsFor` de-duplicates
      // the pair, so a request naming the same bucket twice would quietly end
      // up with that single policy applied to the bucket holding the ingested
      // source masters. This route is not caller authenticated, so the result
      // would be world-readable source media. Rejected as a validation error
      // with the supplied field(s) named, exactly like the #640 guard above.
      const identicalBucketErrors = identicalBucketRejections(
        { sourceStorage, packagedStorage },
        requestedBuckets
      );
      if (identicalBucketErrors.length > 0) {
        return reply.code(400).send({
          error:
            'the source and packaged roles must use different buckets: ' +
            identicalBucketErrors.map((e) => e.field).join(', '),
          unsupported: identicalBucketErrors
        });
      }
      // With honouring OFF, a supplied non-default bucket is NOT what the
      // pipeline will use. Surface that at ERROR with the exact field(s) so the
      // divergence #1299 describes is visible in the logs of a deployment that
      // has not enabled the flag. The same finding set is the body #1300's
      // guard returns as a 400 when it lands.
      const unusedBucketFindings = validateCustomBucketSupport(
        { sourceStorage, packagedStorage },
        { honourCustomBuckets }
      );
      if (unusedBucketFindings.length > 0) {
        app.log.error(
          { name, unsupported: unusedBucketFindings },
          'a requested bucket will NOT be used: HONOUR_CUSTOM_BUCKETS is off, ' +
            "so jobs read and write this stack's own buckets (issue #1301)"
        );
      }
      // The buckets this run binds the stack to. Initialised from the request
      // alone — correct for a FIRST provision — and re-derived from the request
      // PLUS the stored binding once the parameter store has been read in the
      // background flow below (`bindStackBuckets`), so a re-provision that
      // omits the storage blocks keeps the bucket the stack is already bound to
      // instead of silently repointing it at the defaults (review finding 2).
      // Every bucket-touching step below runs after that re-derivation.
      let boundSourceBucket = requestedBuckets.sourceBucket;
      let boundPackagedBucket = requestedBuckets.packagedBucket;
      // The buckets whose creation MUST succeed for this stack to work, in the
      // order they are created. De-duplicated so naming one bucket for both
      // roles does not create it twice.
      let requiredBuckets = requiredBucketsFor(requestedBuckets);

      // `storageMetadata` records the NON-SECRET coordinates of each role, and
      // its `bucket` is what delivery-URL emission uses (packaging.ts
      // externalPublicBaseUrl, routes/assets.ts). With honouring on it is the
      // same value as `boundSourceBucket`/`boundPackagedBucket` above, which is
      // the consistency #1299 asked for: the emitted URL and the bucket the job
      // actually wrote are one bucket, not two.
      const storageMetadata = {
        source: storageBackendFor(sourceStorage, SOURCE_BUCKET),
        packaged: storageBackendFor(packagedStorage, PACKAGED_BUCKET)
      };

      // Create the async operation and return 202 immediately. The full
      // provisioning logic runs in the background closure below; the caller
      // polls GET /operations/:id for progress and the final stack coordinates.
      const op = ops.create('provision', name);
      reply.code(202).send({ operationId: op.id, name, status: 'pending' });

      setImmediate(async () => {
        ops.update(op.id, { status: 'running' });

        // Idempotency guard (issue #417). Before creating any companion
        // instance, converge on the existing stack instead of minting a fresh
        // companion set (which each retry did, leaving orphaned instances and
        // extra companion-password secret generations).
        //
        //   1. In-process lock: if a background flow for this name is already
        //      running, do NOT start a second one — report the in-flight state
        //      and return. The instance names are deterministic (every companion
        //      uses the stack name) so the running flow already converges OSC
        //      instances; a parallel flow would only race saveSecret and waste
        //      OSC calls.
        //   2. Persisted convergence: read the stored StackConfig for this
        //      name (durable across process restarts). A 'ready' config means
        //      the stack already exists — return its coordinates without
        //      creating anything. A 'provisioning' marker means a prior attempt
        //      is (or was) mid-flight; we resume/converge rather than duplicate.
        if (inFlightProvisions.has(name)) {
          ops.update(op.id, {
            status: 'done',
            completedAt: Date.now(),
            result: {
              name,
              status: 'in_progress',
              message:
                'provisioning for this stack is already in progress; ' +
                'converging on the existing operation rather than creating a ' +
                'duplicate companion set'
            }
          });
          return;
        }
        inFlightProvisions.add(name);

        // The object-store credential THIS stack's instance is created with
        // (issue #1094). Decided ONCE here, before anything is created or
        // written, and then used by every write below — the 'provisioning'
        // marker, the create body, our own S3 client, the OSC secrets, the final
        // 'ready' config and the partial 'failed' config — so a retry of this
        // stack can never flip between the per-stack and the legacy credential
        // and leave the API authenticating with a key the live instance does not
        // have. Defaults to the legacy process-global credential and is upgraded
        // to the per-stack one by planObjectStoreCredential below; the secret
        // lives only in this closure and in saveSecret.
        const legacyObjectStorePlan: ObjectStoreCredentialPlan = {
          credential: {
            accessKeyId: LEGACY_OBJECT_STORE_ACCESS_KEY_ID,
            secretAccessKey: minioRootPassword
          },
          perStack: false
        };
        let objectStorePlan: ObjectStoreCredentialPlan = legacyObjectStorePlan;

        // The stack's creation instant (issue #1165), decided ONCE for this
        // provision run and reused by every write below — the 'provisioning'
        // marker, the final 'ready' config and the partial 'failed' config — so
        // all three agree and a retried provision does not re-stamp the stack to
        // "now" and shuffle it to the end of the listing.
        //
        // Seeded from the EXISTING stored config when there is one (a retry, or
        // a 'provisioning'/'failed' record from an earlier attempt), so the
        // original instant survives. `undefined` here means "no stored stack
        // yet", and the writes below stamp it with stackCreatedAtFor().
        let existingCreatedAt: string | undefined;
        const provisionStartedAt = new Date().toISOString();

        // Whether we actually KNOW there is no stored record (issue #1165
        // review, blocking finding 2).
        //
        // `existingCreatedAt === undefined` conflates two very different
        // states: "the store definitively has no record for this stack" (a 404
        // on the exact key) and "we could not find out" (the pre-flight threw
        // and the failure was swallowed to keep provisioning, or the read
        // returned a spurious miss). Stamping a fresh instant is only correct in
        // the first case. In the second, a retry of a stack that IS already
        // stored would rewrite its record with "now", move it to the end of the
        // listing, and — because listStackNames has no status filter — a
        // not-yet-ready stack can be element 0 and become the no-header
        // default. So an ambiguous read stamps NOTHING: the write omits
        // `createdAt` and the stack stays unstamped, which orders it with the
        // legacy stacks and is recoverable by the next successful write.
        let storedRecordKnownAbsent = false;

        // The value to persist on this write, or undefined to omit the field.
        // Kept a function (rather than a precomputed constant) so a write that
        // happens after the pre-flight read still picks up whatever the read
        // found, including the re-read performed just before the final write.
        const stackCreatedAtFor = (): string | undefined =>
          decideStackCreatedAt({
            recordedCreatedAt: existingCreatedAt,
            storedRecordKnownAbsent,
            provisionStartedAt
          });

        // Spread helper so every write site states the same thing: carry the
        // recorded instant, stamp a new one only for a definitively new stack,
        // and otherwise write no `createdAt` at all (the field is optional for
        // exactly this back-compat reason, param-store.ts `createdAt?`).
        const createdAtPatch = (): { createdAt?: string } => {
          const createdAt = stackCreatedAtFor();
          return createdAt === undefined ? {} : { createdAt };
        };

        // Re-read the persisted record immediately before a final write (issue
        // #1165 review, blocking finding 2). The pre-flight read happens long
        // before provisioning finishes; between the two, a concurrent attempt or
        // a marker write may have recorded the instant this run failed to see.
        // Re-reading makes the LAST writer carry forward whatever is actually
        // stored instead of trusting a stale (or never-populated) local value.
        //
        // Read failures here are non-fatal and deliberately do not change
        // `storedRecordKnownAbsent`: a failed re-read is ambiguous, so it must
        // not license a fresh stamp.
        const refreshExistingCreatedAt = async (): Promise<void> => {
          if (!paramStore) return;
          try {
            const persisted = await paramStore.loadStackConfig(
              STACK_CONFIG_NAMESPACE,
              name
            );
            if (persisted?.createdAt !== undefined) {
              existingCreatedAt = persisted.createdAt;
            }
          } catch (err) {
            app.log.warn(
              { err, name },
              'could not re-read the stored stack config before the final ' +
                'write; preserving whatever creation instant this run already ' +
                'observed rather than re-stamping (issue #1165)'
            );
          }
        };

        // Reset the plan to the legacy credential when the per-stack access key
        // id could NOT be persisted (issue #1094 review, blocking finding 3).
        //
        // The per-stack secret is derived from (seed, stackName, generation) and
        // the generation is a fresh random value for this run that exists ONLY
        // in this closure — the stored access key id is the sole record of it.
        // If the 'provisioning' marker write fails and we create the object
        // store with the per-stack credential anyway, nothing can ever
        // re-derive that credential: the live instance's ROOT user becomes
        // unrecoverable, and the next provision attempt sees no stored id,
        // adopts the instance under `admin` and reports a ready stack whose
        // every object-store call 403s. The legacy credential has no such
        // failure mode (it is deployment-global and always recoverable), and
        // the downgrade is safe precisely because `perStack` is only ever true
        // when the instance does not exist yet. Logged at ERROR, never silent.
        const downgradeObjectStorePlanOnUnpersistableId = (
          err: unknown,
          stage: string
        ): void => {
          if (!objectStorePlan.perStack) return;
          objectStorePlan = legacyObjectStorePlan;
          app.log.error(
            { err, name, stage, perStackObjectStoreCredential: 'abandoned' },
            'could not persist this stack\'s per-stack object-store access ' +
              'key id, so the per-stack credential has been abandoned for ' +
              'this run and the stack will be created with the ' +
              'deployment-wide credential (issue #1094). Creating it with an ' +
              'unrecorded per-stack credential would leave an ' +
              'unrecoverable root credential on a stack that reports ready ' +
              'while every object-store call fails authorization'
          );
        };

        try {
          if (paramStore) {
            try {
              const wsId = STACK_CONFIG_NAMESPACE;
              const existing = await paramStore.loadStackConfig(wsId, name);
              // Carry a previously recorded creation instant forward (issue
              // #1165) so a retried provision keeps this stack's position in the
              // listing instead of being re-stamped to "now" and jumping to the
              // end. Read before the converge-and-return below so it is set on
              // every path that reaches a write.
              existingCreatedAt = existing?.createdAt;
              // The read COMPLETED, so its answer is authoritative: a miss here
              // is the store's definitive 404 on this exact key (loadStackConfig
              // returns undefined only for a 404) and this stack may be stamped
              // with a fresh instant. Anything that throws instead leaves this
              // false and suppresses the stamp (issue #1165 review, finding 2).
              // A SPURIOUS 404 is indistinguishable from a real one here, which
              // is why refreshExistingCreatedAt() re-reads before the final
              // write and lets the persisted value win.
              storedRecordKnownAbsent = existing === undefined;

              // Re-provisioning an EXISTING stack with a CHANGED bucket is
              // rejected (issue #1301, acceptance criterion 3).
              //
              // Provisioning converges on an existing stack, so without this
              // check a second call naming a different bucket would repoint
              // every future job at a bucket holding none of the stack's
              // objects. Nothing migrates them: the objects stay where they
              // are, asset object keys keep resolving against the old bucket,
              // and already-emitted delivery URLs keep pointing at it. The
              // defined outcome is REJECT, before anything is created or
              // written, with a message naming both bucket names and the two
              // ways forward (bucketRebindRejections, services/custom-buckets.ts).
              //
              // Unreachable for a default-bucket stack: with the flag off the
              // desired buckets ARE the defaults, which is what every such
              // stack has stored, so the finding set is empty and this path
              // behaves exactly as before #1301.
              //
              // The comparison is against what the CALLER asked for, not
              // against the flag-resolved set (review finding 2):
              // `bindStackBuckets` keeps the stored binding for a role whose
              // block was omitted or re-supplied identically, so the
              // zero-config re-provision published in the docs — and the retry
              // that resumes a partially failed custom-bucket provision, whose
              // 'provisioning'/'failed' marker already records the bound
              // buckets — converge instead of being rejected for fields the
              // request never contained.
              if (existing) {
                const bound = bindStackBuckets(
                  { sourceStorage, packagedStorage },
                  existing,
                  { honourCustomBuckets }
                );
                boundSourceBucket = bound.sourceBucket;
                boundPackagedBucket = bound.packagedBucket;
                requiredBuckets = requiredBucketsFor(bound);
                // An OMITTED block means "this role keeps whatever the stack is
                // bound to", so the non-secret coordinates must report that
                // bucket too — otherwise a resumed provision would persist
                // delivery coordinates for the default bucket while jobs read
                // and write the inherited one, which is exactly the #1299
                // divergence. A SUPPLIED block is left untouched here (its
                // flag-off handling is validateCustomBucketSupport's finding).
                if (!sourceStorage) {
                  storageMetadata.source = {
                    backend: 'minio',
                    bucket: boundSourceBucket
                  };
                }
                if (!packagedStorage) {
                  storageMetadata.packaged = {
                    backend: 'minio',
                    bucket: boundPackagedBucket
                  };
                }
                // A stored binding can also collapse both roles onto one
                // bucket (a config written before the pre-flight guard above
                // existed, or a stack whose other role was bound separately),
                // and the anonymous-read policy would then expose the source
                // masters. Fail the operation before anything is created.
                const identicalBound = identicalBucketRejections(
                  { sourceStorage, packagedStorage },
                  bound
                );
                if (identicalBound.length > 0) {
                  app.log.error(
                    { name, unsupported: identicalBound },
                    'refusing to provision a stack whose source and packaged ' +
                      'roles resolve to one bucket; the anonymous-read ' +
                      'packaged policy would publish the source masters ' +
                      '(issue #1301)'
                  );
                  ops.update(op.id, {
                    status: 'failed',
                    completedAt: Date.now(),
                    error:
                      'the source and packaged roles must use different ' +
                      'buckets: ' +
                      identicalBound.map((r) => r.message).join(' ')
                  });
                  return;
                }
                const rebinds = bucketRebindRejections(existing, bound);
                if (rebinds.length > 0) {
                  app.log.error(
                    { name, rebinds },
                    'refusing to re-provision an existing stack onto a ' +
                      'different bucket; existing objects are not migrated ' +
                      '(issue #1301)'
                  );
                  ops.update(op.id, {
                    status: 'failed',
                    completedAt: Date.now(),
                    error:
                      'cannot re-provision this stack onto a different ' +
                      'bucket: ' +
                      rebinds.map((r) => r.message).join(' ')
                  });
                  return;
                }
              }

              // A completed stack: converge, return its coordinates, create
              // nothing. isReadyStack treats a legacy status-less config as
              // ready (param-store.ts:102).
              if (existing && isReadyStack(existing)) {
                // BACKFILL (issue #1165 review, blocking finding 1). This early
                // return is the path every already-provisioned stack takes
                // forever, so without a write here a stack created before
                // creation times were recorded would never acquire an ordering
                // key — it would be re-derived from absence on every single
                // listing. Stamp the explicit legacy marker instead.
                //
                // LEGACY_STACK_CREATED_AT, not "now": this run did not create
                // the stack and has no way to learn when it was created (the
                // config service stores no creation metadata — ConfigObject =
                // { key, value, secret? }), so recording "now" would be a false
                // instant that also moves the stack to the END of the listing
                // and changes the default. compareStackCreationOrder classes the
                // marker with absence ("creation time unknown"), so the marker
                // sorts exactly where absence sorted — including while only SOME
                // of several legacy stacks have been backfilled, which is the
                // normal state here because this write is best-effort per stack.
                //
                // Best-effort: a failed backfill must not turn a converging,
                // idempotent provision of a healthy stack into an error. The
                // stack simply stays unstamped and the next converge retries.
                if (existing.createdAt === undefined) {
                  try {
                    await paramStore.storeStackConfig(wsId, name, {
                      ...existing,
                      createdAt: LEGACY_STACK_CREATED_AT
                    });
                    app.log.info(
                      { name, createdAt: LEGACY_STACK_CREATED_AT },
                      'backfilled the stack ordering key for a stack ' +
                        'provisioned before creation times were recorded; the ' +
                        'marker records an unknown creation time and orders as ' +
                        'absence did, so this stack and the default stack keep ' +
                        'their listing positions whether or not the other ' +
                        'legacy stacks have been backfilled yet (issue #1165)'
                    );
                  } catch (backfillErr) {
                    app.log.warn(
                      { err: backfillErr, name },
                      'could not backfill the stack ordering key; the stack ' +
                        'remains unstamped and keeps its current listing ' +
                        'position (issue #1165)'
                    );
                  }
                }
                ops.update(op.id, {
                  status: 'done',
                  completedAt: Date.now(),
                  result: {
                    name,
                    minioEndpoint: existing.minioEndpoint,
                    couchdbUrl: existing.couchdbUrl,
                    redisUrl: existing.redisUrl
                  }
                });
                return;
              }
              // Decide this stack's object-store credential (issue #1094)
              // BEFORE the marker is written, so the marker already carries the
              // per-stack access key id and a later retry reads it back instead
              // of concluding "no id recorded" and falling back.
              //
              // The existence probe is the safety input: provisioning ADOPTS an
              // object store that already exists (#417) and adoption does NOT
              // rewrite its root user, so an already-live instance with no
              // recorded per-stack id must keep the legacy credential (#1096
              // migrates it). A probe that cannot answer is reported as
              // "exists", which is the non-breaking answer.
              let objectStoreInstanceExists = true;
              try {
                const sat = await osc.getServiceAccessToken(
                  OBJECT_STORE_SERVICE_ID
                );
                objectStoreInstanceExists = Boolean(
                  await getInstance(osc, OBJECT_STORE_SERVICE_ID, name, sat)
                );
              } catch (probeErr) {
                app.log.warn(
                  { err: probeErr, name, serviceId: OBJECT_STORE_SERVICE_ID },
                  'object-store existence probe failed; keeping the legacy ' +
                    'object-store credential for this stack'
                );
              }
              objectStorePlan = planObjectStoreCredential({
                stackName: name,
                seed: minioRootPassword,
                legacySecretAccessKey: minioRootPassword,
                // A FRESH generation for this provision run (issue #1094
                // review follow-up). Without it the credential would be a pure
                // function of (seed, stackName), so tearing a stack down and
                // provisioning the same name again would replay the retired
                // credential — which teardown cannot revoke, because the OSC
                // secrets API is write-only (saveSecret only, no delete:
                // @osaas/client-core lib/core.d.ts:154 / lib/index.d.ts:6).
                // Only used on the ISSUE branch: a stack that already has a
                // recorded access key id keeps it verbatim, so this does not
                // disturb the idempotent retry path (#417).
                generation: newObjectStoreCredentialGeneration(),
                storedAccessKeyId: existing?.objectStoreAccessKeyId,
                storedConfigExists: Boolean(existing),
                objectStoreInstanceExists,
                paramStoreAvailable: true
              });

              // A downgrade caused by a weak seed is a SECURITY-relevant state
              // change, not a detail: report it per stack at ERROR, with the
              // seed-free reason the planner produced (issue #1094 review,
              // blocking finding 1). The startup report above covers the
              // deployment; this covers "which stacks actually lost isolation".
              if (objectStorePlan.downgradeReason) {
                app.log.error(
                  {
                    name,
                    reason: objectStorePlan.downgradeReason,
                    minimumLength: MINIMUM_OBJECT_STORE_SEED_LENGTH,
                    minimumEntropyBits: MINIMUM_OBJECT_STORE_SEED_ENTROPY_BITS,
                    acknowledged: sharedObjectStoreCredentialAcknowledged,
                    perStackObjectStoreCredential: 'disabled'
                  },
                  'provisioning this stack WITHOUT a per-stack object-store ' +
                    'credential; it will share the deployment-wide credential ' +
                    'with every other stack (issue #1094)'
                );
              }

              // No completed config yet: record a 'provisioning' marker BEFORE
              // creating any companion so a repeated call (this process or a
              // fresh one after a restart) sees an attempt is in flight and
              // converges instead of starting a new companion set. This is
              // best-effort for the IDEMPOTENCY guard — a marker-write failure
              // must not block the live provision, so it is logged and
              // provisioning continues. It is NOT best-effort for the
              // per-stack credential: the marker is the only record of the
              // access key id at this point, so a failed write forces the plan
              // back to the legacy credential (see
              // downgradeObjectStorePlanOnUnpersistableId above).
              try {
                await paramStore.storeStackConfig(wsId, name, {
                  status: 'provisioning',
                  // Creation instant (issue #1165). The marker is normally the
                  // first write that creates this stack's key, so this is where
                  // the stack's position in the listing is fixed. Omitted
                  // entirely when the pre-flight could not establish that the
                  // stack is new, so a retry cannot re-stamp an existing stack
                  // and move the default (review finding 2).
                  ...createdAtPatch(),
                  minioEndpoint: '',
                  couchdbUrl: '',
                  redisUrl: '',
                  // The buckets THIS run binds the stack to (issue #1301).
                  // Equal to the defaults unless HONOUR_CUSTOM_BUCKETS is on and
                  // the request named a bucket, so the marker already records
                  // what a retry must converge on.
                  sourceBucket: boundSourceBucket,
                  packagedBucket: boundPackagedBucket,
                  // Non-secret per-stack access key id (issue #1094). Recorded
                  // on the marker too, so the mode survives a retry.
                  ...(objectStorePlan.perStack
                    ? {
                        objectStoreAccessKeyId:
                          objectStorePlan.credential.accessKeyId
                      }
                    : {}),
                  // The object store this run is about to create (issue #1403).
                  // Recorded on the marker as well as the final write, so a
                  // stack whose provision never completed still says which
                  // object store its surviving instance belongs to.
                  objectStoreServiceId: PROVISIONED_OBJECT_STORE_SERVICE_ID,
                  storage: storageMetadata,
                  services: []
                });
              } catch (markerErr) {
                app.log.warn(
                  { err: markerErr, name },
                  "'provisioning' marker write failed; continuing provision"
                );
                downgradeObjectStorePlanOnUnpersistableId(
                  markerErr,
                  'provisioning-marker'
                );
              }
            } catch (err) {
              app.log.warn(
                { err, name },
                'idempotency pre-flight (param store) failed; continuing provision'
              );
              // The pre-flight can also fail BEFORE/AROUND the marker write
              // (e.g. the stored-config read, or the plan itself). Any such
              // failure leaves the id unpersisted too, so apply the same
              // downgrade rather than creating an instance under a credential
              // nothing can re-derive.
              downgradeObjectStorePlanOnUnpersistableId(err, 'pre-flight');
            }
          }

      // secretRef registers a value as an OSC secret scoped to a specific
      // serviceId and returns the {{secrets.<name>}} reference to embed in the
      // createInstance body. Secrets are per-service: the same logical value
      // (e.g. the MinIO root password reused as Encore's S3 secret) must be
      // saved separately under each consuming serviceId.
      const secretRef = async (
        serviceId: string,
        purpose: string,
        value: string
      ): Promise<string> => {
        const secretName = `${name}.${purpose}`;
        await saveSecret(serviceId, secretName, value, osc);
        return `{{secrets.${secretName}}}`;
      };

      // applyCredentialMapping realises a per-service ServiceCredentialMapping
      // (#212) against a concrete serviceId: it saves every secret value as an
      // OSC secret scoped to that serviceId (via secretRef) and merges the
      // resulting {{secrets.*}} references with the mapping's non-secret config
      // fields. The literal secret value never leaves saveSecret — only the
      // reference is placed in the returned config object. The result is spread
      // straight into a createInstance / createJob body.
      const applyCredentialMapping = async (
        serviceId: string,
        mapping: ServiceCredentialMapping
      ): Promise<Record<string, string>> => {
        const fields: Record<string, string> = { ...mapping.configFields };
        for (const secret of mapping.secrets) {
          fields[secret.field] = await secretRef(
            serviceId,
            secret.purpose,
            secret.value
          );
        }
        return fields;
      };

      // Track what has been provisioned so a failure mid-stack can report
      // partial state to the operator for manual cleanup. Each entry carries
      // the serviceId and instance name needed for a removeInstance call.
      const provisioned: ProvisionedEntry[] = [];

      // Subset of `provisioned` that THIS operation actually CREATED (issue
      // #736). provision() is idempotent (#417): on "already taken" it fetches
      // and returns a PRE-EXISTING instance, so `provisioned` can contain
      // instances this run did not create. Only `created` is eligible for
      // rollback on a mid-stack failure — an adopted (pre-existing) instance is
      // never torn down, since a tenant may already depend on it.
      const created: ProvisionedEntry[] = [];

      // Helper: provision one service with its own short-lived service access
      // token, then mark it as provisioned. Idempotent: if the named instance
      // already exists (OSC returns "Name is already taken") we fetch and
      // return the existing instance rather than failing.
      // Retries up to 3 times on transient 5xx OSC infrastructure errors
      // (ingress-nginx admission webhook timeouts under cluster load).
      const provision = async (
        serviceId: string,
        body: Record<string, unknown>,
        maxAttempts = 3
      ): Promise<Instance> => {
        const sat = await osc.getServiceAccessToken(serviceId);
        let instance: Instance | undefined;
        let lastErr: unknown;
        // Whether this instance was ADOPTED (pre-existing, fetched via
        // getInstance on "already taken") rather than freshly created by this
        // call. Adopted instances are NOT rolled back on failure (issue #736).
        let adopted = false;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          try {
            instance = await createInstance(osc, serviceId, sat, { name, ...body });
            break;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.includes('already taken') || msg.includes('already exists')) {
              instance = (await getInstance(osc, serviceId, name, sat)) as Instance;
              adopted = true;
              break;
            }
            lastErr = err;
            const isTransient =
              msg.includes('500') ||
              msg.includes('502') ||
              msg.includes('503') ||
              msg.includes('ECONNRESET') ||
              msg.includes('context deadline exceeded');
            if (!isTransient || attempt === maxAttempts) throw err;
            await new Promise((r) => setTimeout(r, attempt * 5_000));
          }
        }
        if (!instance) throw lastErr;
        const entry: ProvisionedEntry = { serviceId, name };
        provisioned.push(entry);
        // Record for rollback ONLY when this call created the instance. An
        // adopted pre-existing instance is intentionally excluded (issue #736).
        if (!adopted) created.push(entry);
        return instance;
      };

      // Names of the optional pipeline instances actually created for this
      // stack (#216). Populated below only when opted in; folded into the
      // stored StackConfig so the resolver/pipeline can find them by name.
      let autoSubtitlesInstanceName: string | undefined;
      // Scene detection has no instance name to record (issue #1193): the step
      // runs as an ephemeral eyevinn-ffmpeg-s3 job, so opting in only sets this
      // activation flag on the stored config.
      let sceneDetectEnabled = false;

      let currentService = '';
      try {
        // 1. MinIO — S3-compatible object storage.
        currentService = OBJECT_STORE_SERVICE_ID;
        // Per-stack object-store credential (issue #1094). The SECRET only ever
        // reaches saveSecret (via secretRef) and the S3 client below — the
        // create body carries the {{secrets.*}} reference, never the literal,
        // and nothing here is logged. The access key id is non-secret.
        const objectStoreCredential = objectStorePlan.credential;
        const minioRootPasswordRef = await secretRef(
          OBJECT_STORE_SERVICE_ID,
          ROOTPASSWORD,
          objectStoreCredential.secretAccessKey
        );
        const minio = await provision(OBJECT_STORE_SERVICE_ID, {
          RootUser: objectStoreCredential.accessKeyId,
          RootPassword: minioRootPasswordRef
        });
        await awaitReady('minio-minio', name, 'object storage');
        const minioEndpoint = instanceUrl(minio);

        // 1b. Create the source and packaged buckets on the live MinIO instance.
        // The readiness wait passes when the container health check is green,
        // but the MinIO S3 API may still be initialising. Retry with backoff
        // until S3 is actually accepting connections.
        const minioUrl = new URL(minioEndpoint);
        const minioClient = new MinioClient({
          endPoint: minioUrl.hostname,
          port: minioUrl.port
            ? Number(minioUrl.port)
            : minioUrl.protocol === 'https:'
              ? 443
              : 80,
          useSSL: minioUrl.protocol === 'https:',
          accessKey: objectStoreCredential.accessKeyId,
          // The root S3 client connects with the real credential — OSC resolves
          // the {{secrets.*}} reference on its side, but our client speaks S3
          // directly to the live instance and needs the literal secret. This is
          // THIS STACK's credential (issue #1094), not a deployment-wide one.
          secretKey: objectStoreCredential.secretAccessKey
        });
        const delay = (ms: number) =>
          new Promise((resolve) => setTimeout(resolve, ms));
        // Provision OR verify every bucket this stack is bound to, including an
        // operator-named one (issue #1301). The contract is the S3 API of the
        // stack's own object store, verified against the installed client:
        // `bucketExists(bucketName: string): Promise<boolean>` and
        // `makeBucket(bucketName, region?, makeOpts?): Promise<void>`
        // (minio@8 node_modules/minio/dist/esm/internal/client.d.mts:203,207).
        // bucketExists-then-makeBucket keeps a re-provision idempotent: an
        // existing bucket — the operator's own, pre-created with objects in it —
        // is adopted untouched rather than re-created.
        //
        // FAIL LOUD on exhaustion (issue #1301): after the bounded retries the
        // error is re-thrown with the bucket and role named, so the operation
        // reports WHICH bucket could not be created or reached instead of a bare
        // S3 error. A custom bucket is the likely culprit (a typo, or a name
        // already taken on the endpoint), and the stack is useless without it.
        for (const bucket of requiredBuckets) {
          let attempts = 0;
          while (true) {
            try {
              const exists = await minioClient.bucketExists(bucket);
              if (!exists) {
                await minioClient.makeBucket(bucket);
              }
              break;
            } catch (err) {
              attempts++;
              if (attempts >= 20) {
                const roles = [
                  bucket === boundSourceBucket ? 'source' : undefined,
                  bucket === boundPackagedBucket ? 'packaged' : undefined
                ].filter((r): r is string => r !== undefined);
                throw new Error(
                  `could not create or reach the ${roles.join('/')} bucket ` +
                    `"${bucket}" on this stack's object-storage endpoint: ` +
                    `${err instanceof Error ? err.message : String(err)}`,
                  { cause: err }
                );
              }
              await delay(5000);
            }
          }
        }

        // 1b-ii. Create the DEDICATED profiles bucket (issue #1208, ADR-026
        // D1/D3). This is the bucket the profile-index publisher writes
        // `index.yml` + one `<name>.yml` per runnable profile into, and whose
        // anonymous-read `index.yml` URL becomes the PRIMARY Encore
        // `profilesUrl` — so each spawned Encore instance fetches its profiles
        // with a plain tokenless GET of an origin this app configures itself,
        // instead of depending on an orchestrator-level auth-gate exemption
        // that no OSC contract can set, read, or assert (ADR-026 C3).
        //
        // Dedicated bucket rather than a prefix on the packaged bucket, so the
        // profiles policy and the media policy stay independently auditable and
        // a profile object can never collide with a packaged key. The name and
        // the policy document both come from the publisher module, so the two
        // halves of ADR-026 D3 cannot disagree.
        //
        // BEST-EFFORT, unlike the required buckets above: the resolver keeps a
        // working fallback tier (the app's own
        // `GET /api/v1/profiles/index.yml`, ADR-026 D2), and `publishProfileIndex`
        // already treats a missing bucket as `bucket-missing` -> "fall through
        // to the pre-ADR-026 tiers". A profiles-bucket hiccup must therefore
        // never fail the provision of an otherwise-healthy stack, exactly like
        // the CORS and packaged-policy steps below.
        //
        // TEARDOWN: nothing to add. The bucket lives INSIDE this stack's
        // `minio-minio` instance, which is a member of STACK_SERVICES and is
        // removed by the stack teardown path (services/deprovision.ts, via
        // TEARDOWN_ORDER), so the bucket and its objects are destroyed with the
        // stack and a re-provision under the same name starts from an empty
        // bucket with the policy re-applied below.
        let profilesBucketReady = false;
        {
          let attempts = 0;
          while (true) {
            try {
              // bucketExists-then-makeBucket (not makeBucket alone) keeps a
              // re-provision idempotent: an existing profiles bucket, already
              // holding a published index, is left exactly as it is.
              const exists = await minioClient.bucketExists(PROFILES_BUCKET);
              if (!exists) {
                await minioClient.makeBucket(PROFILES_BUCKET);
              }
              profilesBucketReady = true;
              break;
            } catch (err) {
              attempts++;
              if (attempts >= 5) {
                app.log.warn(
                  { err, bucket: PROFILES_BUCKET, stack: name },
                  'could not create the profiles bucket; the Encore profilesUrl ' +
                    'will fall back to this API\'s own /api/v1/profiles/index.yml ' +
                    '(re-provision to retry)'
                );
                break;
              }
              await delay(3000);
            }
          }
        }

        // 1c. Set CORS on both buckets so browsers can PUT presigned URLs
        // directly from the ops UI without cross-origin errors.
        // Deliberately NOT applied to the profiles bucket: nothing in a browser
        // reads it (the ops UI reads profiles through this API's own
        // /api/v1/profiles routes) and its only consumer is Encore's
        // server-side, same-process `UrlResource` GET, which is not subject to
        // the browser's cross-origin rules.
        // MinIO supports the S3 PutBucketCors API; we call it via the MinIO
        // client's makeRequestAsync (which handles AWS Signature V4 signing)
        // because the minio JS SDK does not expose a setBucketCors helper.
        const corsXml = [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<CORSConfiguration>',
          '<CORSRule>',
          '<AllowedOrigin>*</AllowedOrigin>',
          '<AllowedMethod>GET</AllowedMethod>',
          '<AllowedMethod>PUT</AllowedMethod>',
          '<AllowedMethod>HEAD</AllowedMethod>',
          '<AllowedHeader>*</AllowedHeader>',
          '<ExposeHeader>ETag</ExposeHeader>',
          '<MaxAgeSeconds>3600</MaxAgeSeconds>',
          '</CORSRule>',
          '</CORSConfiguration>'
        ].join('');
        const corsPayload = Buffer.from(corsXml, 'utf-8');
        for (const bucket of requiredBuckets) {
          let attempts = 0;
          while (true) {
            try {
              await (minioClient as unknown as { makeRequestAsync(opts: object, payload: Buffer, codes: number[]): Promise<unknown> })
                .makeRequestAsync(
                  { method: 'PUT', bucketName: bucket, query: 'cors', headers: { 'content-type': 'application/xml' } },
                  corsPayload,
                  [200]
                );
              break;
            } catch {
              attempts++;
              if (attempts >= 5) break; // CORS is best-effort — don't block provision
              await delay(3000);
            }
          }
        }

        // 1d. Apply an anonymous (public) read-only bucket policy to the
        // PACKAGED bucket ONLY (issue #199) so HLS/DASH players can GET
        // manifests/segments without a bearer token. The SOURCE bucket MUST
        // stay private, so this loop deliberately targets PACKAGED_BUCKET
        // alone (unlike the bucket/CORS loops above, which iterate both).
        //
        // Policy: allow only s3:GetObject for principal '*' on the packaged
        // object prefix (arn:aws:s3:::<packaged>/*). No ListBucket, no write —
        // objects are readable by exact key but the bucket is not browsable.
        // setBucketPolicy(bucketName, policyJSON) is idempotent (it overwrites
        // any existing policy), so re-provision converges. Best-effort with the
        // same retry/backoff shape as the CORS loop: a policy failure must not
        // fail a re-provision of an otherwise-healthy stack.
        const packagedPolicy = JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { AWS: ['*'] },
              Action: ['s3:GetObject'],
              Resource: [`arn:aws:s3:::${boundPackagedBucket}/*`]
            }
          ]
        });
        {
          let attempts = 0;
          while (true) {
            try {
              await minioClient.setBucketPolicy(boundPackagedBucket, packagedPolicy);
              break;
            } catch {
              attempts++;
              if (attempts >= 5) break; // best-effort — don't block provision
              await delay(3000);
            }
          }
        }

        // 1e. Apply the SAME anonymous read-only policy shape to the PROFILES
        // bucket (issue #1208, ADR-026 D3), so Encore's tokenless
        // `UrlResource` GET of `<minio>/openvideocore-profiles/index.yml`
        // succeeds. The document comes from
        // `profilesBucketAnonymousReadPolicy()` — the exact JSON the publisher
        // re-asserts after each publish — so there is one policy definition for
        // this bucket, not a hand-copied second one: `s3:GetObject` only, for
        // principal '*', scoped to `arn:aws:s3:::openvideocore-profiles/*`. No
        // ListBucket and no write, so objects are readable by exact key and the
        // bucket is not browsable/enumerable.
        //
        // The exposure is accepted explicitly in ADR-026 D3: the objects are
        // encoder configuration (codec, bitrate ladder, container settings),
        // never customer media and never credentials, and this is a strictly
        // NARROWER exposure than the anonymous-read packaged bucket above
        // (#199), which serves actual media. The SOURCE bucket's privacy and
        // the PACKAGED bucket's existing policy are both untouched — changing
        // either is out of scope (ADR-026 §6).
        //
        // Skipped when the bucket is not there (creation failed above): a
        // policy on a non-existent bucket cannot succeed, and retrying it would
        // only add 4 pointless sleeps to the provision. Same best-effort
        // retry/backoff as the packaged policy; `setBucketPolicy` overwrites,
        // so a re-provision converges rather than accumulating statements.
        if (profilesBucketReady) {
          const profilesPolicy = profilesBucketAnonymousReadPolicy();
          let attempts = 0;
          while (true) {
            try {
              await minioClient.setBucketPolicy(PROFILES_BUCKET, profilesPolicy);
              break;
            } catch (err) {
              attempts++;
              if (attempts >= 5) {
                app.log.warn(
                  { err, bucket: PROFILES_BUCKET, stack: name },
                  'could not apply the anonymous-read policy to the profiles ' +
                    'bucket; the publisher re-asserts it best-effort on the next ' +
                    'publish, and until it holds the Encore profilesUrl falls ' +
                    "back to this API's own /api/v1/profiles/index.yml"
                );
                break; // best-effort — don't block provision
              }
              await delay(3000);
            }
          }
        }

        // 2. CouchDB — document store for asset metadata.
        currentService = 'apache-couchdb';
        const couchdbAdminPasswordRef = await secretRef(
          'apache-couchdb',
          ADMINPASSWORD,
          couchdbAdminPassword
        );
        const couchdb = await provision('apache-couchdb', {
          AdminPassword: couchdbAdminPasswordRef
        });
        await awaitReady('apache-couchdb', name, 'document store');
        const couchdbUrl = instanceUrl(couchdb);

        // 2b. Create the required CouchDB databases. The readiness wait passes
        // when the container is healthy but the HTTP API may still be
        // starting up — retry with backoff the same way we do for MinIO.
        const couchAdminUrl = couchdbUrl
          .replace(/\/$/, '')
          .replace(
            /^(https?:\/\/)/,
            `$1admin:${encodeURIComponent(couchdbAdminPassword)}@`
          );
        const couchServer = nano(couchAdminUrl);
        const couchDbs = process.env['COUCHDB_ASSETS_DB']
          ? [process.env['COUCHDB_ASSETS_DB']]
          : ['assets', 'jobs', 'collections', 'webhooks'];
        for (const db of couchDbs) {
          let attempts = 0;
          while (true) {
            try {
              await couchServer.db.create(db);
              break;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              // Ignore "already exists" — idempotent re-provision.
              if (msg.includes('already exists') || msg.includes('file_exists')) break;
              attempts++;
              if (attempts >= 20) throw err;
              await delay(5000);
            }
          }
        }

        // 2c. Declare the Mango index the jobs listing sorts on (#1337, #1346
        // review finding 2).
        //
        // Here rather than from the read path: `GET /api/v1/jobs` sorts
        // `createdAt desc`, which CouchDB refuses with 400 `no_usable_index`
        // unless a covering index exists (apache/couchdb
        // src/mango/src/mango_error.erl:21-44). Creating it lazily on the first
        // listing made a read pay an index build, and left a stack whose RUNTIME
        // credential may not write design documents on a bounded scan for good.
        // This runs once per provision with the ADMIN credential already in hand
        // above, so the index is in place before the first request and the
        // runtime credential only ever reads it.
        //
        // The database is the one the runtime actually stores job documents in:
        // every repository on a stack shares `COUCHDB_ASSETS_DB ?? 'assets'`
        // (src/services/workspace-stack.ts:276-280 and :505-509), so the index
        // must go there and NOT on the separate `jobs` database created above,
        // which holds no job documents today.
        //
        // Definition imported from the reader (JOBS_LIST_INDEX,
        // src/data/couch-job-repo.ts) so creator and reader cannot drift.
        // `POST _index` is idempotent for the same ddoc/name/fields — CouchDB
        // answers `{ result: 'exists' }` (nano.d.ts CreateIndexResponse) — so a
        // re-provision converges. Best-effort with the same bounded retry as the
        // policy steps above: the listing still returns correct, correctly
        // ordered pages without the index (bounded scan), so a transient failure
        // here must not fail the whole provision — it is warned about instead.
        {
          const jobsIndexDb = process.env['COUCHDB_ASSETS_DB'] ?? 'assets';
          let attempts = 0;
          while (true) {
            try {
              const scope = couchServer.use(jobsIndexDb);
              await scope.createIndex({
                index: { fields: JOBS_LIST_INDEX.fields },
                ddoc: JOBS_LIST_INDEX.ddoc,
                name: JOBS_LIST_INDEX.name,
                type: 'json'
              });
              break;
            } catch (err) {
              attempts++;
              // Retry only a REQUEST failure (CouchDB still coming up, a 5xx, a
              // dropped connection), which nano reports with a `statusCode` or a
              // transport `code`. Anything else is not going to come good by
              // waiting, so report it once instead of sleeping five times.
              const transient =
                typeof err === 'object' &&
                err !== null &&
                ('statusCode' in err || 'status' in err || 'code' in err);
              if (!transient || attempts >= 5) {
                app.log.warn(
                  {
                    err,
                    db: jobsIndexDb,
                    ddoc: JOBS_LIST_INDEX.ddoc,
                    index: JOBS_LIST_INDEX.name,
                    stack: name
                  },
                  'could not create the jobs listing index; GET /api/v1/jobs ' +
                    'still returns correctly ordered pages but each listing reads ' +
                    'up to 10,000 documents until the index exists — re-provision ' +
                    'this stack to create it'
                );
                break;
              }
              await delay(3000);
            }
          }
        }

        // 3. Valkey — queue / coordination backbone.
        currentService = 'valkey-io-valkey';
        await provision('valkey-io-valkey', {});
        await awaitReady('valkey-io-valkey', name, 'queue');
        const redisUrl = await redisUrlFrom(osc, 'valkey-io-valkey', name);

        // Encore and its paired callback listener are NOT provisioned here: the
        // auto-scaler spawns each Encore instance together with a dedicated
        // callback listener bound to that exact instance (ADR-006).
        //
        // The Encore packager is ALSO not provisioned here anymore (epic #226 /
        // issue #243). It is provisioned LAZILY on the first pipeline execution
        // that includes a packaging step (issue #244) and torn down on stack
        // deprovision (issue #246). A freshly provisioned stack therefore creates
        // no packager instance and mints no packager secrets/tokens until
        // packaging is actually used. The shared Valkey queue (created above) is
        // the wiring the on-demand packager consumes.

        // 5. Optional pipeline services (issue #216). The core stack is now up.
        // Each is created ONLY when the request opted in — opted-out means zero
        // cost (nothing is provisioned). Both flow through the same provision()
        // helper (so they land in provisioned[] and are covered by the
        // partial-failure cleanup below) and the same bounded readiness wait as
        // the core stack (awaitReady, #1038), and their
        // instance names are recorded into the StackConfig persisted below.

        // 5a. eyevinn-auto-subtitles ("Subtitle Generator") — Whisper transcription.
        // Contract (get-service-schema, verified 2026-07-13): create config
        // requires `name` (^\w+$) AND `openaikey` (OpenAI key for Whisper).
        // No update-service-instance support. The key comes from the operator's
        // OPENAI_API_KEY env var, registered as a per-service OSC secret scoped
        // to AUTO_SUBTITLES_SERVICE_ID and referenced as {{secrets.*}} — never a
        // plaintext param, never logged. Opted in without the key is a fail-fast
        // configuration error surfaced on the operation, not a silent skip.
        if (wantAutoSubtitles) {
          currentService = AUTO_SUBTITLES_SERVICE_ID;
          if (!openaiApiKey) {
            throw new Error(
              'autoSubtitles was requested but OPENAI_API_KEY is not set on ' +
                'this deployment; set OPENAI_API_KEY (the OpenAI API key used by ' +
                'eyevinn-auto-subtitles for Whisper) and retry the provision'
            );
          }
          const openaiKeyRef = await secretRef(
            AUTO_SUBTITLES_SERVICE_ID,
            OPENAIKEY,
            openaiApiKey
          );
          await provision(AUTO_SUBTITLES_SERVICE_ID, {
            openaikey: openaiKeyRef
          });
          await awaitReady(
            AUTO_SUBTITLES_SERVICE_ID,
            name,
            'subtitle generation'
          );
          autoSubtitlesInstanceName = name;
        }

        // 5b. Scene detection — NOTHING IS PROVISIONED (issue #1193, ADR-027
        // D1/D5). The step runs as an ephemeral eyevinn-ffmpeg-s3 job created
        // per detection (pipeline/osc-scene-detect-ffmpeg-s3.ts), the same
        // runner that already serves probe, thumbnail, re-wrap and clip. So
        // there is no instance to create, no readiness wait and no teardown
        // obligation: opting in records activation only.
        //
        // Contract source: src/services/stack.ts FFPROBE_SERVICE_ID
        // ('eyevinn-ffmpeg-s3') and the job body fields pinned in
        // docs/contracts/eyevinn-ffmpeg-s3-job-and-logs.json
        // (`job.createJob.bodyFields.*`), both consumed by the detector — not
        // by this provision flow, which calls nothing for this step.
        if (wantSceneDetect) {
          sceneDetectEnabled = true;
        }

        // Source-reading services (#212). Encore (transcode job input) and
        // eyevinn-ffmpeg-s3 (probe/thumbnail/remux) read from the SOURCE bucket.
        // Both are created in a DIFFERENT lifecycle than this provision flow:
        //   - encore instances are spawned on demand by the auto-scaler
        //     (encore-scaler/instance-pool.ts:150 spawnInstance, ADR-006), and
        //   - eyevinn-ffmpeg-s3 runs as a per-job ephemeral instance created via
        //     createJob at request time (pipeline/osc-ffprobe.ts,
        //     osc-thumbnail.ts, osc-rewrap.ts).
        // Neither is created here, so we cannot pass their create bodies from
        // this closure. What provisioning DOES own is the secret store: when the
        // operator supplied an external source bucket we pre-register the source
        // credentials as OSC secrets scoped to each of those serviceIds, so the
        // runtime create/job paths can reference them via {{secrets.*}} without
        // ever handling a plaintext value. The literal secret only reaches
        // saveSecret; it is never persisted to the param store or logged. The
        // non-secret coordinates (bucket/endpoint/region) are persisted in
        // `storageMetadata` below and consumed by the runtime paths.
        if (sourceStorage) {
          const sourceCreds = sourceStorage as ExternalStorageCredentials;
          // Save (but do not use here) the encore + ffmpeg-s3 source secrets so
          // the reference names are established under each serviceId. applyCredentialMapping
          // performs the saveSecret calls; the returned references are consumed
          // by the scaler / per-job paths (they resolve the same secret name).
          await applyCredentialMapping(
            EXTERNAL_STORAGE_SERVICE_IDS.encore,
            encoreCredentialMapping(sourceCreds, EXT_SOURCE)
          );
          await applyCredentialMapping(
            EXTERNAL_STORAGE_SERVICE_IDS.ffmpegS3,
            ffmpegS3CredentialMapping(sourceCreds, EXT_SOURCE)
          );
        }

        // The stack's OWN per-stack object-store credential, persisted as OSC
        // secrets for the same two source-reading services (issue #1094),
        // through the SAME mapping layer the #212 external credentials use
        // above. The per-stack object store is an S3-compatible store like any
        // other, so it is mapped by exactly the same code rather than a parallel
        // one: `encoreCredentialMapping`/`ffmpegS3CredentialMapping` place the
        // non-secret accessKeyId/endpoint in config fields and hand the secret
        // to saveSecret, scoped per serviceId, under the `objectstore.*`
        // purposes. As with the block above the returned references are not used
        // here — these services are created in a different lifecycle (scaler
        // spawn / per-job) — the point is that the secret exists under each
        // consuming serviceId and the literal never leaves saveSecret.
        //
        // Only for a stack that actually HAS a per-stack credential: a stack
        // still on the legacy deployment-wide password keeps its pre-#1094
        // behaviour (no object-store secret is minted for it) until #1096
        // migrates it.
        //
        // BEST-EFFORT, by review (issue #1094). These two writes are NOT
        // load-bearing for the stack that is being provisioned: nothing resolves
        // `{{secrets.<stack>.objectstore.*}}` yet — the scaler passes the
        // literal secret in the encore create body
        // (encore-scaler/instance-pool.ts) and the per-job ffmpeg bodies take
        // theirs from `s3Config` (pipeline/osc-rewrap.ts,
        // pipeline/osc-thumbnail.ts) — they pre-establish the secret NAMES under
        // each consuming serviceId for the follow-up that switches those paths
        // to references. Unlike the #212 block above, which only runs when the
        // operator supplied an external bucket, this runs on EVERY per-stack
        // provision, so leaving it as a bare `await` in the main try block made
        // a single `saveSecret` hiccup roll back an otherwise fully provisioned
        // stack. saveSecret POSTs /mysecrets/<serviceId> and rejects on a
        // non-2xx (@osaas/client-core lib/core.js:355-369, lib/core.d.ts:154),
        // and OSC exposes no delete, so a half-written pair cannot be cleaned up
        // either (docs/osc-feedback/incoming-no-osc-secret-deletion-for-stack-
        // teardown.md). Catching here keeps the failure proportional: the stack
        // stays up, the operator gets a warning, and a retried provision
        // re-attempts the same (deterministic) secret names and values.
        if (objectStorePlan.perStack) {
          const objectStoreCreds: ExternalStorageCredentials = {
            bucket: boundSourceBucket,
            accessKeyId: objectStorePlan.credential.accessKeyId,
            secretAccessKey: objectStorePlan.credential.secretAccessKey,
            endpointUrl: minioEndpoint
          };
          for (const [serviceId, mapping] of [
            [
              EXTERNAL_STORAGE_SERVICE_IDS.encore,
              encoreCredentialMapping(objectStoreCreds, OBJECT_STORE)
            ],
            [
              EXTERNAL_STORAGE_SERVICE_IDS.ffmpegS3,
              ffmpegS3CredentialMapping(objectStoreCreds, OBJECT_STORE)
            ]
          ] as const) {
            try {
              await applyCredentialMapping(serviceId, mapping);
            } catch (secretErr) {
              // The error object can carry the response body, so it is logged
              // under `err` only — never the credential, which is not part of
              // the message the SDK throws.
              app.log.warn(
                { err: secretErr, name, serviceId },
                'could not persist the per-stack object-store credential as ' +
                  'an OSC secret; the stack is unaffected because no runtime ' +
                  'path resolves this secret reference yet, and a retried ' +
                  'provision re-attempts the write'
              );
            }
          }
        }

        // Persist the stack's non-secret connection coordinates to the OSC
        // parameter store (issue #31, ADR-002) so the API — and deprovision
        // (#29) — can rediscover this stack at runtime without the caller
        // re-supplying every endpoint. Credentials are stripped from any
        // URL-shaped value before storage; param-store.ts asserts none remain.
        //
        // This is the FINAL provisioning step and it is LOAD-BEARING (issue
        // #416): storage-dependent endpoints resolve `storageFor()` only from
        // this persisted config. The write is AWAITED and RETRIED
        // (persistStackConfig); if it ultimately fails the operation is marked
        // `failed` rather than `done` so the failure is surfaced to the caller
        // instead of leaving a live-but-unresolvable stack with nothing to read
        // back. Because the stack IS live, we do NOT overwrite the store with a
        // 'failed'-status partial here — the OSC instances remain and a retry of
        // the provision (idempotent) can re-attempt the write.
        if (paramStore) {
          // Re-read the persisted record first (issue #1165 review, finding 2):
          // this write is the one that makes the stack live and listable, so it
          // must carry the instant that is ACTUALLY stored — not a stale local
          // value from a pre-flight that may have failed or missed spuriously.
          await refreshExistingCreatedAt();
          const stackConfig: StackConfig = {
            status: 'ready',
            // Creation instant (issue #1165) — the same value the
            // 'provisioning' marker carried, preserved across the status
            // transition so the stack keeps its place in the listing. If the
            // marker write failed and the stack is definitively new, this write
            // creates the key and stamps it; if this run never established that
            // the stack is new, no instant is written at all.
            ...createdAtPatch(),
            minioEndpoint,
            couchdbUrl: stripCredentials(couchdbUrl),
            redisUrl,
            // The buckets this stack is BOUND to (issue #1301). These are the
            // values every runtime binding resolves against
            // (services/workspace-stack.ts config.sourceBucket /
            // config.packagedBucket, and main.ts's packager coordinates), so
            // this is the write that makes a custom bucket load-bearing.
            sourceBucket: boundSourceBucket,
            packagedBucket: boundPackagedBucket,
            // Optional pipeline instance names (issue #215 fields, populated by
            // #216). Present only when the request opted in and the instance was
            // created; omitted otherwise so opted-out stacks carry no field.
            ...(autoSubtitlesInstanceName
              ? { autoSubtitlesInstanceName }
              : {}),
            // Scene detect is a BOOLEAN activation flag, not an instance name
            // (issue #1193): the step provisions nothing. Omitted when opted
            // out so an opted-out stack carries no field, exactly as before.
            ...(sceneDetectEnabled ? { sceneDetectEnabled: true } : {}),
            // The object store's per-stack access key id (issue #1094).
            // NON-SECRET — an identifier. Its matching secret is NOT stored
            // (here or anywhere at rest): readers re-derive it from this id plus
            // the deployment seed (services/object-store-credentials.ts). Absent
            // for a stack still on the legacy deployment-wide credential, which
            // is exactly how the fallback is detected until #1096.
            ...(objectStorePlan.perStack
              ? { objectStoreAccessKeyId: objectStorePlan.credential.accessKeyId }
              : {}),
            // The object store this stack was provisioned on (issue #1403).
            // Written unconditionally — every provisioned stack has exactly one
            // — so readers go through resolveObjectStoreServiceId instead of
            // assuming the deployment-wide legacy constant. Only a stack
            // provisioned before #1403 lacks the field, and absence resolves to
            // the legacy id.
            objectStoreServiceId: PROVISIONED_OBJECT_STORE_SERVICE_ID,
            // Non-secret storage backend metadata (issue #211). Secrets are
            // never included — only bucket/endpointUrl/region + backend type.
            storage: storageMetadata,
            services: STACK_SERVICES.map((s) => ({
              serviceId: s.serviceId,
              instanceName: name
            }))
          };
          const workspaceId = STACK_CONFIG_NAMESPACE;
          try {
            await persistStackConfig({
              paramStore,
              workspaceId,
              name,
              config: stackConfig
            });
          } catch (err) {
            request.log.error(
              { err, name },
              'failed to persist stack config to parameter store'
            );
            // The stack is live but unresolvable without the stored config, so
            // fail the operation loudly rather than reporting success (#416).
            // The caller can retry the (idempotent) provision to re-attempt the
            // write. Return early so the `done` update below does not run.
            ops.update(op.id, {
              status: 'failed',
              completedAt: Date.now(),
              error:
                err instanceof Error
                  ? err.message
                  : 'failed to persist stack config'
            });
            return;
          }
          // The new stack is now discoverable: drop any cached connections so
          // the next request resolves it immediately.
          //
          // Its queue instance is live by construction — the provision above
          // created it and waited for it to be ready — so say so before the
          // reconcile runs (#1213). A stack name can carry a "queue is gone"
          // report from an earlier failed teardown that kept the stored config;
          // re-provisioning under the same name is exactly the case where that
          // report stops being true, and without this the new stack's callback
          // poller would never be armed.
          onStackQueuePresence?.(name, true);
          onStackChange?.(workspaceId);

          // Seed the newly-provisioned stack's profile store (issue #701). This
          // runs AFTER onStackChange has invalidated the resolver cache, so the
          // profile repository now resolves the just-persisted ready stack's real
          // store rather than the pre-provision no-storage in-memory fallback the
          // startup bootstrap seeded. bootstrapProfiles is idempotent, so a
          // retried provision against the same stack re-runs harmlessly. This is
          // best-effort: a failure is logged and does NOT fail the provision (the
          // stack is live and an operator can retry via
          // POST /api/v1/profiles/bootstrap), mirroring the startup bootstrap's
          // non-blocking semantics.
          //
          // Seeded INSIDE this stack's own context (issue #1164). The seed goes
          // through the PerWorkspaceProfileRepository, which resolves the stack
          // of the in-flight request and falls back to the FIRST listed stack
          // when none is named (src/data/per-workspace-repos.ts:362-366 ->
          // src/services/workspace-stack.ts `resolve()`, no-stackName branch).
          // A provision request names the new stack in its BODY, not in
          // `X-Stack-Name`, so on an install that already has a stack this seed
          // re-seeded stack 1 (idempotently: a no-op) and left the stack it had
          // just provisioned with an EMPTY profile store. `name` is the stack
          // this route has just persisted a config for — a provisioned identity,
          // not a raw client routing hint — so the trusted
          // `runWithRequestStack` is the correct entry point.
          if (seedProfiles) {
            try {
              await runWithRequestStack(name, () => seedProfiles());
            } catch (err) {
              request.log.warn(
                { err, name },
                'profile bootstrap for newly-provisioned stack failed; ' +
                  'retry via POST /api/v1/profiles/bootstrap'
              );
            }
          }
        } else {
          request.log.warn(
            'parameter store not configured — stack coordinates not persisted'
          );
        }

          ops.update(op.id, {
            status: 'done',
            completedAt: Date.now(),
            result: {
              name,
              minioEndpoint,
              couchdbUrl,
              redisUrl
            }
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          app.log.error(
            { err, failedService: currentService, provisioned, created },
            'provisioning failed'
          );

          // Roll back the instances THIS operation CREATED (issue #736). A
          // mid-stack failure previously left every created companion instance
          // running and billing, with cleanup left to a separate deprovision
          // call the tenant was never told to make. Tear them down best-effort
          // here, in dependency-safe order, reusing the SAME idempotent
          // teardown the DELETE route uses (deprovisionStackFromConfig ->
          // teardownService: probes getInstance, CONFIRMS an empty probe against
          // the instance list, and tolerates a confirmed already-gone instance).
          //
          // CRITICAL (issue #736 trap): only `created` is rolled back. provision()
          // is idempotent (#417) and ADOPTS a pre-existing instance on "already
          // taken"; those live in `provisioned` but NOT `created`, so a rollback
          // never deletes an instance the tenant already had.
          let rollback: StackTeardownResult | undefined;
          let rollbackThrew: string | undefined;
          if (created.length > 0) {
            try {
              rollback = await deprovisionStackFromConfig(
                osc,
                name,
                created.map((c) => ({
                  serviceId: c.serviceId,
                  instanceName: c.name
                })),
                // No optional opt-in instances exist on a failed provision.
                undefined,
                // Same bounds as the DELETE route (issue #1212): a rollback must
                // not hang the provision operation on a stuck teardown call.
                teardownBounds
              );
              if (rollback.status === 'failed') {
                app.log.error(
                  { rollback, name },
                  'rollback left instances running; manual deprovision required'
                );
              }
            } catch (rollbackErr) {
              rollbackThrew =
                rollbackErr instanceof Error
                  ? rollbackErr.message
                  : String(rollbackErr);
              app.log.error(
                { rollbackErr, name, created },
                'rollback of created instances threw; some may still be running'
              );
            }
          }

          // A rollback that threw tore down NOTHING we can account for, so every
          // created instance is unaccounted-for rather than gone (issue #1039:
          // an unverifiable teardown must never read as "nothing left"). Report
          // each one as a failed teardown so it lands in `leftovers`, in
          // `stillRunning`, and in the persisted services[] a retry reads.
          const rollbackServices: ServiceTeardownResult[] =
            rollback?.services ??
            created.map((c) => ({
              serviceId: c.serviceId,
              role: 'unknown',
              status: 'failed' as const,
              error: rollbackThrew ?? 'rollback did not run'
            }));

          // Created instances that could NOT be torn down are still running and
          // still billing — surfaced in the operation result with the exact
          // deprovision call so the tenant can finish removing them.
          const leftovers = rollbackServices.filter(
            (s) => s.status === 'failed'
          );

          // What is STILL RUNNING after rollback: every adopted (pre-existing)
          // instance we left untouched, plus any created instance whose teardown
          // failed. Successfully-removed created instances are omitted — they no
          // longer exist.
          const stillRunning: ProvisionedEntry[] = [
            ...provisioned.filter(
              (p) => !created.some((c) => c.serviceId === p.serviceId)
            ),
            ...leftovers.map((s) => ({ serviceId: s.serviceId, name }))
          ];

          // Persist the partial state as `failed` (issue #106) so the resolver
          // never treats this never-completed stack as live, and the deprovision
          // route can read services[] to finish removing whatever is still
          // running. After rollback, services[] reflects ONLY what remains — not
          // the instances this run already tore down.
          if (paramStore && provisioned.length > 0) {
            try {
              const workspaceId = STACK_CONFIG_NAMESPACE;
              // Re-read before the partial write too (issue #1165 review,
              // finding 2). This is the write a FAILED run leaves behind, so it
              // is the one a later retry reads back; rewriting it with a fresh
              // instant is exactly how a retried provision moved the stack to
              // the end of the listing.
              await refreshExistingCreatedAt();
              await paramStore.storeStackConfig(workspaceId, name, {
                status: 'failed',
                // Preserve the creation instant on the partial write (issue
                // #1165), for the same reason the per-stack access key id is
                // preserved below: a retry must read back the original value
                // rather than re-stamping and reordering the listing.
                ...createdAtPatch(),
                minioEndpoint: '',
                couchdbUrl: '',
                redisUrl: '',
                // Preserve the bound buckets on the partial write (issue
                // #1301), for the same reason as the access key id: the
                // surviving instances already hold these buckets, so a retry
                // must converge on them rather than re-deriving the defaults.
                sourceBucket: boundSourceBucket,
                packagedBucket: boundPackagedBucket,
                // Preserve the per-stack access key id on the partial write
                // (issue #1094). The instances that survived this failure were
                // created with it, so dropping it here would make a retry (or
                // the resolver) fall back to the legacy credential against an
                // object store that only accepts the per-stack one.
                ...(objectStorePlan.perStack
                  ? {
                      objectStoreAccessKeyId:
                        objectStorePlan.credential.accessKeyId
                    }
                  : {}),
                // Preserve the object-store serviceId on the partial write
                // (issue #1403), for the same reason as the access key id: a
                // surviving object-store instance belongs to this service, and
                // a retry (or deprovision) must read back which one.
                objectStoreServiceId: PROVISIONED_OBJECT_STORE_SERVICE_ID,
                // Preserve the requested storage backend metadata on the partial
                // write so deprovision/downstream can still resolve it (#211).
                storage: storageMetadata,
                services: stillRunning.map((p) => ({
                  serviceId: p.serviceId,
                  instanceName: p.name
                }))
              });
            } catch (storeErr) {
              app.log.error({ storeErr }, 'failed to persist partial stack config');
            }
          }

          ops.update(op.id, {
            status: 'failed',
            completedAt: Date.now(),
            error: `provisioning failed at ${currentService}: ${message}`,
            // Report the rollback outcome so the caller knows the created
            // instances were torn down (or, if teardown itself failed, exactly
            // which leftovers remain and how to remove them) — issue #736.
            //
            // When this operation created nothing there was nothing to roll
            // back, which is NOT the same as "nothing is left": any instance the
            // run ADOPTED is still running. That case reports `not_attempted`
            // rather than the old `not_found`, which read as an empty stack
            // (issue #1039). `stillRunning` lists everything that survives —
            // adopted instances included — with the call that removes them.
            result: {
              name,
              failedService: currentService,
              rollback:
                created.length === 0
                  ? {
                      status: 'not_attempted',
                      services: [],
                      reason: 'this operation created no instances'
                    }
                  : {
                      status: rollback?.status ?? 'failed',
                      services: rollbackServices
                    },
              ...(stillRunning.length > 0
                ? {
                    stillRunning: stillRunning.map((p) => ({
                      serviceId: p.serviceId,
                      instanceName: p.name
                    })),
                    removeLeftoversWith: `DELETE /api/v1/provision/${name}`
                  }
                : {}),
              ...(leftovers.length > 0
                ? {
                    leftovers: leftovers.map((s) => ({
                      serviceId: s.serviceId,
                      instanceName: name,
                      error: s.error
                    }))
                  }
                : {})
            }
          });
        }
        } finally {
          // Release the in-process idempotency guard (issue #417) whether the
          // flow completed, converged, or failed, so a later legitimate retry
          // (e.g. resuming after a partial failure) is not blocked.
          inFlightProvisions.delete(name);
        }
      });
    }
  );

  // GET /api/v1/provision — list all stack names provisioned for this workspace.
  //   200  array of stack name strings, in CREATION ORDER (issue #1165):
  //        oldest stack first, newly provisioned stacks appended LAST. Element
  //        [0] is the workspace DEFAULT stack — the stack a request with no
  //        X-Stack-Name header resolves to (WorkspaceStackResolver.resolve /
  //        resolveStackName / resolveStackConfig all take names[0]) and the one
  //        whose profile index the transcoder reads. Provisioning another stack
  //        therefore does NOT change the default. The order comes from
  //        ParamStore.listStackNames' contract (param-store.ts), not from this
  //        route, so this listing and the resolver can never disagree.
  //   501  parameter store not configured
  app.get(
    '/',
    {
      schema: {
        description:
          'List the stacks provisioned on this deployment. Order is part of ' +
          'the contract: stacks are returned in creation order — the oldest ' +
          'stack first, each newly provisioned stack appended last. The first ' +
          'element is the default stack: a request that sends no X-Stack-Name ' +
          'header is routed to it, and it is the stack whose transcode profile ' +
          'index is served as the deployment default. Provisioning or ' +
          'deprovisioning another stack never changes which stack is first, ' +
          'and a new stack never appears in the middle of this list. Stacks ' +
          'provisioned before this deployment began recording creation times ' +
          'carry no recorded creation time: they sort before every stack ' +
          'created after it, ordered among themselves by name. A deployment ' +
          'that had exactly one such stack therefore keeps it as the default, ' +
          'but a deployment that had several has no stored record of their ' +
          'original order, so its default may change once — to the ' +
          'name-first of them — when it starts recording creation times. Set ' +
          'the DEFAULT_STACK_NAME environment variable to pin a specific ' +
          'stack as the default; a pinned stack is returned first regardless ' +
          'of creation order, and the pin is ignored if no stack of that name ' +
          'is provisioned.',
        response: {
          200: z
            .array(z.string())
            .describe(
              'Provisioned stack names in creation order, oldest first. ' +
                'Element 0 is the default stack for requests without an ' +
                'X-Stack-Name header.'
            ),
          501: notConfiguredSchema
        }
      }
    },
    async (request, reply) => {
      if (!opts.paramStore) {
        return reply.code(501).send({ error: 'parameter store not configured (set PARAMETER_STORE_INSTANCE_NAME and PARAMETER_STORE_API_KEY)' });
      }
      try {
        const workspaceId = STACK_CONFIG_NAMESPACE;
        // Creation-ordered by contract (ParamStore.listStackNames,
        // param-store.ts) — passed through verbatim, never re-sorted here.
        const names = await opts.paramStore.listStackNames(workspaceId);
        return reply.send(names);
      } catch (err) {
        // Parameter store is temporarily unavailable — return an empty list
        // rather than an error so the UI degrades gracefully instead of
        // showing an error page. The issue is logged for operator visibility.
        request.log.warn({ err }, 'parameter store unavailable, returning empty stack list');
        return reply.send([]);
      }
    }
  );

  // GET /api/v1/provision/:name — return the stored connection coordinates for
  // a named stack, scoped to the caller's workspace (issue #31). The values are
  // those persisted by a prior successful POST (non-secret endpoints + bucket
  // names + the service list). Behaviour:
  //   - 200  stored coordinates returned
  //   - 404  no coordinates stored for this workspace + name
  //   - 501  parameter store not configured on this deployment
  //   - 502  the parameter store threw while resolving the stored coordinates
  //          (a genuine upstream refresh/read failure — issue #439). Distinct
  //          from 404: 404 means the store answered "no such stack"; 502 means
  //          the store could not answer at all.
  app.get(
    '/:name',
    {
      schema: {
        params: nameParamSchema,
        response: {
          200: storedConfigSchema,
          404: notFoundSchema,
          501: notConfiguredSchema,
          502: upstreamFailureSchema
        }
      }
    },
    async (request, reply) => {
      const { name } = request.params;

      if (!paramStore) {
        return reply.code(501).send({
          error:
            'parameter store not configured (set PARAMETER_STORE_INSTANCE_NAME and PARAMETER_STORE_API_KEY)'
        });
      }

      // Resolve the stored coordinates from the parameter store. This read can
      // fail for two DISTINCT reasons that MUST NOT collapse into the same
      // response (issue #439):
      //   - the store answers cleanly with a miss -> `config` is undefined ->
      //     the stack genuinely does not exist for this workspace -> 404.
      //   - the store itself fails to answer (4xx auth/config surfaced as
      //     NonRetryableParamStoreError, or 5xx/network exhausting the bounded
      //     retry as a plain Error) -> the coordinates could not be resolved ->
      //     a deliberate, structured 502 rather than an unhandled bare 500.
      const workspaceId = STACK_CONFIG_NAMESPACE;
      let config: StackConfig | undefined;
      try {
        config = await paramStore.loadStackConfig(workspaceId, name);
      } catch (err) {
        // Log the underlying failure via the diagnostic logger for operator
        // visibility (the response body deliberately does not leak store
        // internals). A NonRetryableParamStoreError carries the upstream status.
        request.log.error(
          { err, name, workspaceId },
          'provision-status resolution failed: parameter store read error'
        );
        return reply.code(502).send({
          error: 'stack_resolution_failed',
          message:
            err instanceof NonRetryableParamStoreError
              ? `could not resolve stored coordinates for stack "${name}" (parameter store returned ${err.status})`
              : `could not resolve stored coordinates for stack "${name}" (parameter store unavailable)`
        });
      }
      if (!config) {
        return reply.code(404).send({ error: `no stored config for stack "${name}"` });
      }
      // Surface which optional opt-in services are active (issue #218) as a
      // derived boolean summary. Only attach `options` when at least one is
      // active so a stack with no optional services serialises exactly as stored
      // (preserves the GET /:name response-equality contract). The raw
      // *InstanceName fields are already passed through verbatim above.
      const autoSubtitles = Boolean(config.autoSubtitlesInstanceName);
      // Scene detect reads BOTH markers (issue #1193): the boolean a stack
      // provisioned from #1193 onward records, OR the legacy instance name a
      // pre-#1193 stack recorded for the retired media function — which still
      // means "this stack activated scene detection", now served by the
      // ephemeral eyevinn-ffmpeg-s3 runner. So the derived summary is unchanged
      // for every existing stack.
      const sceneDetect =
        Boolean(config.sceneDetectEnabled) || Boolean(config.sceneDetectInstanceName);
      const withOptions =
        autoSubtitles || sceneDetect
          ? { ...config, options: { autoSubtitles, sceneDetect } }
          : config;
      // Packaging-aware readiness (issue #338). A stack that structurally cannot
      // package (no packager in the inventory AND the on-demand packager's
      // dependencies are not all present) must NOT report ready. The status is
      // computed from the ACTUAL service inventory (services[]) plus the stored
      // lifecycle status — not the static stored `status` alone. When degraded
      // (or provisioning/failed) a machine-readable `reason` names the missing
      // capability; a fully capable stack reports 'ready' with no reason.
      const readiness = computeStackReadiness(config);
      const withReadiness = {
        ...withOptions,
        status: readiness.status,
        ...(readiness.reason ? { reason: readiness.reason } : {})
      };
      return reply.code(200).send(withReadiness);
    }
  );

  // GET /api/v1/provision/:name/reachability — per-dependency reachability
  // diagnostics for a named stack (issue #617, parent #602).
  //
  // A read-only operator surface: probes each CONFIGURED dependency (queue/
  // Valkey, storage) of the stack with a short bounded timeout and reports
  // per-dependency reachable/unreachable + the CHECKED endpoint, so an
  // unreachable dependency is an up-front, actionable signal instead of a silent
  // request hang (the recovery operators previously found was delete-and-
  // recreate). It NEVER mutates the stack and NEVER enqueues work.
  //
  // Coordinates come from the SAME stored StackConfig the resolver + scaler read
  // (redisUrl / minioEndpoint / sourceBucket) — no process-global endpoints. The
  // probe CLIENTS are built by the injected reachabilityProbeFactory; when it is
  // not wired this endpoint responds 501 (like the paramStore-not-configured
  // degradation), never guessing coordinates.
  //   200 — { healthy, dependencies: [ per-dependency reachable/unreachable ] }
  //   404 — no stored config for this stack
  //   501 — parameter store / reachability probe not configured
  //   502 — the stored coordinates could not be resolved (store unavailable)
  app.get(
    '/:name/reachability',
    {
      schema: {
        params: nameParamSchema,
        response: {
          200: reachabilitySchema,
          404: notFoundSchema,
          501: notConfiguredSchema,
          502: upstreamFailureSchema
        }
      }
    },
    async (request, reply) => {
      const { name } = request.params;

      if (!paramStore) {
        return reply.code(501).send({
          error:
            'parameter store not configured (set PARAMETER_STORE_INSTANCE_NAME and PARAMETER_STORE_API_KEY)'
        });
      }
      if (!opts.reachabilityProbeFactory) {
        return reply.code(501).send({
          error: 'stack reachability diagnostics are not configured on this deployment'
        });
      }

      const workspaceId = STACK_CONFIG_NAMESPACE;
      let config: StackConfig | undefined;
      try {
        config = await paramStore.loadStackConfig(workspaceId, name);
      } catch (err) {
        request.log.error(
          { err, name, workspaceId },
          'stack reachability resolution failed: parameter store read error'
        );
        return reply.code(502).send({
          error: 'stack_resolution_failed',
          message:
            err instanceof NonRetryableParamStoreError
              ? `could not resolve stored coordinates for stack "${name}" (parameter store returned ${err.status})`
              : `could not resolve stored coordinates for stack "${name}" (parameter store unavailable)`
        });
      }
      if (!config) {
        return reply.code(404).send({ error: `no stored config for stack "${name}"` });
      }

      const deps = opts.reachabilityProbeFactory(config);
      const result: StackReachabilityResult = await checkStackReachability(
        {
          stackName: name,
          redisUrl: config.redisUrl,
          minioEndpoint: config.minioEndpoint,
          bucket: config.sourceBucket
        },
        deps
      );
      return reply.code(200).send(result);
    }
  );

  // DELETE /api/v1/provision/:name — tear down a named stack.
  //
  // Removes every OSC instance that makes up the stack in dependency-safe
  // order (consumers before producers). The teardown result reports:
  //   - status=removed    every instance was removed this call
  //   - status=partial    some removed, some already gone (no failures)
  //   - status=not_found  no instances existed for this name
  //   - status=failed     one or more instances failed to remove; the
  //                       call is safe to retry (idempotent)
  //
  // The teardown runs asynchronously: the route answers 202 with an
  // operationId and the caller polls GET /operations/:id. That operation's own
  // terminal state mirrors the outcome (issue #1210): `failed` when the
  // teardown reports `failed` — with the surviving services named in
  // `error` and every per-service status on `result.services[]` — and `done`
  // only when nothing is left running. While the teardown is in flight the
  // stored config is marked 'deleting', and a failed teardown leaves it marked
  // 'delete_failed', so GET /api/v1/provision keeps listing the stack and
  // GET /api/v1/provision/:name reports what state it is in until every
  // service is gone.
  app.delete(
    '/:name',
    {
      schema: {
        params: nameParamSchema,
        response: {
          202: acceptedSchema
        }
      }
    },
    async (request, reply) => {
      const { name } = request.params;

      // Create the async operation and return 202 immediately. The teardown
      // runs in the background closure below; the caller polls GET
      // /operations/:id for the final teardown result.
      const op = ops.create('deprovision', name);
      reply.code(202).send({ operationId: op.id, name, status: 'pending' });

      // Mark the stored config with a teardown lifecycle state (issue #1210).
      // The stack MUST stay in the listing (GET /api/v1/provision reads
      // ParamStore.listStackNames, which lists every stored entry regardless of
      // status) until every service is gone — the entry is also the only record
      // of what is left to remove — but it must not read as a live stack while
      // it is going away. 'deleting' is written before teardown starts and
      // 'delete_failed' when teardown leaves services in place; the entry is
      // deleted only on a clean teardown. StackConfig.status is the existing
      // lifecycle field (services/param-store.ts) and the write goes through
      // the same storeStackConfig + constant namespace the provision path uses.
      //
      // Best-effort, exactly like the post-teardown deleteStackConfig: a failed
      // marker write is logged and must never abort the teardown — the worst
      // case is the stack staying listed with its previous status, which is
      // strictly better than an unlisted stack with services still running.
      const markStackTeardownStatus = async (
        config: StackConfig,
        status: 'deleting' | 'delete_failed'
      ): Promise<void> => {
        if (!paramStore) return;
        try {
          await paramStore.storeStackConfig(STACK_CONFIG_NAMESPACE, name, {
            ...config,
            status
          });
        } catch (err) {
          app.log.error(
            { err, name, status },
            'failed to mark stored stack config with its teardown state'
          );
        }
      };

      // Hoisted so the failure paths can still mark a stack whose teardown threw or
      // timed out (issue #1210): an unexpected failure mid-teardown must leave the
      // stack listed as delete_failed, not stranded mid-'deleting'.
      let loadedConfig: StackConfig | undefined;

      // Exactly one TERMINAL update per operation (issue #1212). The closure
      // below runs under a deadline; when that fires the operation is reported
      // `failed` immediately, and the abandoned background work — which cannot
      // be cancelled, @osaas/client-core takes no AbortSignal — must not later
      // overwrite that with a stale `done`.
      let settled = false;
      const settle = (patch: Parameters<typeof ops.update>[1]): void => {
        if (settled) return;
        settled = true;
        ops.update(op.id, patch);
      };

      // Tear down a hung-prone OSC step under the per-service budget so one
      // unanswered call cannot consume the whole operation deadline. Used for
      // the steps that do NOT already carry their own budget (the scaler
      // registry teardown and the on-demand packager reconciliation); the
      // stored-service teardown bounds itself (services/deprovision.ts).
      const bounded = <T>(label: string, run: () => Promise<T>): Promise<T> =>
        withTeardownTimeout(run, {
          label,
          timeoutMs: teardownBounds.serviceTimeoutMs
        });

      // The packager reconciliation, bounded. teardownOnDemandPackager reports
      // its own failures as a `failed` result rather than throwing, so the only
      // thing that can escape here is the deadline — converted to the same
      // `failed` shape so a hung packager probe is folded into the reported
      // result (issue #1056) instead of stranding the operation.
      const boundedPackagerTeardown =
        async (): Promise<PackagerTeardownResult> => {
          try {
            return await bounded(`packager teardown "${name}"`, () =>
              teardownOnDemandPackager(packagerOscApiFromContext(osc), name)
            );
          } catch (err) {
            return {
              serviceId: PACKAGER_SERVICE_ID,
              status: 'failed',
              error: err instanceof Error ? err.message : String(err)
            };
          }
        };

      // The teardown itself. Extracted from the setImmediate closure so the
      // WHOLE flow — scaler teardown, packager reconciliation, stored-service
      // teardown and the parameter-store cleanup — sits under one operation
      // deadline below and always reaches a terminal state (issue #1212).
      const runTeardown = async (): Promise<void> => {
          // Release everything this process is running AGAINST the stack's
          // backing services while those services still exist (#1213) — the
          // Encore callback poller(s) bound to the stack's Valkey above all.
          // FIRST, ahead of the scaler teardown and of every instance removal,
          // and on every branch below (including the already-gone stack), so no
          // path can leave a poller retrying a removed Valkey once a second.
          //
          // Bounded like the other hung-prone steps and never fatal: a hook that
          // throws or outruns its budget is logged, and the teardown proceeds.
          if (onStackTeardownStart) {
            try {
              await bounded(`stack teardown prepare "${name}"`, async () =>
                onStackTeardownStart(name)
              );
            } catch (err) {
              app.log.warn(
                { err, name },
                'releasing stack-bound pollers before teardown failed; continuing teardown'
              );
            }
          }

          // Without a parameter store there is no per-workspace ownership record
          // to consult, so fall back to the legacy hardcoded-list teardown. This
          // keeps store-less deployments working; ownership scoping (#29)
          // requires the store and is exercised on the path below.
          if (!paramStore) {
            // Tear down any on-demand packager first (consumer before the queue
            // it consumes), reconciling via introspection (issue #246). Safe
            // whether or not packaging ever ran: not_found when no packager
            // exists. A failure is logged but does not abort the static teardown.
            const packagerTeardown = await boundedPackagerTeardown();
            if (packagerTeardown.status === 'failed') {
              app.log.error(
                { packagerTeardown, name },
                'on-demand packager teardown failed; continuing static teardown'
              );
            }
            // Fold the packager outcome into the reported result (issue #1056).
            // There is no stored config to keep on this path, but the result
            // must not read as clean while the packager is still running. The
            // static TEARDOWN_ORDER also covers PACKAGER_SERVICE_ID, so the
            // fold MERGES onto that entry instead of reporting two packagers.
            const result = foldTeardownResults(
              await deprovisionStack(osc, name, teardownBounds),
              packagerTeardownAsServiceResults(packagerTeardown)
            );
            if (result.status === 'failed') {
              app.log.error({ result }, 'stack teardown reported failures');
            }
            // The operation state mirrors the teardown outcome (issue #1210):
            // nothing to mark in a store on this path (there is no store), but
            // a teardown that left services running must not close as `done`.
            settle(teardownOperationPatch(result));
            return;
          }

          // Discovery: the stored config is namespaced by the CONSTANT
          // STACK_CONFIG_NAMESPACE (issue #804) — one deployment is one tenant
          // with one config-service instance, so stacks are separated by the
          // last key segment, the stack name, not by a per-tenant segment.
          // A miss therefore means exactly one of two things: this stack was
          // never provisioned by this deployment, or it has already been torn
          // down.
          const workspaceId = STACK_CONFIG_NAMESPACE;
          const config = await paramStore.loadStackConfig(workspaceId, name);
          if (!config) {
            // Idempotent: a retry after a successful teardown (entry already
            // gone) lands here. Report not_found rather than erroring — but
            // still sweep any scaler state left under this name: a stack torn
            // down while the scaler teardown was a no-op (it was keyed by the
            // namespace, not the stack) left its pool keys and possibly its
            // Encore instances behind, and re-issuing the DELETE is the
            // operator's way to clean that up. teardown() is a clean no-op
            // when there is nothing under the name.
            const staleRegistry = getScalerRegistry?.();
            if (staleRegistry) {
              try {
                await bounded(`scaler teardown "${name}"`, () =>
                  staleRegistry.teardown(name)
                );
              } catch (err) {
                app.log.warn(
                  { err, name },
                  'scaler teardown for an already-removed stack failed; continuing'
                );
              }
            }
            // Converge the stack-bound background work for this name too
            // (#1213): the pollers released above are re-armed by the reconcile
            // this triggers if, and only if, their Valkey is still there.
            onStackChange?.(workspaceId);
            settle({
              status: 'done',
              completedAt: Date.now(),
              result: { name, status: 'not_found', services: [] }
            });
            return;
          }

          // The stack exists and is about to be torn down: mark the stored
          // entry 'deleting' so it stays listed, but not as a live stack, for
          // the whole teardown (issue #1210). Done before the first destructive
          // call below so a teardown that dies part-way never leaves a
          // half-removed stack still advertising itself as ready.
          loadedConfig = config;
          await markStackTeardownStatus(config, 'deleting');

          // Stop the per-workspace Encore scaler and destroy every pooled
          // Encore/callback-listener instance *before* removing the static
          // services below (#123, sub-task of #107). teardown() is a clean
          // no-op when the scaler was never active for this workspace
          // (workspace-registry.ts:138), so this is safe when the registry is
          // absent or the pool is empty. Guard failures the same way the
          // parameter-store cleanup below does: a teardown error is logged but
          // must not abort the static-service deprovision that follows.
          //
          // Keyed by the STACK NAME: since #615 the registry's loop key is the
          // stack the transcode resolved to (the encoreJobId prefix), and since
          // #804 `workspaceId` here is the constant config namespace, which is
          // not a stack. Passing the namespace made this a silent no-op, so a
          // deprovisioned stack left its Encore instances, their callback
          // listeners and its pool keys behind, billing until removed by hand.
          const scalerRegistry = getScalerRegistry?.();
          if (scalerRegistry) {
            try {
              await bounded(`scaler teardown "${name}"`, () =>
                scalerRegistry.teardown(name)
              );
            } catch (err) {
              app.log.error(
                { err, name },
                'scaler teardown failed before static-service deprovision; continuing'
              );
            }
          }

          // Tear down any on-demand packager for this stack (epic #226 / issue
          // #246). The packager is provisioned lazily and is normally NOT
          // recorded in config.services[], so deprovisionStackFromConfig below
          // never removes it — we reconcile against OSC ground truth here (the
          // packager shares the stack name). It runs BEFORE the queue teardown
          // below so the consumer is removed before the Valkey it consumes
          // (consumer-before-producer, mirroring TEARDOWN_ORDER). Safe whether
          // or not packaging ever ran: not_found when no packager exists. A
          // failure is logged but must not abort the static-service teardown
          // that follows (same policy as the scaler teardown above) — though,
          // unlike before issue #1056, the outcome is now folded into the
          // reported result below rather than only logged, so a packager that
          // survives teardown keeps the stored config and is named.
          //
          // SKIP this reconciliation when the packager IS already recorded in
          // config.services[] (e.g. a stack persisted by an older eager path):
          // deprovisionStackFromConfig removes it from the stored list, so a
          // second removeInstance here would be a redundant teardown of the
          // same instance. Teardown must touch each stored service exactly once
          // (PACKAGER_SERVICE_ID, stack.ts:44 — the packager serviceId).
          const packagerInStoredServices = config.services.some(
            (s) => s.serviceId === PACKAGER_SERVICE_ID
          );
          // Left undefined when the packager IS in the stored services[]: the
          // stored-config teardown below reports it, so folding it again would
          // double-count it (see packagerTeardownAsServiceResults).
          let packagerTeardown: PackagerTeardownResult | undefined;
          if (!packagerInStoredServices) {
            packagerTeardown = await boundedPackagerTeardown();
            if (packagerTeardown.status === 'failed') {
              app.log.error(
                { packagerTeardown, name, workspaceId },
                'on-demand packager teardown failed; continuing static teardown'
              );
            }
          }

          // Teardown order and the instance set come from what was actually
          // provisioned (the stored services[]), not the static STACK_SERVICES.
          // Optional opt-in INSTANCES (issue #218) recorded on the config are
          // torn down too: their instance names are passed alongside services[]
          // and deprovisionStackFromConfig merges (and dedupes) them so a stack
          // that activated auto-subtitles is fully removed. Scene detection is
          // not in that set any more (issue #1193) — it holds no instance.
          //
          // The on-demand packager torn down above is NOT in that stored list,
          // so its outcome is folded in here (issue #1056) and the stack status
          // is re-aggregated over the combined list. That gives the packager the
          // same retry semantics as any stored service: a `failed` packager
          // makes the whole result `failed`, which keeps the parameter-store
          // entry below and names the still-running instance in result.services.
          const result = foldTeardownResults(
            await deprovisionStackFromConfig(
              osc,
              name,
              config.services,
              {
                ...(config.autoSubtitlesInstanceName
                  ? {
                      autoSubtitlesInstanceName:
                        config.autoSubtitlesInstanceName
                    }
                  : {}),
                // Scene detection contributes NOTHING to teardown (issue
                // #1193): the step holds no instance. A pre-#1193 stack's
                // legacy scene-detection instance is not torn down here —
                // this API no longer carries the retired service's id, so it
                // is removed once out of band.
              },
              teardownBounds
            ),
            packagerTeardownAsServiceResults(packagerTeardown)
          );

          if (result.status === 'failed') {
            app.log.error({ result }, 'stack teardown reported failures');
            // The parameter-store entry is intentionally NOT removed so a retry
            // can re-read the services[] and finish the teardown. That retry is
            // cheap and converges (issue #1212): the services this run already
            // removed are confirmed absent and reported not_found without a
            // second removal, so the next DELETE spends its budget only on what
            // is still there.
            //
            // #1213: this is the one terminal path that KEEPS the stored config
            // while the stack's services are (partly) gone, so it is also the
            // one path where the config stops describing reality. Report what
            // this run established about the queue instance BEFORE signalling
            // the change: the reconcile the signal triggers re-derives the
            // stack's Valkey from the config that is being kept, and
            // TEARDOWN_ORDER (services/stack.ts) removes the queue second — so
            // a run that removed the Valkey and then failed on the database or
            // the storage would otherwise re-arm a poller against the store it
            // had just removed. With the report in hand the reconcile re-arms
            // only for a stack whose Valkey survived (its removal failed), and
            // leaves one whose Valkey is gone released until the retry finishes
            // the teardown and the config is deleted.
            // Since issue #1210 the entry is also re-marked 'delete_failed': the
            // stack is still (partly) there, so it must stay listed AND say so,
            // rather than sitting at 'deleting' with nothing running.
            await markStackTeardownStatus(config, 'delete_failed');
            //
            const queuePresent = queueInstancePresentAfterTeardown(result);
            if (queuePresent !== undefined) {
              onStackQueuePresence?.(name, queuePresent);
            }
            onStackChange?.(workspaceId);
            // ...and the operation itself reports the partial failure instead of
            // closing as `done` with a failed result buried inside it (issue
            // #1210). Per-service statuses stay on result.services[].
            settle(teardownOperationPatch(result));
            return;
          }

          // removed | partial | not_found — every instance is gone (or was
          // already gone). The stack is fully torn down, so remove the stored
          // coordinates. deleteStackConfig is idempotent, so a retry that
          // re-finds a stale entry still converges. A delete failure is logged
          // but does not fail the call: the OSC instances are already removed
          // and a stale config entry is a recoverable inconsistency.
          //
          // OBJECT-STORE CREDENTIAL LIFECYCLE (issue #1094). This delete is
          // also the credential's teardown step: `objectStoreAccessKeyId` is
          // the ONLY persisted part of the per-stack credential, and the secret
          // is derived from it (services/object-store-credentials.ts), so
          // removing the entry makes the credential unresolvable by every read
          // path — and the object store that honoured it has just been removed
          // above. What CANNOT be torn down from here is the OSC secret ENTRY
          // itself: @osaas/client-core exposes `saveSecret` only — there is no
          // delete (nor read-back) for `/mysecrets/<serviceId>` in the SDK
          // (lib/index.d.ts, lib/core.js:355-369), so the write-once secret
          // names outlive the stack with nothing referencing them. Logged as
          // OSC friction in
          // docs/osc-feedback/incoming-no-osc-secret-deletion-for-stack-teardown.md.
          try {
            await paramStore.deleteStackConfig(workspaceId, name);
          } catch (err) {
            app.log.error(
              { err, name },
              'stack torn down but failed to remove parameter store entry'
            );
          }

          // Drop cached connections for this workspace so the removed stack is
          // not served from cache after teardown.
          onStackChange?.(workspaceId);

          // Clean teardown: nothing is left running, so the operation is done
          // and the stored entry is gone (deleted above) — the stack drops out
          // of the listing, which is the only case where that is correct.
          settle(teardownOperationPatch(result));
      };

      setImmediate(async () => {
        try {
          ops.update(op.id, { status: 'running' });

          // ONE deadline over the whole teardown (issue #1212). Every OSC call
          // inside is individually bounded, but this is the backstop that makes
          // the terminal state unconditional: whatever stalls — a registry
          // teardown, a parameter-store read, an SDK call that ignores every
          // other bound — the operation stops being `running` and says why.
          await withTeardownTimeout(runTeardown, {
            label: `stack teardown "${name}"`,
            timeoutMs: teardownBounds.operationTimeoutMs
          });

          // Defensive: a teardown path that returned without reporting must
          // still leave a terminal operation rather than a permanent `running`.
          settle({
            status: 'failed',
            completedAt: Date.now(),
            error: `deprovisioning "${name}" finished without reporting a result`
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          app.log.error({ err, name }, 'deprovisioning failed');
          // An unexpected throw or a deadline mid-teardown is a partial failure
          // too: whatever was reached may be half-removed, so the stack stays
          // listed and is marked 'delete_failed' rather than left mid-'deleting'
          // (issue #1210). Only possible once the config was loaded; a throw
          // before that never touched any instance.
          if (loadedConfig) {
            await markStackTeardownStatus(loadedConfig, 'delete_failed');
          }
          settle({
            status: 'failed',
            completedAt: Date.now(),
            error: `deprovisioning failed: ${message}`
          });
        }
      });
    }
  );

  // GET /api/v1/provision/operations — list all async provision/deprovision
  // operations, newest first. Unauthenticated (same as the other provision
  // routes).
  app.get(
    '/operations',
    {
      schema: {
        response: {
          200: z.array(operationSchema)
        }
      }
    },
    async (_request, reply) => {
      return reply.code(200).send(ops.list());
    }
  );

  // GET /api/v1/provision/operations/:id — fetch one operation by id. When
  // status === 'done', `result` holds the full stack coordinates (provision) or
  // the teardown result (deprovision). Unauthenticated.
  app.get(
    '/operations/:id',
    {
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: {
          200: operationSchema,
          404: notFoundSchema
        }
      }
    },
    async (request, reply) => {
      const op = ops.get(request.params.id);
      if (!op) {
        return reply.code(404).send({ error: `no operation with id "${request.params.id}"` });
      }
      return reply.code(200).send(op);
    }
  );
};
