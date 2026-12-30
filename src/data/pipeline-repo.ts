// PipelineExecution repository (PipelineExecution feature).
//
// A PipelineExecution is a first-class record of a named pipeline being run
// against a single asset. It replaces the ad-hoc pipelineStatus/
// pipelineTranscodeJobId/pipelineError fields that previously lived on Asset.
//
// Each execution carries an ordered list of StepExecution entries whose status
// advances as OSC callbacks arrive (see src/routes/internal.ts). Only an
// in-memory implementation is provided — executions are ephemeral orchestration
// state, not durable domain records, so no CouchDB backing is required yet.

import { monotonicFactory } from 'ulid';
import type { PipelineStepName } from '../pipeline/pipelines.js';
import type { StepErrorDetail } from '../pipeline/step-error-detail.js';
// Shared DRM vocabulary (ADR-008 §5.1), imported from the same module the asset
// model uses so the per-execution request and the persisted asset state cannot
// drift apart.
import type { DrmSystemId, ProtectionScheme } from '../types/drm.js';
import { drmEnabled } from '../types/drm.js';

const ulid = monotonicFactory();

// Terminal states are `done`, `failed` and `skipped`.
//
// `skipped` (issue #789) is distinct from `done`: the step did NOT run because
// the OPTIONAL service instance it needs is not configured for this stack (see
// the `subtitles` / `scene-detect` steps in routes/assets.ts). Reporting `done`
// for that case made a no-op indistinguishable from a completed run. A skipped
// step is NOT a failure — it settles the step and still lets the execution
// complete (see `isStepComplete`) — and carries a human-readable `skipReason`.
export type StepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

// Is a step settled in a way that does not hold the execution open or fail it?
// `done` and `skipped` both qualify; `pending`/`running` do not, and `failed`
// closes the execution out on the failure path instead. Used by every
// execution-completion check (routes/assets.ts, routes/internal.ts,
// pipeline/encore-callback-poller.ts) so an execution whose only unfinished
// work is an unconfigured optional step still reports overall completion.
export function isStepComplete(step: StepExecution): boolean {
  return step.status === 'done' || step.status === 'skipped';
}

// Is a step in a terminal state (no further transition is expected)? Used by
// cancellation so an already-settled step is not retroactively marked failed.
export function isStepTerminal(step: StepExecution): boolean {
  return step.status === 'done' || step.status === 'skipped' || step.status === 'failed';
}

// The closed set of step-failure declarers (see `StepExecution.failureReason`).
//
// `package-stall` — the stalled-package sweep gave up waiting for the packager's
// completion callback after its bound (DEFAULT_PACKAGE_STALL_TIMEOUT_MS,
// src/pipeline/stalled-package-reconciler.ts). NOT a verdict that the run
// failed: the run may still complete and report success afterwards, which is why
// this has to be recognisable from a real packager failure.
//
// A `const` tuple so a new value cannot be introduced without this union
// following it.
export const STEP_FAILURE_REASONS = ['package-stall'] as const;
export type StepFailureReason = (typeof STEP_FAILURE_REASONS)[number];

export type StepExecution = {
  name: PipelineStepName;
  status: StepStatus;
  jobId?: string; // internal job repo ID (transcode steps)
  encoreJobId?: string; // Encore external job ID (transcode steps)
  error?: string;
  // Machine-readable companion to `error` for the failure classes we can
  // recognise (issue #1060). ADDITIVE and OPTIONAL in exactly the way
  // `skipReason` below is: `error` keeps carrying the same free text it always
  // did, the status enum is untouched, and a failure we cannot classify simply
  // leaves this absent. Present today only for `source_read_failed` — a
  // transcode whose SOURCE object could not be read (404/403/connection), where
  // it carries the redacted source location, the HTTP status, and the
  // transcoder job + asset ids so the caller does not have to open the
  // transcoder job and then the bucket to find out the key is missing. Built by
  // buildSourceReadErrorDetail (src/pipeline/encore-source-read-failure.ts).
  // A failed `package` step carries one of the `packager_*` codes instead
  // (issue #1338): `packager_timeout` from the completion watchdog,
  // `packager_unsupported_media` / `packager_auth` / `packager_failed` from the
  // packager's failure callback. Those details carry the code and a fixed
  // user-safe sentence ONLY — no job URL, host or credential — because the
  // packager's own text can contain all three and stays on `error` and in the
  // server logs. Built by src/pipeline/package-failure-detail.ts.
  //
  // A step settled by a CANCEL carries `code: 'cancelled'` (issue #1339) —
  // DELETE /api/v1/pipelines/:executionId, or DELETE /api/v1/jobs/:id on the
  // job behind a running `transcode` step. That code is the only one here that
  // does not mean something went wrong: a cancelled run has to report `failed`
  // because `failed` is the only terminal status `StepStatus` and
  // `PipelineExecution['status']` carry, and this is what tells a caller the
  // run was stopped rather than broken. Built by
  // src/pipeline/cancelled-run-detail.ts.
  errorDetail?: StepErrorDetail;
  // WHO declared this step failed, as a closed set of values that only our own
  // sweeps write (#1044 review, finding 7). Distinct from `error`/`errorDetail`:
  // both of those carry text that originates OUTSIDE the API (the packager's
  // failure callback writes its caller-supplied `message` verbatim into `error`
  // — src/routes/internal.ts POST /packagerCallback/failure, which is
  // unauthenticated by design), so neither can carry a control signal. This
  // field is never populated from request input anywhere; the only writer is the
  // stalled-package sweep (src/pipeline/stalled-package-reconciler.ts), and the
  // only reader is the run-identity guard that has to tell "we stopped waiting
  // for this callback" apart from "the run failed"
  // (packagingAbandonedByStallSweep, src/pipeline/package-job.ts).
  //
  // ADDITIVE and OPTIONAL exactly like `skipReason` and `errorDetail`: the
  // status enum is untouched, `error` keeps its free text, and a failure with no
  // recognised declarer simply leaves this absent. Deliberately NOT part of
  // `stepExecutionSchema` (src/routes/pipelines.ts, src/routes/assets.ts): it is
  // internal orchestration state, so the serialised response contract — and
  // openapi.json with it — is unchanged.
  failureReason?: StepFailureReason;
  // Why a `skipped` step did not run (issue #789), e.g. the optional service
  // instance for this stack is unconfigured. Only set when status is `skipped`;
  // `error` stays reserved for genuine failures.
  skipReason?: string;
  startedAt?: string;
  completedAt?: string;
  progress?: number; // 0-100, populated at read time from the linked job
};

export type PipelineExecution = {
  id: string; // ULID
  assetId: string;
  pipelineName: string;
  status: 'running' | 'done' | 'failed';
  steps: StepExecution[];
  // Optional per-execution destination override (issue #207). A normalized
  // destination bucket/folder identifier (always trailing-slash terminated).
  // When absent, later stages (packager relocation, delivery — #208/#210) fall
  // back to the provisioned instance-level default. Persisted so the pipeline
  // and delivery endpoint can both resolve the destination actually used.
  destinationBucket?: string;
  // Optional per-execution DRM request (ADR-008 §8 / issue #1259), mirroring
  // `destinationBucket` above: an OPTIONAL override supplied at execution
  // creation time, persisted so the later package stage resolves what the caller
  // actually asked for instead of re-deriving it.
  //
  // `requested: true` is the only permitted value — absence IS "no protection
  // requested", so there is one representation of the clear path (the
  // `Asset.packagedOutputStale` marker convention). The three optional members
  // are per-execution overrides of the stack-level defaults (ADR-008 §5.2):
  // omitted means "use the stack configuration".
  //
  // Request intent only — it carries no key material and no key identifiers
  // (ADR-008 D4); the resulting state lands on the asset as `Asset.drm`.
  drm?: { requested: true; providerId?: string; systems?: DrmSystemId[]; scheme?: ProtectionScheme };
  // The canonical location the packaged output actually landed at, resolved
  // after post-package relocation (issue #208, ADR-011). When a per-execution
  // `destinationBucket` override is set, PackagingService server-side-copies the
  // produced CMAF/HLS/DASH objects there and records the resolved
  // `{bucket, prefix}` here so delivery-URL resolution (issue #210) can read the
  // location actually used rather than re-deriving it. Absent when no override
  // was supplied (delivery then falls back to the provisioned default).
  resolvedOutputLocation?: { bucket: string; prefix: string };
  // PackagingIds whose post-package relocation has already run (issue #208). The
  // packager success callback can fire more than once for the same packagingId
  // (retries, at-least-once callback delivery); recording completed ids here
  // makes the server-side copy idempotent so a repeat callback neither re-copies
  // nor double-counts. Absent/empty when no relocation has run.
  relocatedPackagingIds?: string[];
  createdAt: string;
  updatedAt: string;
};

export interface PipelineRepository {
  create(input: {
    assetId: string;
    pipelineName: string;
    steps: PipelineStepName[];
    destinationBucket?: string;
    // Per-execution DRM request (ADR-008, issue #1259), accepted at creation
    // time exactly like `destinationBucket`. Dropped unless `DRM_ENABLED` is on
    // (ADR-008 D9), so a flag-off execution record is identical to a pre-#1259
    // one. Not patchable: an execution's request does not change mid-flight,
    // mirroring `destinationBucket`'s absence from the `update` patch type.
    drm?: PipelineExecution['drm'];
  }): Promise<PipelineExecution>;
  get(id: string): Promise<PipelineExecution | undefined>;
  update(
    id: string,
    patch: Partial<
      Pick<
        PipelineExecution,
        'status' | 'steps' | 'resolvedOutputLocation' | 'relocatedPackagingIds'
      >
    >
  ): Promise<PipelineExecution | undefined>;
  listByAsset(assetId: string): Promise<PipelineExecution[]>;
  listAll(opts?: {
    status?: 'running' | 'done' | 'failed';
    limit?: number;
    offset?: number;
  }): Promise<{ items: PipelineExecution[]; total: number }>;
  // Find the most recent running execution for an asset that has the given step
  // in 'running' state.
  findRunningByAssetAndStep(
    assetId: string,
    step: PipelineStepName
  ): Promise<PipelineExecution | undefined>;
}

export class InMemoryPipelineRepository implements PipelineRepository {
  private readonly store = new Map<string, PipelineExecution>();

  async create(input: {
    assetId: string;
    pipelineName: string;
    steps: PipelineStepName[];
    destinationBucket?: string;
    drm?: PipelineExecution['drm'];
  }): Promise<PipelineExecution> {
    const now = new Date().toISOString();
    const id = ulid();
    const execution: PipelineExecution = {
      id,
      assetId: input.assetId,
      pipelineName: input.pipelineName,
      status: 'running',
      steps: input.steps.map((name) => ({ name, status: 'pending' })),
      ...(input.destinationBucket !== undefined
        ? { destinationBucket: input.destinationBucket }
        : {}),
      // DRM request (ADR-008 D9): recorded only with the flag on.
      ...(drmEnabled() && input.drm !== undefined ? { drm: cloneDrmRequest(input.drm) } : {}),
      createdAt: now,
      updatedAt: now
    };
    this.store.set(id, execution);
    return clone(execution);
  }

  async get(id: string): Promise<PipelineExecution | undefined> {
    const found = this.store.get(id);
    return found ? clone(found) : undefined;
  }

  async update(
    id: string,
    patch: Partial<
      Pick<
        PipelineExecution,
        'status' | 'steps' | 'resolvedOutputLocation' | 'relocatedPackagingIds'
      >
    >
  ): Promise<PipelineExecution | undefined> {
    const existing = this.store.get(id);
    if (!existing) {
      return undefined;
    }
    const next: PipelineExecution = {
      ...existing,
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.steps !== undefined ? { steps: patch.steps } : {}),
      ...(patch.resolvedOutputLocation !== undefined
        ? { resolvedOutputLocation: patch.resolvedOutputLocation }
        : {}),
      ...(patch.relocatedPackagingIds !== undefined
        ? { relocatedPackagingIds: patch.relocatedPackagingIds }
        : {}),
      updatedAt: new Date().toISOString()
    };
    this.store.set(id, next);
    return clone(next);
  }

  async listByAsset(assetId: string): Promise<PipelineExecution[]> {
    return [...this.store.values()]
      .filter((e) => e.assetId === assetId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map(clone);
  }

  async listAll(opts?: {
    status?: 'running' | 'done' | 'failed';
    limit?: number;
    offset?: number;
  }): Promise<{ items: PipelineExecution[]; total: number }> {
    let all = [...this.store.values()].sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)
    );
    if (opts?.status) {
      all = all.filter((e) => e.status === opts.status);
    }
    const total = all.length;
    const offset = opts?.offset ?? 0;
    const limit = opts?.limit ?? 50;
    return { items: all.slice(offset, offset + limit).map(clone), total };
  }

  async findRunningByAssetAndStep(
    assetId: string,
    step: PipelineStepName
  ): Promise<PipelineExecution | undefined> {
    const candidates = [...this.store.values()]
      .filter(
        (e) =>
          e.assetId === assetId &&
          e.status === 'running' &&
          e.steps.some((s) => s.name === step && s.status === 'running')
      )
      // Most recent first.
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    return candidates.length > 0 ? clone(candidates[0]) : undefined;
  }
}

function clone(execution: PipelineExecution): PipelineExecution {
  return {
    ...execution,
    // `errorDetail` (#1060) is the only nested object on a step, so it is copied
    // explicitly — a shallow step spread would otherwise hand callers a
    // reference into the store.
    steps: execution.steps.map((s) => ({
      ...s,
      ...(s.errorDetail !== undefined
        ? {
            errorDetail: {
              ...s.errorDetail,
              ...(s.errorDetail.source !== undefined
                ? { source: { ...s.errorDetail.source } }
                : {})
            }
          }
        : {})
    })),
    ...(execution.resolvedOutputLocation !== undefined
      ? { resolvedOutputLocation: { ...execution.resolvedOutputLocation } }
      : {}),
    ...(execution.relocatedPackagingIds !== undefined
      ? { relocatedPackagingIds: [...execution.relocatedPackagingIds] }
      : {}),
    // The DRM request (#1259) is a nested object with a nested array, so — like
    // `resolvedOutputLocation` above — it is copied rather than shared.
    ...(execution.drm !== undefined ? { drm: cloneDrmRequest(execution.drm) } : {})
  };
}

// Deep-copy a per-execution DRM request (#1259) field by field, so neither the
// store nor a caller can mutate the other's object and no non-contract member
// rides along. Exported-shape-identical to `PipelineExecution['drm']`.
export function cloneDrmRequest(
  drm: NonNullable<PipelineExecution['drm']>
): NonNullable<PipelineExecution['drm']> {
  return {
    requested: true,
    ...(drm.providerId !== undefined ? { providerId: drm.providerId } : {}),
    ...(drm.systems !== undefined ? { systems: [...drm.systems] } : {}),
    ...(drm.scheme !== undefined ? { scheme: drm.scheme } : {})
  };
}
