// Media ID backfill for assets created before minting existed (issue #1367,
// ADR-028 — docs/architecture/ADR-028-media-id.md).
//
// Minting (issue #1366) assigns a Media ID in `CouchAssetRepository.create`, so
// every asset created from that version onwards has one. Assets created BEFORE
// it have none: `administrative.mediaId` is absent and the top-level `mediaId`
// mirror is not written at all, so they are invisible to the by-media-id lookup
// and to the exact-match search filter (issue #1368). This module assigns the
// missing identifiers.
//
// RUN MODE — startup migration, OFF by default.
//   Gated by the `MEDIA_ID_BACKFILL_ENABLED` environment variable, which must be
//   exactly `true` (`BACKFILL_FLAG` below). Anything else — unset, empty, `1`,
//   `TRUE` — leaves it off, which is the state every existing deployment stays
//   in until an operator opts in. A startup migration rather than an admin route
//   because it needs NO request context: it runs once per process over whole
//   workspace databases, and the repository facade routes used by request
//   handlers resolve their stack from the ambient request context
//   (per-workspace-repos.ts), which is empty outside a request. An operator
//   enables the flag in the target environment and restarts; the run is
//   re-runnable, so a restart loop cannot corrupt anything.
//
// SAME REGISTRY AND COUNTER. Nothing here mints anything itself. Every
// assignment goes through `AssetRepository.assignMediaIdIfMissing` (asset-repo.ts),
// whose CouchDB implementation calls the live-create path's own `mintMediaId`
// (data/media-id.ts): the write-once per-workspace code claim plus the monotonic
// per-workspace number counter. There is exactly one mechanism.
//
// CREATION ORDER. Candidates are sorted by ULID `id` ascending before any
// assignment, so Media ID numbers increase with creation time (ADR-005: the id
// is a ULID, so lexical order IS creation order). The sort is done HERE, over
// the collected candidate set, rather than relying on the lister: `list()` orders
// by `(createdAt, id)` (couch-asset-repo.ts, asset-repo.ts), which agrees with
// ULID order but is a different key, and a wall-clock `createdAt` can be
// backdated by an import while a ULID cannot.
//
// PER WORKSPACE. One workspace is one CouchDB database here (ADR-028 §2), so one
// invocation of `backfillMediaIds` covers exactly one workspace: its own code,
// its own counter, its own sequence starting at 1. `backfillMediaIdsForStacks`
// loops the provisioned stacks and runs this once per stack.
//
// IDEMPOTENT. `assignMediaIdIfMissing` returns `already-set` without allocating
// a number for an asset that has one, so a second run writes nothing and the
// counter does not move. Only assets with NO Media ID are ever touched, and an
// existing value is never overwritten.
//
// RESUMABLE. There is no run-level cursor or state document to recover: the
// presence of `administrative.mediaId` on each asset IS the progress record.
// An interrupted run leaves every asset it reached assigned and every asset it
// did not reach untouched, so re-running simply continues — assets already done
// take the `already-set` branch for free.
//
// Contracts verified before writing (CLAUDE.md rule 7, against this worktree):
//   * `AssetRepository.assignMediaIdIfMissing(id): Promise<MediaIdAssignment>`
//     and `MediaIdAssignment =
//       { outcome: 'assigned' | 'already-set'; mediaId } | { outcome: 'not-found' }`
//     — src/data/asset-repo.ts. Implementations:
//     `CouchAssetRepository.assignMediaIdIfMissing`
//     (src/data/couch-asset-repo.ts, over `mintMediaId`) and
//     `InMemoryAssetRepository.assignMediaIdIfMissing`
//     (src/data/asset-repo.ts, over `InMemoryMediaIdMinter`).
//   * `AssetRepository.list(opts?: ListOptions): Promise<ListResult>`;
//     `ListOptions { limit?, offset?, status?, parentId?, versionGroupId?,
//     createdFrom?, createdTo? }`; `ListResult { items, limit, offset, total }`
//     — src/data/asset-repo.ts.
//   * `Asset.id` (ULID) and `Asset.mediaId?: string` — src/data/asset-repo.ts.
//   * `MAX_LIMIT` (page-size cap) and `clampLimit` — src/data/asset-repo.ts.
//   * `mintMediaId(couch, opts?)`, the per-workspace code claim and the
//     monotonic counter — src/data/media-id.ts.
//   * `WorkspaceStackResolver.listStackNames(): Promise<string[]>` and
//     `.resolve(stackName?): Promise<WorkspaceConnections>` whose `assets` field
//     is the stack's AssetRepository — src/services/workspace-stack.ts.

import { MAX_LIMIT, type Asset, type ListOptions, type ListResult, type MediaIdAssignment } from './asset-repo.js';

// Environment variable that gates the whole migration. Compared to the exact
// string `true`, matching the house style for boolean env flags
// (e.g. `WATCH_FOLDER_ENABLED`, `DRM_ENABLED`, `AUTO_SUBTITLES_WRITES_S3`).
export const BACKFILL_FLAG = 'MEDIA_ID_BACKFILL_ENABLED';

// Is the backfill enabled in this environment? Default OFF: only the literal
// `true` turns it on, so an unset, empty or differently-spelled value keeps
// every existing deployment unchanged.
export function mediaIdBackfillEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[BACKFILL_FLAG] === 'true';
}

// Minimal structured logger surface, matching src/data/objectkey-backfill.ts and
// src/tams/tams-backfill.ts. Injected so tests capture calls and the caller
// wires the app logger.
export type BackfillLogger = {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
};

// The enumeration surface — a structural subset of `AssetRepository.list`
// (src/data/asset-repo.ts), so the real repository or a fake satisfies it.
export type AssetLister = {
  list(opts?: ListOptions): Promise<ListResult>;
};

// The assignment surface — a structural subset of
// `AssetRepository.assignMediaIdIfMissing` (src/data/asset-repo.ts). This is the
// ONLY way a Media ID is written here, which is what keeps the registry and the
// counter shared with live minting.
export type MediaIdAssigner = {
  assignMediaIdIfMissing(id: string): Promise<MediaIdAssignment>;
};

export type MediaIdBackfillDeps = {
  lister: AssetLister;
  assigner: MediaIdAssigner;
  logger: BackfillLogger;
  // Label for the workspace/stack in log lines and in the summary. Purely
  // descriptive; the scoping itself comes from which repository was injected.
  workspaceLabel?: string;
  // Optional page-size override for enumeration. Defaults to MAX_LIMIT and is
  // clamped to (0, MAX_LIMIT]. Exposed mainly for tests.
  pageSize?: number;
  // When true (default false), enumerate and report what WOULD be assigned
  // without allocating a number or writing anything, so an operator can see the
  // blast radius before committing. A dry run moves no counter.
  dryRun?: boolean;
};

export type MediaIdBackfillFailure = {
  assetId: string;
  error: string;
};

// The summary a backfill run returns.
//   scanned     — assets enumerated across all pages.
//   candidates  — enumerated assets that had NO Media ID (the work to do).
//   assigned    — assets this run gave a Media ID (0 on a dry run).
//   alreadySet  — assets that already had one, counted from the enumeration and
//                 from the `already-set` outcome of a lost race. On a second run
//                 this equals `scanned` and `assigned` is 0.
//   vanished    — candidates that no longer existed at write time (purged
//                 between enumeration and assignment). Not an error.
//   failed      — candidates whose assignment threw; the run continues past them
//                 and a re-run retries them.
//   dryRun      — echoes the mode so a summary is self-describing.
export type MediaIdBackfillSummary = {
  workspaceLabel?: string;
  scanned: number;
  candidates: number;
  assigned: number;
  alreadySet: number;
  vanished: number;
  failed: MediaIdBackfillFailure[];
  dryRun: boolean;
};

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Assign a Media ID to every asset in ONE workspace that does not have one, in
// creation (ULID) order.
//
// Two phases on purpose:
//   1. ENUMERATE every page and collect the candidates (assets with no Media
//      ID). Reading first means the ordering decision is made over the whole
//      set, and it keeps paging stable: assigning while paging mutates no field
//      `list()` filters, sorts or pages on, but collecting first makes that
//      independent of the lister's implementation.
//   2. ASSIGN in ascending ULID order, one asset at a time, sequentially. Not
//      parallel: numbers come from a single per-workspace counter document, and
//      a sequential walk is what makes the Nth-oldest asset get the Nth number
//      rather than whichever write won a race.
// A per-asset failure is recorded and the walk continues — one bad asset never
// aborts the migration, and a re-run picks it up.
export async function backfillMediaIds(
  deps: MediaIdBackfillDeps
): Promise<MediaIdBackfillSummary> {
  const { lister, assigner, logger } = deps;
  const dryRun = deps.dryRun ?? false;
  const workspaceLabel = deps.workspaceLabel;

  const requested = deps.pageSize ?? MAX_LIMIT;
  const pageSize =
    Number.isFinite(requested) && requested > 0
      ? Math.min(MAX_LIMIT, Math.floor(requested))
      : MAX_LIMIT;

  const candidates: Asset[] = [];
  const failed: MediaIdBackfillFailure[] = [];
  let scanned = 0;
  let alreadySet = 0;
  let assigned = 0;
  let vanished = 0;
  let offset = 0;
  let started = false;

  // ---- phase 1: enumerate -------------------------------------------------
  for (;;) {
    const page: ListResult = await lister.list({ limit: pageSize, offset });

    if (!started) {
      logger.info('media-id-backfill: started', {
        ...(workspaceLabel ? { workspace: workspaceLabel } : {}),
        total: page.total,
        dryRun
      });
      started = true;
    }

    for (const asset of page.items) {
      scanned += 1;
      if (asset.mediaId) {
        // Already has one — never reassigned, never overwritten. This is the
        // branch every asset takes on a re-run.
        alreadySet += 1;
        continue;
      }
      candidates.push(asset);
    }

    offset += page.items.length;
    const consumedAll = offset >= page.total;
    const shortPage = page.items.length < pageSize;
    if (page.items.length === 0 || consumedAll || shortPage) {
      break;
    }
  }

  // ---- phase 2: assign in creation (ULID) order ---------------------------
  // Ascending lexical order on the ULID id IS ascending creation order
  // (ADR-005), so the oldest un-numbered asset gets the lowest number.
  candidates.sort((a, b) => a.id.localeCompare(b.id));

  for (const asset of candidates) {
    if (dryRun) {
      logger.info('media-id-backfill: would assign (dry run)', {
        ...(workspaceLabel ? { workspace: workspaceLabel } : {}),
        assetId: asset.id
      });
      continue;
    }
    try {
      const result = await assigner.assignMediaIdIfMissing(asset.id);
      if (result.outcome === 'assigned') {
        assigned += 1;
        logger.info('media-id-backfill: assigned', {
          ...(workspaceLabel ? { workspace: workspaceLabel } : {}),
          assetId: asset.id,
          mediaId: result.mediaId
        });
      } else if (result.outcome === 'already-set') {
        // A concurrent writer (a live create, or another process running the
        // same migration) got there first. Its value stands; this is a no-op,
        // not a conflict to resolve.
        alreadySet += 1;
        logger.info('media-id-backfill: already set by a concurrent writer', {
          ...(workspaceLabel ? { workspace: workspaceLabel } : {}),
          assetId: asset.id,
          mediaId: result.mediaId
        });
      } else {
        // Purged between enumeration and assignment. Nothing to assign.
        vanished += 1;
        logger.info('media-id-backfill: asset vanished before assignment', {
          ...(workspaceLabel ? { workspace: workspaceLabel } : {}),
          assetId: asset.id
        });
      }
    } catch (err) {
      const message = errorMessage(err);
      failed.push({ assetId: asset.id, error: message });
      logger.error('media-id-backfill: assignment failed', {
        ...(workspaceLabel ? { workspace: workspaceLabel } : {}),
        assetId: asset.id,
        error: message
      });
    }
  }

  const summary: MediaIdBackfillSummary = {
    ...(workspaceLabel ? { workspaceLabel } : {}),
    scanned,
    candidates: candidates.length,
    assigned,
    alreadySet,
    vanished,
    failed,
    dryRun
  };
  logger.info('media-id-backfill: complete', {
    ...(workspaceLabel ? { workspace: workspaceLabel } : {}),
    scanned: summary.scanned,
    candidates: summary.candidates,
    assigned: summary.assigned,
    alreadySet: summary.alreadySet,
    vanished: summary.vanished,
    failed: summary.failed.length,
    dryRun
  });
  return summary;
}

// The resolver surface the multi-workspace driver needs — a structural subset of
// `WorkspaceStackResolver` (src/services/workspace-stack.ts): `listStackNames()`
// for the provisioned stacks and `resolve(name)` for that stack's connections,
// of which only `assets` is read here.
export type BackfillStackResolver = {
  listStackNames(): Promise<string[]>;
  resolve(stackName?: string): Promise<{ assets: AssetLister & MediaIdAssigner }>;
};

export type MediaIdBackfillRunOptions = {
  resolver: BackfillStackResolver;
  logger: BackfillLogger;
  env?: NodeJS.ProcessEnv;
  pageSize?: number;
  dryRun?: boolean;
};

// Startup driver: run the backfill once per provisioned workspace/stack.
//
// Returns `undefined` when the flag is off — the default on every deployment —
// having done no reads and no writes. Returns one summary per workspace when it
// is on.
//
// `listStackNames()` is empty on a bare/env-override run (no parameter store),
// in which case the single default resolution is used — the same fallback the
// other once-per-stack sweeps make. Workspaces are processed sequentially so
// the migration cannot flood the shared CouchDB connection, and a failure in one
// workspace is logged and does not stop the others: each has its own independent
// registry and counter.
export async function runMediaIdBackfillOnStartup(
  opts: MediaIdBackfillRunOptions
): Promise<MediaIdBackfillSummary[] | undefined> {
  const env = opts.env ?? process.env;
  if (!mediaIdBackfillEnabled(env)) {
    return undefined;
  }
  const { resolver, logger } = opts;

  const names = await resolver.listStackNames();
  // An empty listing means no parameter store (bare local run / env override):
  // resolve the default stack once. `undefined` is exactly what the other
  // stack-less callers pass.
  const targets: (string | undefined)[] = names.length > 0 ? names : [undefined];

  logger.info('media-id-backfill: enabled, running as a startup migration', {
    flag: BACKFILL_FLAG,
    workspaces: targets.length,
    dryRun: opts.dryRun ?? false
  });

  const summaries: MediaIdBackfillSummary[] = [];
  for (const name of targets) {
    try {
      const connections = await resolver.resolve(name);
      const summary = await backfillMediaIds({
        lister: connections.assets,
        assigner: connections.assets,
        logger,
        ...(name ? { workspaceLabel: name } : {}),
        ...(opts.pageSize !== undefined ? { pageSize: opts.pageSize } : {}),
        ...(opts.dryRun !== undefined ? { dryRun: opts.dryRun } : {})
      });
      summaries.push(summary);
    } catch (err) {
      // One workspace failing (unreachable database, parameter-store blip) must
      // not stop the others, and must not block boot: the migration is
      // re-runnable, so the operator restarts or re-enables and it continues.
      logger.error('media-id-backfill: workspace run failed', {
        ...(name ? { workspace: name } : {}),
        error: errorMessage(err)
      });
    }
  }
  return summaries;
}
