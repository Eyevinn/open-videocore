// Orphaned packaged / rendition output sweep (issue #1243, split from #1044).
//
// #1044 stops NEW orphans accumulating: once a re-run's replacement output is
// confirmed written, the superseded output is deleted on the write path. This
// module cleans up what earlier re-runs ALREADY left behind — output that no
// asset record references any more because a later pipeline run wrote a new
// generation under a new job segment and nothing removed the old one.
//
// IT DOES NOT DEPEND ON #1044. The shared delete path that issue describes is
// not on `main` (there is no superseded-output delete helper to import — the
// only reference to it is the forward-looking comment beside
// `Asset.packagedOutputStale`, src/data/asset-repo.ts). So the sweep is
// self-contained: it reuses the SAME generic prefix-delete primitive every other
// reclamation path on main already uses — `removeObjectsUnderPrefix`
// (src/data/storage.ts), as used by the archived-asset purge sweep
// (src/pipeline/archived-asset-purge-sweep.ts) and the cancelled-completion
// reclaim (src/pipeline/cancelled-transcode-completion.ts). When #1044 lands,
// its write-path delete and this sweep converge on that same primitive.
//
// ── TWO SAFETY RULES, BUILT INTO THE SHAPE ─────────────────────────────────
//
// 1. DRY RUN IS THE DEFAULT, not a flag you remember to pass. The destructive
//    mode is opt-in via `apply: true`. The option is spelled `apply` rather
//    than `dryRun` precisely so that FORGETTING it, mis-spelling it, or losing
//    it in a refactor all fail safe — an absent/invalid option previews. The
//    summary echoes `dryRun` so a run is self-describing (the convention
//    `ObjectKeyBackfillSummary.dryRun` established, src/data/objectkey-backfill.ts).
//
// 2. IT DELETES ONLY WHAT IT CAN PROVE IS DEAD. The sweep never reasons "this
//    is probably not referenced". For each asset it must first POSITIVELY
//    IDENTIFY the live generation — the prefix the asset's current
//    `manifestUrls` / `packagedOutput` resolve to, and the prefix its current
//    `renditions[].objectKey` values live under. Only sibling generations under
//    the same asset prefix are then candidates. If the live generation cannot be
//    identified (no packaged output recorded, manifests that cannot be
//    attributed to a generation, renditions stored in an unexpected layout or
//    another bucket, a relocated output bucket), the asset is SKIPPED with a
//    reason and nothing is deleted for it. "Unsure" always means "leave it".
//
// On top of those: an asset with ANY active job is skipped entirely (a run in
// flight may be writing into a prefix no record points at YET), and a candidate
// generation whose newest object is younger than `minAgeMs` is skipped as
// too-recent, so the sweep can never race a write it cannot see.
//
// ── LAYOUTS SWEPT ──────────────────────────────────────────────────────────
//   packaged bucket:  `<assetId>/<packagerJobId>/…`  (one generation per
//                     packager run; `packagedOutputFromCallback`, packaging.ts)
//   transcode output: `transcode/<assetId>/<jobId>/…` (one generation per encode
//                     run; `transcodeOutputPrefix`, transcode.ts)
// In both the asset id is a whole path segment and the generation is the single
// segment beneath it, so a candidate is always strictly deeper than the asset
// root. The sweep NEVER targets `<assetId>/` itself, and never targets an object
// sitting directly under it (a legacy FLAT package, which `resolvePackagedOutput`
// still resolves).
//
// Contract sources verified before writing (per CLAUDE.md rule 7):
//   - `Asset.packagedOutput` (`{ bucket?, prefix?, masterHlsKey?, masterDashKey? }`),
//     `Asset.manifestUrls` (`{ hls?, dash? }`), `Asset.renditions[].objectKey`,
//     `Asset.packagedOutputStale`, `AssetRepository.list` + `ListOptions` /
//     `ListResult`, `MAX_LIMIT = 200` — src/data/asset-repo.ts.
//   - `JobRepository.findActiveByAssetId(assetId): Promise<Job[]>` (pending /
//     queued / running only, `ACTIVE_JOB_STATUSES`) — src/data/job-repo.ts:386,66.
//   - Packaged layout `<assetId>/<packagerJobId>/` + `packagedBucket()` +
//     `MASTER_HLS_FILENAME` / `MASTER_DASH_FILENAME`, and the `PackagedObjectLister`
//     listing surface (`listObjectsV2(bucket, prefix, recursive) -> Readable` of
//     `{ name }`) — src/pipeline/packaging.ts (`packagedOutputFromCallback`,
//     `resolvePackagedOutput`, `PackagedObjectLister`).
//   - Transcode layout `transcode/<assetId>/<jobId>` — `transcodeOutputPrefix` /
//     `PACKAGED_OUTPUT_PREFIX`, src/pipeline/transcode.ts:50,58.
//   - `WorkspaceStorage.removeObjectsUnderPrefix(prefix): Promise<void>` (lists
//     then bulk-removes; a prefix with no objects is a no-op) — src/data/storage.ts:416.
//   - `parseS3Uri(uri): { bucket, key } | null` — src/routes/assets.ts:2146.
//   - minio `BucketItem` object arm carries `name` / `size` / `lastModified: Date`
//     (the prefix arm carries none of them) —
//     node_modules/minio/dist/esm/internal/type.d.ts `BucketItem`.

import type { Asset, AssetRepository, ListResult } from '../data/asset-repo.js';
import type { JobRepository } from '../data/job-repo.js';
import { parseS3Uri } from '../routes/assets.js';
import { packagedBucket, type PackagedObjectLister } from './packaging.js';
import { PACKAGED_OUTPUT_PREFIX } from './transcode.js';

// How many assets to enumerate per page. `MAX_LIMIT` (src/data/asset-repo.ts) is
// 200 and `list()` clamps to it, so this is the largest page that is not
// silently reduced — the same page size the archived-asset purge sweep walks with.
const SCAN_PAGE_SIZE = 200;

// How old a candidate generation's NEWEST object must be before the sweep will
// delete it. This is the backstop for every write the sweep cannot see on the
// record: a packager run whose callback has not landed, an encode whose
// renditions are not registered yet, an operator copying objects in by hand. 24h
// is far longer than any single packaging or encode run, and these are orphans
// from EARLIER re-runs, so waiting costs nothing.
export const DEFAULT_MIN_ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;

// The minimal delete surface the sweep needs: a subset of `WorkspaceStorage`
// (src/data/storage.ts), declared structurally so the rule is testable without a
// live object store. Identical in shape to `CancelledJobOutputStorage`
// (src/pipeline/cancelled-transcode-completion.ts) and to the prefix half of
// `PurgeStorage` (src/pipeline/archived-asset-purge-sweep.ts) — the one
// primitive all three reclamation paths share.
export type OrphanSweepStorage = {
  removeObjectsUnderPrefix(prefix: string): Promise<void>;
};

type Logger = {
  info?(...a: unknown[]): void;
  warn?(...a: unknown[]): void;
};

// Which output family a candidate or skip belongs to.
export type OrphanKind = 'packaged' | 'rendition';

// Why an asset (or one candidate generation) was NOT swept. Every one of these
// means "nothing was deleted".
//   active-job        — the asset has a pending/queued/running job; a run in
//                       flight may be writing a generation no record names yet.
//   no-live-generation— the live generation could not be POSITIVELY identified
//                       (no `packagedOutput.prefix`, manifests that cannot be
//                       attributed to a generation, no current renditions, or
//                       renditions in an unexpected layout). Rule 2.
//   foreign-bucket    — the asset's live output lives in a DIFFERENT bucket than
//                       the one being swept (a relocated output, issue #208/#210),
//                       so generations here cannot be compared against it.
//   too-recent        — the candidate's newest object is younger than `minAgeMs`.
//   no-storage        — object storage is not configured for this bucket.
//   list-failed       — the object listing errored; the asset is left untouched.
export type OrphanSkipReason =
  | 'active-job'
  | 'no-live-generation'
  | 'foreign-bucket'
  | 'too-recent'
  | 'no-storage'
  | 'list-failed';

export type OrphanSkip = {
  assetId: string;
  kind: OrphanKind;
  reason: OrphanSkipReason;
  // The generation prefix the skip refers to, when the skip is per-candidate
  // (`too-recent`) rather than per-asset.
  prefix?: string;
  // Free-text detail for `list-failed` / `foreign-bucket`. Never a credential.
  detail?: string;
};

// One orphaned generation the sweep found. `deleted` is ALWAYS false on a dry
// run, so a preview summary and an applied summary are directly comparable.
export type OrphanCandidate = {
  assetId: string;
  kind: OrphanKind;
  bucket: string;
  // The generation prefix, trailing-slash terminated: `<assetId>/<jobId>/` for
  // packaged output, `transcode/<assetId>/<jobId>/` for rendition output.
  prefix: string;
  objectCount: number;
  totalBytes: number;
  // ISO timestamp of the newest object under the prefix, when the listing
  // reported one. Absent when no object carried a `lastModified`.
  newestObjectAt?: string;
  // The live generation this one was compared against — recorded so a preview
  // shows WHY the candidate is dead, not just that it is.
  liveGeneration: string;
  deleted: boolean;
  error?: string;
};

export type SweepOrphanedOutputDeps = {
  // Read side: enumerate assets (paged via `list({ limit, offset })`) or fetch
  // the single `assetId` below. Narrowed to the two methods actually used, so a
  // caller (and a test) is not obliged to supply a whole repository.
  assets: Pick<AssetRepository, 'list' | 'get'>;
  // Active-job guard. Only `findActiveByAssetId` is used.
  jobs: Pick<JobRepository, 'findActiveByAssetId'>;
  // Object listing, per bucket. Bound to the stack's MinIO client (a
  // `MinioClient` satisfies `PackagedObjectLister` — see
  // `resolvePackagedOutput`, src/pipeline/packaging.ts). Returning undefined
  // means storage is not configured; the sweep then skips with `no-storage`.
  listerForBucket(bucket: string): PackagedObjectLister | undefined;
  // Delete side, per bucket. Bound to
  // `(bucket) => new WorkspaceStorage(client, bucket)`, mirroring the per-bucket
  // construction in the archived-asset purge sweep's `storageForBucket`. NEVER
  // called on a dry run.
  storageForBucket(bucket: string): OrphanSweepStorage | undefined;
  // The bucket the transcode/encode output (`transcode/<assetId>/<jobId>/`)
  // lands in — `submitTranscode`'s `outputBucket`
  // (`s3://<outputBucket>/transcode/<assetId>/<jobId>`, src/pipeline/transcode.ts:179),
  // which main.ts resolves from `MINIO_PACKAGED_BUCKET ?? DEFAULT_PACKAGED_BUCKET`
  // (src/main.ts:1506-1507) — i.e. TODAY it is the same bucket as the packaged
  // output, with a disjoint prefix. Required rather than defaulted so the caller
  // states which bucket it is sweeping, and so a deployment that splits the two
  // needs no change here.
  transcodeOutputBucket: string;
  // The packaged bucket. Defaults to `packagedBucket()` (MINIO_PACKAGED_BUCKET).
  packagedOutputBucket?: string;
  // OPT-IN DESTRUCTION. Absent / false / anything non-`true` => dry run: the
  // sweep lists and reports and deletes NOTHING. See rule 1 above.
  apply?: boolean;
  // Minimum age of a candidate's newest object. Defaults to
  // DEFAULT_MIN_ORPHAN_AGE_MS; a non-finite or negative value falls back to the
  // default rather than disabling the guard.
  minAgeMs?: number;
  // Injectable clock so the age guard is deterministic in tests.
  now?: () => number;
  // Restrict the sweep to one asset (an operator verifying a single record
  // before a fleet-wide run). Absent => every asset is enumerated.
  assetId?: string;
  logger?: Logger;
};

export type SweepOrphanedOutputSummary = {
  // Echoes the mode, so a summary is self-describing. `true` whenever `apply`
  // was not exactly `true`.
  dryRun: boolean;
  // Assets enumerated.
  scanned: number;
  // Every orphaned generation found, whether or not it was deleted.
  candidates: OrphanCandidate[];
  // Generations actually deleted (0 on a dry run).
  prefixesDeleted: number;
  // Objects / bytes under the deleted generations, as the listing reported them
  // (0 on a dry run). On a dry run read `candidates` for what WOULD be reclaimed.
  objectsDeleted: number;
  bytesReclaimed: number;
  // Everything deliberately left alone, with its reason.
  skipped: OrphanSkip[];
  // Deletions that threw. The sweep continues past them; a later run retries.
  failed: { assetId: string; prefix: string; error: string }[];
};

// One generation under an asset's output prefix, as the listing reports it.
type Generation = {
  // The single path segment beneath the asset prefix (the packager/encode job id).
  id: string;
  objectCount: number;
  totalBytes: number;
  newestMs?: number;
};

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Sweep output orphaned by earlier pipeline re-runs. Dry run unless
// `apply: true`. Best-effort per asset: one asset's failure is recorded and the
// run continues, so a single bad record can never abort the sweep.
export async function sweepOrphanedOutput(
  deps: SweepOrphanedOutputDeps
): Promise<SweepOrphanedOutputSummary> {
  // Rule 1: anything other than an explicit `true` is a dry run.
  const dryRun = deps.apply !== true;
  const now = deps.now ?? (() => Date.now());
  const minAgeMs =
    typeof deps.minAgeMs === 'number' &&
    Number.isFinite(deps.minAgeMs) &&
    deps.minAgeMs >= 0
      ? deps.minAgeMs
      : DEFAULT_MIN_ORPHAN_AGE_MS;
  const packagedBucketName = deps.packagedOutputBucket ?? packagedBucket();

  const summary: SweepOrphanedOutputSummary = {
    dryRun,
    scanned: 0,
    candidates: [],
    prefixesDeleted: 0,
    objectsDeleted: 0,
    bytesReclaimed: 0,
    skipped: [],
    failed: []
  };

  const assets = await listAssets(deps);

  for (const asset of assets) {
    summary.scanned += 1;

    // Guard: a run in flight may be writing into a generation that no record
    // points at YET. Skip the whole asset — both families — until it settles.
    let active: unknown[];
    try {
      active = await deps.jobs.findActiveByAssetId(asset.id);
    } catch (err) {
      summary.skipped.push({
        assetId: asset.id,
        kind: 'packaged',
        reason: 'list-failed',
        detail: errorMessage(err)
      });
      continue;
    }
    if (active.length > 0) {
      summary.skipped.push({ assetId: asset.id, kind: 'packaged', reason: 'active-job' });
      summary.skipped.push({ assetId: asset.id, kind: 'rendition', reason: 'active-job' });
      continue;
    }

    await sweepFamily(deps, summary, asset, {
      kind: 'packaged',
      bucket: packagedBucketName,
      assetPrefix: `${asset.id}/`,
      liveGeneration: livePackagedGeneration(asset, packagedBucketName),
      dryRun,
      minAgeMs,
      nowMs: now()
    });

    await sweepFamily(deps, summary, asset, {
      kind: 'rendition',
      bucket: deps.transcodeOutputBucket,
      assetPrefix: `${PACKAGED_OUTPUT_PREFIX}/${asset.id}/`,
      liveGeneration: liveRenditionGeneration(asset, deps.transcodeOutputBucket),
      dryRun,
      minAgeMs,
      nowMs: now()
    });
  }

  return summary;
}

// The live generation lookup result. `id` identifies the generation that MUST
// NOT be touched; a `skip` instead means the live generation could not be
// positively identified and the asset's whole family is left alone (rule 2).
type LiveGeneration =
  | { id: string }
  | { skip: OrphanSkipReason; detail?: string };

// Which packaged generation the asset's CURRENT output lives in.
//
// The authority is `packagedOutput.prefix` (written from the packager callback's
// `outputPath` by `packagedOutputFromCallback`), cross-checked against
// `manifestUrls` — the thing the issue says must never be touched. Both are
// required to agree when both are present, and either one that cannot be
// attributed to a generation under `<assetId>/` makes the asset unsweepable.
function livePackagedGeneration(asset: Asset, bucket: string): LiveGeneration {
  const hasManifests = Boolean(asset.manifestUrls?.hls || asset.manifestUrls?.dash);
  const persisted = asset.packagedOutput;

  // A relocated output (issue #208/#210) names its own bucket. Generations in
  // THIS bucket cannot be compared against a live prefix in another one.
  if (persisted?.bucket && persisted.bucket !== bucket) {
    return { skip: 'foreign-bucket', detail: persisted.bucket };
  }

  const fromPrefix = generationOf(persisted?.prefix, `${asset.id}/`);

  // The manifest URLs are PUBLIC urls (origin + optional CDN path), so attribute
  // them by locating the `<assetId>/<generation>/` segment pair inside the path
  // rather than by prefix-matching an object key.
  const fromManifests = new Set<string>();
  for (const url of [asset.manifestUrls?.hls, asset.manifestUrls?.dash]) {
    const g = generationFromManifestUrl(url, asset.id);
    if (g !== undefined) fromManifests.add(g);
  }

  if (hasManifests && fromManifests.size === 0) {
    // Manifests exist but point somewhere we cannot map onto a generation (a
    // legacy flat `packaged/<assetId>/index.m3u8` layout from `manifestUrlsFor`,
    // a rewritten CDN path, a relocated destination). We will not guess which
    // sibling is safe to delete.
    return { skip: 'no-live-generation', detail: 'manifest target not attributable' };
  }
  if (fromManifests.size > 1) {
    // HLS and DASH disagree about their generation — exactly the state this
    // sweep must not resolve by deleting one of them.
    return { skip: 'no-live-generation', detail: 'hls/dash generations disagree' };
  }

  const fromManifest = [...fromManifests][0];
  if (fromPrefix !== undefined && fromManifest !== undefined && fromPrefix !== fromManifest) {
    // `packagedOutput` and `manifestUrls` name different generations. Both are
    // live as far as this sweep is concerned, and it refuses to pick.
    return { skip: 'no-live-generation', detail: 'packagedOutput/manifestUrls disagree' };
  }

  const live = fromPrefix ?? fromManifest;
  if (live === undefined || live.length === 0) {
    // No packaged output recorded at all, or a FLAT legacy package whose
    // generation is the asset root itself (`resolvePackagedOutput` still
    // resolves those). Nothing under `<assetId>/` is provably dead.
    return { skip: 'no-live-generation' };
  }
  return { id: live };
}

// Which transcode generation the asset's CURRENT renditions live in.
//
// Every rendition of one encode run shares that run's
// `transcode/<assetId>/<jobId>/` prefix (`transcodeOutputPrefix`). An
// `s3://bucket/key` rendition is resolved via `parseS3Uri` and only counts when
// its bucket is the one being swept.
function liveRenditionGeneration(asset: Asset, bucket: string): LiveGeneration {
  const renditions = asset.renditions ?? [];
  if (renditions.length === 0) {
    // No current renditions => nothing to compare siblings against. Output under
    // the transcode prefix may be an encode whose registration never landed, and
    // the sweep does not adjudicate that.
    return { skip: 'no-live-generation' };
  }

  const assetPrefix = `${PACKAGED_OUTPUT_PREFIX}/${asset.id}/`;
  const generations = new Set<string>();
  let foreign: string | undefined;
  for (const rendition of renditions) {
    const s3 = parseS3Uri(rendition.objectKey);
    if (s3 && s3.bucket !== bucket) {
      foreign = s3.bucket;
      continue;
    }
    const key = s3 ? s3.key : rendition.objectKey;
    const g = generationOf(key, assetPrefix);
    if (g !== undefined && g.length > 0) generations.add(g);
  }

  if (generations.size === 0) {
    // Renditions exist but none of them resolve to a generation under this
    // bucket's transcode prefix (a foreign bucket, a flat legacy key, a
    // clip/export output elsewhere). We cannot tell which sibling is dead.
    return foreign !== undefined
      ? { skip: 'foreign-bucket', detail: foreign }
      : { skip: 'no-live-generation', detail: 'renditions not under the transcode prefix' };
  }
  if (generations.size > 1) {
    // Renditions spread across several encode runs. Both/all are live.
    return { skip: 'no-live-generation', detail: 'renditions span multiple generations' };
  }
  return { id: [...generations][0] };
}

type FamilyPlan = {
  kind: OrphanKind;
  bucket: string;
  // Trailing-slash prefix the asset's generations sit directly beneath.
  assetPrefix: string;
  liveGeneration: LiveGeneration;
  dryRun: boolean;
  minAgeMs: number;
  nowMs: number;
};

// Sweep one output family (packaged or rendition) for one asset.
async function sweepFamily(
  deps: SweepOrphanedOutputDeps,
  summary: SweepOrphanedOutputSummary,
  asset: Asset,
  plan: FamilyPlan
): Promise<void> {
  // Rule 2: no positively identified live generation => touch nothing.
  if ('skip' in plan.liveGeneration) {
    summary.skipped.push({
      assetId: asset.id,
      kind: plan.kind,
      reason: plan.liveGeneration.skip,
      ...(plan.liveGeneration.detail ? { detail: plan.liveGeneration.detail } : {})
    });
    return;
  }
  const live = plan.liveGeneration.id;

  const lister = deps.listerForBucket(plan.bucket);
  if (!lister) {
    summary.skipped.push({ assetId: asset.id, kind: plan.kind, reason: 'no-storage' });
    return;
  }

  let generations: Generation[];
  try {
    generations = await listGenerations(lister, plan.bucket, plan.assetPrefix);
  } catch (err) {
    summary.skipped.push({
      assetId: asset.id,
      kind: plan.kind,
      reason: 'list-failed',
      detail: errorMessage(err)
    });
    return;
  }

  // Defence in depth: the live generation must actually be present in the
  // listing. If the record names a generation that is not there, the listing and
  // the record disagree about reality and the sweep refuses to delete siblings on
  // the strength of it.
  if (!generations.some((g) => g.id === live)) {
    summary.skipped.push({
      assetId: asset.id,
      kind: plan.kind,
      reason: 'no-live-generation',
      detail: 'live generation absent from the listing'
    });
    return;
  }

  for (const generation of generations) {
    // THE INVARIANT. The live generation — the asset's current renditions, and
    // its `manifestUrls` / `packagedOutput` target — is never a candidate.
    if (generation.id === live) continue;
    // `generationOf` never yields an empty id, so a candidate is always strictly
    // deeper than `assetPrefix`; assert it anyway so no future change can make
    // the asset root deletable.
    if (generation.id.length === 0) continue;

    const prefix = `${plan.assetPrefix}${generation.id}/`;

    // Age guard: never delete something a write we cannot see may still own.
    if (
      generation.newestMs !== undefined &&
      plan.nowMs - generation.newestMs < plan.minAgeMs
    ) {
      summary.skipped.push({
        assetId: asset.id,
        kind: plan.kind,
        reason: 'too-recent',
        prefix
      });
      continue;
    }

    const candidate: OrphanCandidate = {
      assetId: asset.id,
      kind: plan.kind,
      bucket: plan.bucket,
      prefix,
      objectCount: generation.objectCount,
      totalBytes: generation.totalBytes,
      ...(generation.newestMs !== undefined
        ? { newestObjectAt: new Date(generation.newestMs).toISOString() }
        : {}),
      liveGeneration: `${plan.assetPrefix}${live}/`,
      deleted: false
    };
    summary.candidates.push(candidate);

    if (plan.dryRun) {
      deps.logger?.info?.(
        '[orphaned-output-sweep] would delete %s orphan %s (%d object(s), live generation %s)',
        plan.kind,
        prefix,
        generation.objectCount,
        candidate.liveGeneration
      );
      continue;
    }

    const storage = deps.storageForBucket(plan.bucket);
    if (!storage) {
      candidate.error = 'object storage is not configured for this bucket';
      summary.skipped.push({ assetId: asset.id, kind: plan.kind, reason: 'no-storage', prefix });
      continue;
    }

    try {
      await storage.removeObjectsUnderPrefix(prefix);
      candidate.deleted = true;
      summary.prefixesDeleted += 1;
      summary.objectsDeleted += generation.objectCount;
      summary.bytesReclaimed += generation.totalBytes;
      deps.logger?.info?.(
        '[orphaned-output-sweep] deleted %s orphan %s (%d object(s))',
        plan.kind,
        prefix,
        generation.objectCount
      );
    } catch (err) {
      const error = errorMessage(err);
      candidate.error = error;
      summary.failed.push({ assetId: asset.id, prefix, error });
      deps.logger?.warn?.(
        '[orphaned-output-sweep] failed to delete %s orphan %s: %s',
        plan.kind,
        prefix,
        error
      );
    }
  }
}

// Enumerate the assets to sweep. One asset when `assetId` is set, otherwise
// every asset, paged — `list()` clamps `limit` to MAX_LIMIT and returns
// `{ items, total }` (ListResult), so the offset walk terminates.
async function listAssets(deps: SweepOrphanedOutputDeps): Promise<Asset[]> {
  if (deps.assetId) {
    const one = await deps.assets.get(deps.assetId);
    return one ? [one] : [];
  }
  const out: Asset[] = [];
  let offset = 0;
  for (;;) {
    const page: ListResult = await deps.assets.list({ limit: SCAN_PAGE_SIZE, offset });
    out.push(...page.items);
    if (page.items.length < SCAN_PAGE_SIZE) break;
    offset += page.items.length;
    if (offset >= page.total) break;
  }
  return out;
}

// Group every object under `assetPrefix` by its generation segment. Objects
// sitting DIRECTLY under `assetPrefix` (no generation segment) are ignored
// entirely — they belong to a flat legacy layout this sweep never deletes.
async function listGenerations(
  lister: PackagedObjectLister,
  bucket: string,
  assetPrefix: string
): Promise<Generation[]> {
  const items = await listObjects(lister, bucket, assetPrefix);
  const byId = new Map<string, Generation>();
  for (const item of items) {
    const id = generationOf(item.name, assetPrefix);
    if (id === undefined || id.length === 0) continue;
    const entry = byId.get(id) ?? { id, objectCount: 0, totalBytes: 0 };
    entry.objectCount += 1;
    entry.totalBytes += item.size ?? 0;
    const ms = item.lastModified ? new Date(item.lastModified).getTime() : undefined;
    if (ms !== undefined && Number.isFinite(ms)) {
      entry.newestMs = entry.newestMs === undefined ? ms : Math.max(entry.newestMs, ms);
    }
    byId.set(id, entry);
  }
  return [...byId.values()];
}

type ListedObject = { name?: string; size?: number; lastModified?: Date | string };

// Drain a recursive `listObjectsV2` listing. The minio client emits one 'data'
// event per object across every internal continuation page, so there is no
// truncation to guard against (same reasoning as `WorkspaceStorage.listUnderPrefix`,
// src/data/storage.ts). Errors reject, so the caller can skip the asset.
function listObjects(
  lister: PackagedObjectLister,
  bucket: string,
  prefix: string
): Promise<ListedObject[]> {
  return new Promise<ListedObject[]>((resolve, reject) => {
    const items: ListedObject[] = [];
    const stream = lister.listObjectsV2(bucket, prefix, true);
    stream.on('data', (obj: ListedObject) => {
      // Only the object arm of minio's `BucketItem` union carries `name`; a
      // prefix item from a non-recursive backend is ignored.
      if (obj?.name) items.push(obj);
    });
    stream.on('end', () => resolve(items));
    stream.on('error', reject);
  });
}

// The single path segment directly beneath `assetPrefix` in `key`, or undefined
// when `key` does not sit under `assetPrefix` at all. Returns '' for an object
// sitting directly under the prefix (no generation segment), which callers treat
// as "not a generation" — so this function can never nominate the asset root.
function generationOf(key: string | undefined, assetPrefix: string): string | undefined {
  if (!key) return undefined;
  // Normalise an absolute/leading-slash key the way `scopedKey` does, so a
  // `/<assetId>/<job>/…` form still attributes correctly.
  const normalised = key.replace(/^\/+/, '');
  if (!normalised.startsWith(assetPrefix)) return undefined;
  const rest = normalised.slice(assetPrefix.length);
  const slash = rest.indexOf('/');
  if (slash < 0) return ''; // direct child object — flat layout, never a candidate
  return rest.slice(0, slash);
}

// Attribute a PUBLIC manifest URL to a generation by locating the
// `/<assetId>/<generation>/` segment pair in its path. Returns undefined when
// the URL carries no such pair (so the caller refuses to sweep the asset).
function generationFromManifestUrl(
  url: string | undefined,
  assetId: string
): string | undefined {
  if (!url) return undefined;
  // Strip a scheme+host if present, then query/fragment, leaving a path.
  let path = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, '');
  path = path.split(/[?#]/)[0] ?? '';
  const segments = path.split('/').filter((s) => s.length > 0);
  // The generation is the segment immediately AFTER the asset id, and there must
  // be at least one more segment after it (the manifest filename) — otherwise the
  // "generation" we read is really the filename of a flat layout.
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i] !== assetId) continue;
    const generation = segments[i + 1];
    const next = segments[i + 2];
    if (generation && next) return generation;
  }
  return undefined;
}
