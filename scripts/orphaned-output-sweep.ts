// Thin CLI entry for the orphaned packaged / rendition output sweep (issue #1243).
//
// Wires an asset enumerator, the active-job guard, a per-bucket object lister and
// a per-bucket delete surface into `sweepOrphanedOutput`
// (src/pipeline/orphaned-output-sweep.ts) and runs it once, printing the
// machine-readable run summary as the final line.
//
// The sweep reclaims packaged (`<assetId>/<packagerJobId>/`) and rendition
// (`transcode/<assetId>/<jobId>/`) output that earlier pipeline re-runs left
// behind. It NEVER touches an asset's current renditions or the generation its
// `manifestUrls` / `packagedOutput` resolve to, and it skips any asset whose live
// generation it cannot positively identify — see the core module for the full
// contract and every skip reason.
//
// DRY RUN IS THE DEFAULT. Running this with no flags lists and reports and
// deletes nothing. Deletion requires the explicit `--apply`, and the core module
// treats anything other than a literal `true` as a dry run, so a dropped flag
// previews rather than destroys.
//
// Run (dry run — preview, deletes nothing):
//   tsx scripts/orphaned-output-sweep.ts
//   tsx scripts/orphaned-output-sweep.ts --asset <assetId>
// Run (apply, after reading the preview):
//   tsx scripts/orphaned-output-sweep.ts --apply
//
// OPERATIONAL WIRING (mirrors scripts/objectkey-backfill.ts): the
// request-independent, all-stacks enumeration path and the per-stack MinIO client
// are resolved per request in the running app (WorkspaceStackResolver /
// WorkspaceStorage), and there is no committed stand-alone operator enumeration
// entrypoint on main yet. So this script constructs SAFE, runnable defaults — an
// empty in-memory repo and resolvers that report no object storage — which make a
// default run a well-defined no-op outside a live process. An operator runs the
// real sweep by replacing `makeAssets` / `makeJobs` / `makeListerForBucket` /
// `makeStorageForBucket` below with the deployment's concrete repos + storage
// (the same repositories and `WorkspaceStorage` the API wires in src/main.ts),
// pointed at the affected stack. Every collaborator is injected precisely so that
// swap is a one-line change and the core logic stays fully tested.
//
// Contract sources verified before writing (per CLAUDE.md rule 7):
//   - `sweepOrphanedOutput(deps)` / `SweepOrphanedOutputDeps` /
//     `SweepOrphanedOutputSummary` — src/pipeline/orphaned-output-sweep.ts.
//   - `AssetRepository.list` / `.get` and `JobRepository.findActiveByAssetId`
//     (both satisfied by the in-memory implementations) — src/data/asset-repo.ts,
//     src/data/job-repo.ts:386.
//   - `packagedBucket()` (MINIO_PACKAGED_BUCKET / DEFAULT_PACKAGED_BUCKET) —
//     src/pipeline/packaging.ts:91.
//   - `PackagedObjectLister` (`listObjectsV2(bucket, prefix, recursive)`) —
//     src/pipeline/packaging.ts; `WorkspaceStorage.removeObjectsUnderPrefix` —
//     src/data/storage.ts:416.

import { InMemoryAssetRepository, type AssetRepository } from '../src/data/asset-repo.js';
import { InMemoryJobRepository, type JobRepository } from '../src/data/job-repo.js';
import { packagedBucket, type PackagedObjectLister } from '../src/pipeline/packaging.js';
import {
  sweepOrphanedOutput,
  type OrphanSweepStorage
} from '../src/pipeline/orphaned-output-sweep.js';

const logger = {
  info: (...args: unknown[]) => console.log(...args),
  warn: (...args: unknown[]) => console.warn(...args)
};

// The asset enumerator. The sweep only needs the verified
// `AssetRepository.list` / `.get` contracts, so any AssetRepository satisfies it.
//
// TODO(operator wiring): replace with the deployment's all-stacks enumeration
// path (the PerWorkspaceAssetRepository / CouchAssetRepository the API wires),
// pointed at the affected stack. The in-memory repo here yields zero assets, so
// the default run is a safe no-op.
function makeAssets(): Pick<AssetRepository, 'list' | 'get'> {
  return new InMemoryAssetRepository();
}

// The active-job guard. An asset with any pending/queued/running job is skipped
// whole, because a run in flight may be writing into a generation no record
// points at yet.
//
// TODO(operator wiring): use the SAME stack's concrete job repository as the
// asset repo above, or the guard cannot see in-flight runs.
function makeJobs(): Pick<JobRepository, 'findActiveByAssetId'> {
  return new InMemoryJobRepository();
}

// Per-bucket object listing. Must expose the verified `PackagedObjectLister`
// shape; a real MinioClient satisfies it directly.
//
// TODO(operator wiring): return the stack's MinIO client. Returning undefined
// (the default) makes every asset skip with `no-storage`, so a misconfigured run
// deletes nothing.
function makeListerForBucket(): (bucket: string) => PackagedObjectLister | undefined {
  return (_bucket: string) => undefined;
}

// Per-bucket delete surface. Must expose the verified
// `WorkspaceStorage.removeObjectsUnderPrefix` shape.
//
// TODO(operator wiring): return `new WorkspaceStorage(stackClient, bucket)`,
// mirroring the per-bucket construction the archived-asset purge sweep uses.
// Returning undefined (the default) means nothing can be deleted.
function makeStorageForBucket(): (bucket: string) => OrphanSweepStorage | undefined {
  return (_bucket: string) => undefined;
}

// The bucket transcode/encode output lands in. In this deployment it is the SAME
// bucket as the packaged output: main.ts resolves `outputBucket` from
// `MINIO_PACKAGED_BUCKET ?? DEFAULT_PACKAGED_BUCKET` (src/main.ts:1506-1507) and
// passes it as `submitTranscode`'s `outputBucket`
// (`s3://<outputBucket>/transcode/<assetId>/<jobId>`, src/pipeline/transcode.ts:179).
// The two families stay disjoint because their prefixes differ (`<assetId>/`
// versus `transcode/<assetId>/`), and the sweep takes them as two separate
// buckets so a deployment that later splits them needs no code change here.
function transcodeOutputBucket(): string {
  return packagedBucket();
}

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index < 0) return undefined;
  return process.argv[index + 1];
}

async function main(): Promise<void> {
  // Opt-in destruction. Absent => dry run (the core module also defaults to a
  // dry run for anything that is not exactly `true`).
  const apply = process.argv.includes('--apply');
  const assetId = argValue('--asset');

  const summary = await sweepOrphanedOutput({
    assets: makeAssets(),
    jobs: makeJobs(),
    listerForBucket: makeListerForBucket(),
    storageForBucket: makeStorageForBucket(),
    packagedOutputBucket: packagedBucket(),
    transcodeOutputBucket: transcodeOutputBucket(),
    ...(assetId ? { assetId } : {}),
    apply,
    logger
  });

  // Machine-readable summary as the final line for scripting/CI.
  console.log(JSON.stringify(summary));
  // Non-zero exit if any deletion failed, so a cron/CI invocation surfaces
  // partial failures without aborting the run itself.
  if (summary.failed.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('orphaned-output-sweep: fatal', err);
  process.exitCode = 1;
});
