// Ingest job repository (issue #5: URL-pull ingest).
//
// An IngestJob tracks the asynchronous pull of a remote source (HTTP/S or S3)
// into MinIO. It mirrors the asset repository design: a workspace-scoped
// interface with an in-memory implementation for tests/dev and a CouchDB-backed
// implementation for production (see couch-job-repo.ts). The job is the unit of
// observability for the pull worker — clients poll GET /api/v1/jobs/:id to see
// status, progress, and any terminal error.

import type { MessageFailureClass } from '../encore-scaler/retry-policy.js';
import { currentDocumentStackName } from '../services/request-stack-context.js';

// ---------------------------------------------------------------------------
// Job model + lifecycle
// ---------------------------------------------------------------------------

// Caller-facing interruption reasons (#515). A job may be non-terminally
// interrupted by an infrastructure/topology event (NOT a media failure) and
// auto-recovered. This is the distinguishable, clearly-recoverable reason a
// caller reads to tell an interruption apart from a genuine `failed` outcome.
//
// Currently the only value is 'interrupted_by_scaledown': the job's shared
// worker pool scaled a worker away mid-job (#513 drain boundary), so the work
// was lost to a topology event and re-enqueued. It maps 1:1 from the internal
// 'interrupted_by_scaledown' FailureClass (src/encore-scaler/retry-policy.ts)
// but is a SEPARATE caller-facing vocabulary so the internal set can evolve
// without changing the public contract. It is a modelled as an additive,
// OPTIONAL field so the existing `status` enum stays backward compatible: an
// interrupted job stays `running` (it is being auto-retried) and merely gains
// this reason annotation rather than transitioning to a new status value.
export const JOB_INTERRUPTION_REASONS = ['interrupted_by_scaledown'] as const;
export type JobInterruptionReason = (typeof JOB_INTERRUPTION_REASONS)[number];

// A single dispatch of a transcode job to an Encore instance (ADR-012, #379).
// Persisted durably on the Job record so the attempt history outlives the
// TTL'd Valkey retry keys (#380). `startedAt` is stamped when the scaler
// dispatches the attempt; `endedAt`/`classification` are populated on
// completion by the poller (#381). `classification` reuses the retry policy's
// MessageFailureClass (src/encore-scaler/retry-policy.ts) — the message-derived
// subset only. A completed encode attempt always ended with (or without) an Encore
// failure message; the topology-event class 'interrupted_by_scaledown' (#514) is
// NEVER a completed-attempt classification, so it is intentionally excluded from
// this caller-facing field. Do NOT redefine it.
export type EncodeAttempt = {
  index: number;
  startedAt: string;
  endedAt?: string;
  classification?: MessageFailureClass;
};

// Job lifecycle. A job is created `pending`. Transcode jobs then sit `queued`
// while they wait in the Encore auto-scaler's local Redis queue (ADR-006), and
// advance to `running` once the scaler dispatches them to an Encore instance.
// Ingest jobs advance straight to `running` once the worker starts streaming
// bytes. Both kinds end in `done`, `failed`, or `cancelled` (operator-initiated
// via the cancel handler, distinct from `failed`); all three are terminal.
export const JOB_STATUSES = ['pending', 'queued', 'running', 'done', 'failed', 'cancelled'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

// The IN-FLIGHT (active) job statuses: a job that is still reading from or
// writing to its referenced asset. Everything else (`done`, `failed`,
// `cancelled`) is terminal/settled — the job merely records the asset (issue
// #569, ADR-020 decision 2). Derived from JOB_STATUSES minus the terminal set
// so it can never drift from the lifecycle: `pending`, `queued`, `running`.
const TERMINAL_JOB_STATUSES: readonly JobStatus[] = ['done', 'failed', 'cancelled'];
export const ACTIVE_JOB_STATUSES: readonly JobStatus[] = JOB_STATUSES.filter(
  (s) => !TERMINAL_JOB_STATUSES.includes(s)
);

export function isActiveJobStatus(status: JobStatus): boolean {
  return ACTIVE_JOB_STATUSES.includes(status);
}

// The kind of work a job performs. URL-pull ingest (issue #5), ABR transcoding
// (issue #8) and CMAF packaging (issue #976) share one repository + one
// observability endpoint (GET /api/v1/jobs/:id), distinguished by `jobType`.
//
// `package` (issue #976) is the step that produces the artifact the caller
// actually consumes (the HLS/DASH manifests) and was, until now, the ONLY
// pipeline step with no observable object: packaging wrote `packagingError` on
// the asset and left `steps[].jobId` empty, so `GET /api/v1/jobs` returned
// nothing for work that really ran. Adding the value here is additive — no
// existing job changes type, and the value flows into the API response contract
// through `z.enum(JOB_TYPES)` (src/routes/jobs.ts jobSchema.type).
//
// `strip` (issue #1391) is the timeline strip job: one decode pass of the source
// that extracts the union of every density tier's frames and tiles them into
// sprite sheets (src/pipeline/strip-job.ts). It is added for the same reason
// `package` was — the work really runs and needs an observable record — and it
// is the job whose `sourceDecodePasses` below is the point of #1385 acceptance
// criterion 1. Additive: no existing job changes type, and the value only
// reaches the wire for deployments that enable `STRIP_JOBS_ENABLED`.
export const JOB_TYPES = ['ingest-url', 'transcode', 'package', 'strip'] as const;
export type JobType = (typeof JOB_TYPES)[number];

// A Job is the unit of observability for any async pipeline. The shape is a
// superset: ingest jobs use `sourceUrl` + byte progress; transcode jobs use
// `encoreJobId` + `renditionAssetIds`. Fields not relevant to a given jobType
// are left undefined. The legacy alias `IngestJob` is retained so existing
// issue #5 code compiles unchanged.
export type Job = {
  id: string;
  type: JobType;
  status: JobStatus;
  // The asset this job operates on. For ingest this is the asset being
  // populated; for transcode it is the SOURCE asset whose renditions are built.
  assetId: string;
  // The source being pulled (HTTP/S or S3 URL). Ingest jobs only.
  sourceUrl: string;
  // 0..100 percentage of bytes transferred. Stays at 0 until the worker knows
  // the total size; if the source reports no Content-Length the worker leaves
  // progress at 0 and only fills bytesTransferred.
  progress: number;
  bytesTransferred: number;
  // Total expected size in bytes when known (from Content-Length / S3 stat).
  totalBytes?: number;
  // Number of attempts made so far (retry tracking). Ingest jobs count URL-pull
  // attempts; package jobs (issue #976) count enqueues onto the packager queue,
  // so a re-enqueue of the same asset's packaging is distinguishable from a slow
  // first run. Transcode jobs leave this at 0 and use `encodeAttempts` instead.
  attempts: number;
  // Terminal error message when status === 'failed'.
  error?: string;
  // --- Transcode-job fields (issue #8) ---
  // Our correlation externalId passed to Encore on submission. Used by the
  // callback listener to correlate completions back to this Job.
  encoreJobId?: string;
  // Encore's internal UUID, returned on submission. Used to poll job status.
  encoreInternalJobId?: string;
  // Name of the encode profile used (preset name or custom profile name).
  profile?: string;
  // Child asset ids created for each produced rendition on completion.
  renditionAssetIds?: string[];
  // --- Package-job fields (issue #976) ---
  // The packaging correlation id carried through the packager queue message and
  // echoed back on the packager's success callback (`packagingId(assetId)`,
  // src/pipeline/packaging.ts). It is to a package job exactly what
  // `encoreJobId` above is to a transcode job: the external handle the
  // completion signal is correlated by.
  packagingId?: string;
  // The deterministic packaged-output prefix this job's CMAF/HLS/DASH objects
  // are written under (`outputPrefix(assetId)`, src/pipeline/packaging.ts), so
  // an operator can go from the job record to the produced objects without
  // re-deriving the path. The ACTUAL, job-nested location reported by the
  // packager is persisted separately on the asset (`packagedOutput`).
  outputPrefix?: string;
  // --- Strip-job fields (issue #1391) ---
  // How many times this job decoded the asset's SOURCE object. 1 for a strip job
  // that reached its decode pass, whatever the ladder's tier and sheet count:
  // the union of every tier's frames comes out of ONE pass (the tiers nest, so
  // tier 0's frame list is the union — src/pipeline/strip-ladder.ts
  // stripSourceFrames), and the per-sheet tiling jobs read the intermediate
  // frame pack that pass wrote, not the source. This is the field #1385
  // acceptance criterion 1 is read from ("the job record shows one decode, not
  // one per batch"), so it deliberately counts SOURCE decodes only and is
  // written once, as soon as the pass returns — a later tiling failure does not
  // change the fact that the source was decoded exactly once. It is a
  // MEASUREMENT, so it is only ever 1 when a decode pass was actually dispatched
  // to the extraction service: a strip job that failed before that (no tiles to
  // extract, a credential or create-job failure) records `0`, never 1. Undefined
  // on every other job type.
  sourceDecodePasses?: number;
  // --- Durable encode-attempt capture (ADR-012, #380) ---
  // Count of Encore dispatches for this transcode job; 1 on the first dispatch,
  // incremented on each transport-class re-dispatch. Distinct from `attempts`
  // above, which counts ingest/URL-pull attempts and is UNCHANGED. Undefined
  // until the first dispatch is recorded. Survives independently of the TTL'd
  // Valkey `encore:job-attempts:{id}` counter.
  encodeAttempts?: number;
  // Append-only log of each Encore dispatch, in dispatch order. Written
  // durably alongside the Valkey counter at dispatch time; clearing the Valkey
  // retry state does NOT clear this log.
  encodeAttemptLog?: EncodeAttempt[];
  // --- Recoverable interruption surfacing (#515) ---
  // True when this job was interrupted by an infrastructure/topology event
  // (not a media failure) and is being auto-retried. Additive and optional:
  // absent (not false) on jobs that were never interrupted. The job's `status`
  // stays `running` while interrupted — this flag, together with
  // `interruptionReason`, is how a caller distinguishes a recoverable
  // interruption from a genuine `failed` outcome (#515). Set at the scaler's
  // drain boundary via the onJobInterrupted hook; the value is not cleared on
  // the subsequent successful re-dispatch, so a completed job that WAS once
  // interrupted still reflects that it recovered.
  interrupted?: boolean;
  // The distinguishable, clearly-recoverable reason the job was interrupted
  // (#515). Present only when `interrupted` is true. Today the only value is
  // 'interrupted_by_scaledown' (worker pool scaled a worker away mid-job).
  interruptionReason?: JobInterruptionReason;
  // --- Reversible drop-detection settle (#709) ---
  // True when this job was settled `failed` by the scaler's drop-detection path
  // (onJobsDropped -> settleFailedTranscode with reason 'gone-from-active-set'),
  // NOT by a genuine Encore-reported error. A gone-from-active-set drop is an
  // inference from the job vanishing from Encore's live QUEUED/IN_PROGRESS set
  // with no completion callback (ADR-016) — it is not proof the encode failed, so
  // the resulting `failed` state is CONDITIONAL/reversible: if a genuine
  // SUCCESSFUL callback later arrives (out of order, e.g. the completion message
  // was delayed past the reconcile drop window), completeTranscode uses this flag
  // to allow the job to transition failed -> done and resume the pipeline. Absent
  // (not false) on genuine Encore-error failures, whose terminal state is
  // unconditional and must never be overridden. Cleared once a job settles to a
  // real terminal outcome (done, or a re-affirmed failure).
  droppedByScaler?: boolean;
  // --- Durable stack identity (#1097) ---
  // The provisioned stack this job was created against, captured from the
  // request's ambient stack context at create time
  // (`currentDocumentStackName()`, src/services/request-stack-context.ts). It is
  // the DURABLE copy of an identity that otherwise lives only in
  // AsyncLocalStorage, so work that outlives the request — the URL-pull worker,
  // metadata extraction, a queue message drained after a process restart — can
  // re-enter the same stack (`runWithPersistedStack`) and resolve the same
  // repositories and object storage the request wrote to.
  //
  // Optional and immutable: absent on every job created before #1097 and on
  // jobs created outside a request (boot wiring, sweeps, watch-folder), where
  // there is no ambient stack to record. An absent value keeps TODAY's
  // behaviour — the first-listed stack (`workspace-stack.ts resolve()`,
  // no-stackName branch) — and the fallback is logged at debug level by the
  // worker that takes it. Not present on UpdateJobInput: a job's stack never
  // changes, so there is nothing to patch.
  stackName?: string;
  // --- Durable trace of a CORRECTED drop (#1023) ---
  // True when this job was reported dropped by drop detection (#709) and a later
  // genuine SUCCESSFUL completion corrected it to `done`. In other words: the
  // drop was spurious. Set by completeTranscode's success write at the same
  // moment `error` is cleared and `droppedByScaler` is reset, so the fact that a
  // drop happened survives on the RECORD rather than only in an audit entry —
  // the audit emitter is optional (`deps.audit`) and the callback poller does not
  // pass one, so an audit-only trace would exist on some correction paths and not
  // others. Modelled exactly like `interrupted`/`interruptionReason` above: an
  // additive, OPTIONAL annotation that does NOT drive status (the job really is
  // `done`), is absent (not false) on jobs that were never dropped, and is NOT
  // cleared afterwards — a completed job that WAS once dropped still reflects
  // that it recovered. This is what keeps a too-short reconcile grace period
  // detectable after #1023 stopped a recovered job from carrying failure text.
  droppedThenRecovered?: boolean;
  // The drop-detection failure text that was cleared off `error` by the
  // correction (#1023), present only when `droppedThenRecovered` is true. The
  // reason half of the pair: `droppedThenRecovered` says a drop was corrected,
  // this says what the drop claimed (e.g. the generic gone-from-active-set
  // wording, or a cause Encore reported), which is the part that tells an
  // operator WHY the job was inferred dropped.
  correctedDropError?: string;
  // --- Late completion on a CANCELLED job (#1226) ---
  // True when an Encore completion arrived for this job AFTER it was cancelled
  // and was therefore DISCARDED: `cancelled` is the one status with no outgoing
  // transition (ALLOWED_JOB_TRANSITIONS below), so the cancel stands and the
  // run's output is reclaimed instead of registered
  // (src/pipeline/cancelled-transcode-completion.ts states the full rule).
  // Modelled exactly like `droppedThenRecovered` above: an additive, OPTIONAL
  // annotation that does NOT drive status (the job really is `cancelled`), is
  // absent (not false) on every other job, and is never cleared. It is what
  // explains a cancelled job with 0 renditions on the RECORD — the symptom
  // #1226 was reported from was a log line reading `applied false
  // renditionCount 0` with nothing durable to go on.
  lateCompletionDiscarded?: boolean;
  // How many renditions that discarded completion reported, present only when
  // `lateCompletionDiscarded` is true. 0 when the completion carried no output
  // document (the poller's Encore-unreachable fallback) — which does NOT mean
  // nothing was written, hence the prefix below.
  discardedRenditionCount?: number;
  // The job's deterministic transcode output prefix
  // (`transcodeOutputPrefix(assetId, jobId)`, src/pipeline/transcode.ts) whose
  // objects the reclaim removed, present only when `lateCompletionDiscarded` is
  // true. Recorded even when the removal itself failed, so an operator (or a
  // later sweep) knows exactly which prefix to reclaim.
  discardedOutputPrefix?: string;
  // Both fields are INTERNAL to the record for now, exactly like
  // `droppedByScaler` above: the response contract (jobSchema, src/routes/
  // jobs.ts) deliberately does not carry the #709 drop-detection vocabulary, and
  // what goes on the wire is the API design owner's call. Putting them on the
  // wire is a separate, additive step; nothing here depends on it.
  createdAt: string;
  updatedAt: string;
};

// Backwards-compatible alias (issue #5 code imports IngestJob).
export type IngestJob = Job;

export type CreateJobInput = {
  type: JobType;
  assetId: string;
  // Required for ingest jobs; omitted (defaults to '') for transcode jobs.
  sourceUrl?: string;
  // Transcode jobs only.
  encoreJobId?: string;
  encoreInternalJobId?: string;
  profile?: string;
  // Package jobs only (issue #976). Mirrors how a transcode job carries its
  // external correlation id at creation time.
  packagingId?: string;
  outputPrefix?: string;
  // Explicit stack identity override (#1097). Normally omitted: the repository
  // stamps `currentDocumentStackName()` so every caller records the stack it is
  // actually serving without having to pass anything. Supplied only by a caller
  // that already KNOWS the stack and is not running inside its context (tests,
  // and any future re-driver that recreates a job on a named stack).
  stackName?: string;
};

// Fields the worker may patch as it makes progress. id/workspace/createdAt are
// immutable; status is constrained by the lifecycle in applyJobStatus.
export type UpdateJobInput = {
  status?: JobStatus;
  progress?: number;
  bytesTransferred?: number;
  totalBytes?: number;
  attempts?: number;
  error?: string;
  encoreJobId?: string;
  encoreInternalJobId?: string;
  profile?: string;
  renditionAssetIds?: string[];
  // Package-job fields (issue #976), patchable for the same reason the
  // transcode correlation fields above are: they are written just after the
  // record exists, from the enqueue path.
  packagingId?: string;
  outputPrefix?: string;
  // Strip-job source-decode count (issue #1391). Patched right after the single
  // decode pass returns — i.e. before the tiling jobs run — so the
  // one-decode fact is durable even if the run fails later.
  sourceDecodePasses?: number;
  // Durable encode-attempt fields (ADR-012, #380). Normally written via the
  // dedicated appendEncodeAttempt() path, but exposed here so a full record can
  // be patched (and so applyJobPatch carries them through unchanged).
  encodeAttempts?: number;
  encodeAttemptLog?: EncodeAttempt[];
  // Recoverable interruption surfacing (#515). Patched at the scaler's drain
  // boundary (via main.ts's onJobInterrupted hook) to annotate a job that was
  // interrupted by scale-down and re-enqueued. These are additive annotations
  // ONLY; they do NOT drive a status transition (the job stays `running`).
  interrupted?: boolean;
  interruptionReason?: JobInterruptionReason;
  // Reversible drop-detection settle (#709). Set true when the scaler's
  // drop-detection path settles the job `failed` via a conditional
  // (gone-from-active-set) reason; cleared (false) when a later genuine
  // SUCCESSFUL callback corrects that conditional failure. Additive/optional so
  // existing callers are unaffected; carried through applyJobPatch unchanged.
  droppedByScaler?: boolean;
  // Durable trace of a corrected drop (#1023). Written by completeTranscode's
  // success write, in the SAME patch that clears `error` and `droppedByScaler`,
  // so every correction path (the internal callback route, the callback poller)
  // and both repository backends record it without needing an audit emitter.
  droppedThenRecovered?: boolean;
  correctedDropError?: string;
  // Late completion on a CANCELLED job (#1226). Written by the reclaim
  // (src/pipeline/cancelled-transcode-completion.ts) in ONE patch that carries
  // no `status`, so the job stays `cancelled` and no transition is attempted.
  // Additive/optional, carried through applyJobPatch unchanged.
  lateCompletionDiscarded?: boolean;
  discardedRenditionCount?: number;
  discardedOutputPrefix?: string;
  // Explicit REMOVAL of `error` (#1023). Every other field here is patched by
  // presence (`!== undefined`), which by construction cannot express "unset this
  // field": passing `error: undefined` is indistinguishable from not patching
  // `error` at all, so a failure string written earlier in a job's life could
  // never be taken back off the record. That is exactly the residue #709 left —
  // a job corrected from a conditional drop-detection `failed` to `done` kept
  // the drop's failure text forever (see completeTranscode's success write in
  // src/pipeline/transcode.ts). This flag is the explicit clear: when true,
  // applyJobPatch DELETES `error` from the resulting record, so the job reads
  // exactly as one that never failed. Takes precedence over `error` in the same
  // patch (a caller asking to clear and set at once is a bug; clearing wins so
  // the record can never end up terminal-successful WITH a failure string).
  clearError?: boolean;
};

// A conditional-drop `failed` state (#709) is reversible ONLY by a SUCCESSFUL
// completion — a genuine Encore-error `failed` remains terminal. The transition
// table permits `failed -> done` / `failed -> running` at the repository level so
// completeTranscode can re-drive a drop-settled job to `done` (and re-open it if
// needed); the SEMANTIC guard that a genuine (non-dropped) failure is never
// overridden lives in completeTranscode, which only performs this correction when
// the job carries `droppedByScaler === true`. `failed -> failed` (re-affirming a
// failure) is a same-status no-op handled by isValidJobTransition.
const ALLOWED_JOB_TRANSITIONS: Record<JobStatus, readonly JobStatus[]> = {
  pending: ['queued', 'running', 'failed', 'cancelled'],
  queued: ['running', 'failed', 'cancelled'],
  running: ['done', 'failed', 'running', 'cancelled'],
  done: [],
  failed: ['done', 'running'],
  cancelled: []
};

export class InvalidJobTransitionError extends Error {
  readonly statusCode = 422;
  constructor(from: JobStatus, to: JobStatus) {
    super(`invalid job status transition: ${from} -> ${to}`);
    this.name = 'InvalidJobTransitionError';
  }
}

export function isValidJobTransition(from: JobStatus, to: JobStatus): boolean {
  if (from === to) {
    return true;
  }
  return ALLOWED_JOB_TRANSITIONS[from].includes(to);
}

// ---------------------------------------------------------------------------
// Repository interface
// ---------------------------------------------------------------------------

export interface JobRepository {
  create(input: CreateJobInput): Promise<Job>;
  get(id: string): Promise<Job | undefined>;
  list(opts?: { limit?: number; offset?: number }): Promise<{ items: Job[]; total: number }>;
  // Find every IN-FLIGHT job that references the given asset as its source
  // `assetId` (issue #569). "In-flight" is the non-terminal set
  // (ACTIVE_JOB_STATUSES: pending/queued/running); settled jobs are excluded
  // because they only record the asset and are safe to delete around
  // (ADR-020 decision 2). Used by the asset DELETE handler to block deletion of
  // an asset an active transcode/ingest job is still processing. Workspace-
  // scoped like every other repo method, so it never leaks cross-tenant jobs.
  findActiveByAssetId(assetId: string): Promise<Job[]>;
  update(id: string, patch: UpdateJobInput): Promise<Job | undefined>;
  // Locate a transcode job by Encore's job id. Used by the internal Encore
  // callback endpoint (issue #8): the callback listener is unauthenticated, so
  // the job is looked up by the opaque encoreJobId we issued when submitting.
  // Returns the job, or undefined if unknown.
  findByEncoreJobId(encoreJobId: string): Promise<{ job: Job } | undefined>;
  // Durably append one Encore dispatch to the job's encode-attempt log and
  // bump encodeAttempts (ADR-012, #380). Separate from update() so the append
  // is atomic and free of status-transition validation: the scaler calls this
  // at dispatch time alongside the Valkey retry counter, and the durable log
  // survives after the Valkey key is cleared. Returns the updated job, or
  // undefined if the job id is unknown.
  appendEncodeAttempt(
    id: string,
    attempt: { index?: number; startedAt?: string; endedAt?: string; classification?: MessageFailureClass }
  ): Promise<Job | undefined>;
  // Durably close out the latest (open) encode-attempt on completion (ADR-012,
  // #381): stamp its `endedAt` and, for failures, the retry `classification`
  // from retry-policy.ts. Called by the callback poller at the decide/complete
  // path. Finalises the last log entry in place (does NOT append), so a job that
  // never retried keeps exactly one attempt with one timing pair. Returns the
  // updated job, or undefined if the job id is unknown.
  finalizeEncodeAttempt(
    id: string,
    patch: { endedAt?: string; classification?: MessageFailureClass }
  ): Promise<Job | undefined>;
}

// The Encore job id we issue when submitting a transcode job. It embeds a
// context token and the job's local id so the UNAUTHENTICATED Encore callback
// (and the Encore auto-scaler's Valkey pool keying) can resolve the job. The
// context token is the fixed deployment context (OSC provides structural
// isolation); it is retained so the scaler's pool-key partitioning stays stable.
const ENCORE_ID_SEP = '__';

export function encodeEncoreJobId(contextId: string, jobLocalId: string): string {
  return `${contextId}${ENCORE_ID_SEP}${jobLocalId}`;
}

export function decodeEncoreJobId(
  encoreJobId: string
): { workspaceId: string; jobLocalId: string } | undefined {
  const idx = encoreJobId.indexOf(ENCORE_ID_SEP);
  if (idx <= 0) {
    return undefined;
  }
  const workspaceId = encoreJobId.slice(0, idx);
  const jobLocalId = encoreJobId.slice(idx + ENCORE_ID_SEP.length);
  if (!workspaceId || !jobLocalId) {
    return undefined;
  }
  return { workspaceId, jobLocalId };
}

function clampProgress(p: number): number {
  if (Number.isNaN(p)) return 0;
  return Math.min(100, Math.max(0, Math.round(p)));
}

// Apply a patch to a job, validating any status transition. Pure helper shared
// by both backends.
export function applyJobPatch(existing: IngestJob, patch: UpdateJobInput, now: string): IngestJob {
  const next: IngestJob = { ...existing, updatedAt: now };
  if (patch.status !== undefined) {
    if (!isValidJobTransition(existing.status, patch.status)) {
      throw new InvalidJobTransitionError(existing.status, patch.status);
    }
    next.status = patch.status;
  }
  if (patch.progress !== undefined) next.progress = clampProgress(patch.progress);
  if (patch.bytesTransferred !== undefined) next.bytesTransferred = patch.bytesTransferred;
  if (patch.totalBytes !== undefined) next.totalBytes = patch.totalBytes;
  if (patch.attempts !== undefined) next.attempts = patch.attempts;
  if (patch.error !== undefined) next.error = patch.error;
  if (patch.encoreJobId !== undefined) next.encoreJobId = patch.encoreJobId;
  if (patch.encoreInternalJobId !== undefined) next.encoreInternalJobId = patch.encoreInternalJobId;
  if (patch.profile !== undefined) next.profile = patch.profile;
  if (patch.renditionAssetIds !== undefined) next.renditionAssetIds = patch.renditionAssetIds;
  if (patch.packagingId !== undefined) next.packagingId = patch.packagingId;
  if (patch.outputPrefix !== undefined) next.outputPrefix = patch.outputPrefix;
  // #1391: strip-job source-decode count.
  if (patch.sourceDecodePasses !== undefined) next.sourceDecodePasses = patch.sourceDecodePasses;
  if (patch.encodeAttempts !== undefined) next.encodeAttempts = patch.encodeAttempts;
  if (patch.encodeAttemptLog !== undefined) next.encodeAttemptLog = patch.encodeAttemptLog;
  if (patch.interrupted !== undefined) next.interrupted = patch.interrupted;
  if (patch.interruptionReason !== undefined) next.interruptionReason = patch.interruptionReason;
  if (patch.droppedByScaler !== undefined) next.droppedByScaler = patch.droppedByScaler;
  if (patch.droppedThenRecovered !== undefined) next.droppedThenRecovered = patch.droppedThenRecovered;
  if (patch.correctedDropError !== undefined) next.correctedDropError = patch.correctedDropError;
  // #1226: durable trace of a discarded late completion on a cancelled job.
  if (patch.lateCompletionDiscarded !== undefined)
    next.lateCompletionDiscarded = patch.lateCompletionDiscarded;
  if (patch.discardedRenditionCount !== undefined)
    next.discardedRenditionCount = patch.discardedRenditionCount;
  if (patch.discardedOutputPrefix !== undefined)
    next.discardedOutputPrefix = patch.discardedOutputPrefix;
  // #1023: explicit clear, applied LAST so it beats a same-patch `error` write.
  // `delete` (not `= undefined`) so the field is genuinely absent: the CouchDB
  // backend serialises the whole record (couch-job-repo.ts toDoc), where an
  // absent key is dropped by JSON serialisation, and the in-memory backend hands
  // the object straight back — both then read as a job with no `error` at all,
  // which is what "filtering jobs by has-an-error" needs.
  if (patch.clearError === true) delete next.error;
  return next;
}

// Durably append one Encore dispatch to a job's encode-attempt log and bump
// encodeAttempts (ADR-012, #380). Pure helper shared by both backends so the
// append semantics (index = new length, count = log length) never drift.
//
// This is what makes attempt history outlive the Valkey retry TTL: the scaler
// writes the Valkey counter (which is cleared on re-dispatch/settle) AND calls
// this to append to the durable record, which is never cleared by retry logic.
// The append is idempotent-ish only by position: callers record one attempt per
// actual dispatch. `startedAt` defaults to now when omitted.
export function appendEncodeAttemptToJob(
  existing: Job,
  attempt: { index?: number; startedAt?: string; endedAt?: string; classification?: MessageFailureClass },
  now: string
): Job {
  const log = existing.encodeAttemptLog ? [...existing.encodeAttemptLog] : [];
  const entry: EncodeAttempt = {
    index: attempt.index ?? log.length + 1,
    startedAt: attempt.startedAt ?? now,
    ...(attempt.endedAt !== undefined ? { endedAt: attempt.endedAt } : {}),
    ...(attempt.classification !== undefined ? { classification: attempt.classification } : {})
  };
  log.push(entry);
  return { ...existing, encodeAttemptLog: log, encodeAttempts: log.length, updatedAt: now };
}

// Durably finalise the LATEST (open) encode-attempt on a job's log by stamping
// its `endedAt` and (for failures) `classification` (ADR-012, #381). Pure helper
// shared by both backends so completion semantics never drift.
//
// #380 appends one attempt entry per Encore dispatch at dispatch time, carrying
// only `index`/`startedAt`. #381 closes that entry out on completion: the poller
// calls this at the decide/complete path so every attempt ends up with a
// distinct start/end timing pair (the successful attempt's elapsed time is then
// derivable) and, for failures, the retry classification from retry-policy.ts.
//
// The last log entry is the currently-running attempt (attempts are appended in
// dispatch order and only the most recent is open). We finalise that entry in
// place rather than appending, so `encodeAttempts`/log length are UNCHANGED — a
// job that never retried keeps exactly one attempt with one timing pair.
//
// Defensive fallback: if the log is empty (e.g. a job dispatched before #380, so
// no attempt was ever appended), we synthesise one finalised attempt so the
// field still has a single non-zero reading rather than staying absent.
export function finalizeLatestEncodeAttemptOnJob(
  existing: Job,
  patch: { endedAt?: string; classification?: MessageFailureClass },
  now: string
): Job {
  const endedAt = patch.endedAt ?? now;
  const log = existing.encodeAttemptLog ? existing.encodeAttemptLog.map((a) => ({ ...a })) : [];
  if (log.length === 0) {
    // No dispatch was ever recorded: synthesise a single finalised attempt so
    // the never-retried job still reads exactly one attempt (never 0). Its
    // startedAt falls back to endedAt since no dispatch timestamp exists.
    const entry: EncodeAttempt = {
      index: 1,
      startedAt: endedAt,
      endedAt,
      ...(patch.classification !== undefined ? { classification: patch.classification } : {})
    };
    return { ...existing, encodeAttemptLog: [entry], encodeAttempts: 1, updatedAt: now };
  }
  const lastIdx = log.length - 1;
  log[lastIdx] = {
    ...log[lastIdx],
    endedAt,
    ...(patch.classification !== undefined ? { classification: patch.classification } : {})
  };
  return { ...existing, encodeAttemptLog: log, encodeAttempts: log.length, updatedAt: now };
}

// ---------------------------------------------------------------------------
// In-memory implementation
// ---------------------------------------------------------------------------

export class InMemoryJobRepository implements JobRepository {
  private readonly store = new Map<string, IngestJob>();
  private counter = 0;

  async create(input: CreateJobInput): Promise<IngestJob> {
    const now = new Date().toISOString();
    const localId = `job-${++this.counter}`;
    const job: Job = {
      id: localId,
      type: input.type,
      status: 'pending',
      assetId: input.assetId,
      sourceUrl: input.sourceUrl ?? '',
      progress: 0,
      bytesTransferred: 0,
      attempts: 0,
      encoreJobId: input.encoreJobId,
      profile: input.profile,
      packagingId: input.packagingId,
      outputPrefix: input.outputPrefix,
      // Durable stack identity (#1097): the stack this job is being created
      // against. Undefined outside a request, which preserves the previous
      // default-stack behaviour on boot/sweep paths.
      stackName: input.stackName ?? currentDocumentStackName(),
      createdAt: now,
      updatedAt: now
    };
    this.store.set(localId, job);
    return { ...job };
  }

  async get(id: string): Promise<IngestJob | undefined> {
    const job = this.store.get(id);
    if (!job) {
      return undefined;
    }
    return { ...job };
  }

  async list(opts?: { limit?: number; offset?: number }): Promise<{ items: Job[]; total: number }> {
    const all = Array.from(this.store.values())
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const offset = opts?.offset ?? 0;
    const limit = opts?.limit ?? 50;
    return { items: all.slice(offset, offset + limit).map((j) => ({ ...j })), total: all.length };
  }

  async findActiveByAssetId(assetId: string): Promise<Job[]> {
    return Array.from(this.store.values())
      .filter((j) => j.assetId === assetId && isActiveJobStatus(j.status))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((j) => ({ ...j }));
  }

  async update(
    id: string,
    patch: UpdateJobInput
  ): Promise<IngestJob | undefined> {
    const existing = this.store.get(id);
    if (!existing) {
      return undefined;
    }
    const next = applyJobPatch(existing, patch, new Date().toISOString());
    this.store.set(id, next);
    return { ...next };
  }

  async findByEncoreJobId(
    encoreJobId: string
  ): Promise<{ job: Job } | undefined> {
    for (const job of this.store.values()) {
      if (job.encoreJobId === encoreJobId) {
        return { job: { ...job } };
      }
    }
    return undefined;
  }

  async appendEncodeAttempt(
    id: string,
    attempt: { index?: number; startedAt?: string; endedAt?: string; classification?: MessageFailureClass }
  ): Promise<Job | undefined> {
    const existing = this.store.get(id);
    if (!existing) {
      return undefined;
    }
    const next = appendEncodeAttemptToJob(existing, attempt, new Date().toISOString());
    this.store.set(id, next);
    return { ...next };
  }

  async finalizeEncodeAttempt(
    id: string,
    patch: { endedAt?: string; classification?: MessageFailureClass }
  ): Promise<Job | undefined> {
    const existing = this.store.get(id);
    if (!existing) {
      return undefined;
    }
    const next = finalizeLatestEncodeAttemptOnJob(existing, patch, new Date().toISOString());
    this.store.set(id, next);
    return { ...next };
  }
}
