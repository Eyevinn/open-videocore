// Internal callback router (issue #9 packaging).
//
// Hosts unauthenticated callbacks that OSC services post back to open-videocore
// to signal asynchronous completion. These endpoints are NOT behind the
// `authenticate` preHandler because the caller is an OSC service, not a
// workspace-scoped client. What a caller must demonstrate to reach anything
// DIFFERS per endpoint — the success callback is bound to an unguessable id it
// has to know, the failure callback requires no identifier at all — so read the
// SECURITY NOTE below before assuming any of them is id-gated.
//
// SECURITY NOTE — the two packager callbacks have DIFFERENT blast radii, and the
// failure one is wide:
//
//   * SUCCESS (`/packagerCallback/success`) is identifier-bound. A forged call
//     can at most set manifestUrls on an asset whose id the caller already
//     knows; it can never change the asset's lifecycle status or read data
//     back, and an unknown id resolves to 404.
//
//   * FAILURE (`/packagerCallback/failure`) requires NO identifier at all. The
//     packager sends only `{ message }` — it has no id of ours to send — so the
//     handler correlates by EXECUTION STATE instead: it fails every execution
//     currently stalled on a running `package` step, settles each one's package
//     Job (failPackageJob) and dispatches a `package.failed` webhook for each.
//     Since issue #1058 that sweep runs on EVERY PROVISIONED STACK, not just the
//     first-listed one, because the payload carries no stack identity either.
//     So one unauthenticated, bodyless-but-for-a-message POST can fail every
//     in-flight packaging job in the deployment. This is a widened version of a
//     fan-out that already existed within one stack (issue #209 attribution), and
//     it is bounded by the isolation model in
//     docs/architecture/ADR-020-quota-deployment-model-and-metering-source.md
//     ("One deployed open-videocore instance is one tenant", Decision 1):
//     stacks 2..N belong to the SAME tenant, so nothing crosses a tenant
//     boundary — but it is strictly more than the success path can do. Note the
//     ADR numbers are ambiguous here (two files share each of 018 and 020), so
//     this cites the filename deliberately; ADR-018's "stack" wording is a
//     different document and is NOT the authority for this claim.
//
// Hardening both with a shared callback secret is tracked in the issue #9
// friction log; getting a correlation id onto the failure callback is tracked in
// the encore-packager contract friction log.
//
// Issue #8 adds POST /api/v1/internal/encore-callback (transcode completion) to
// this same router. The Encore callback resolves its workspace + job from the
// opaque encoreJobId we issued at submit time, which embeds both (see
// job-repo.encodeEncoreJobId). An unknown id resolves to 404 and is a no-op, so
// the endpoint cannot enumerate or mutate arbitrary workspaces. The handler is
// idempotent: a job already terminal is left untouched, so duplicate callbacks
// never create duplicate renditions.

import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { PackagingService } from '../pipeline/packaging.js';
import { outputPrefix } from '../pipeline/packaging.js';
import {
  parseDestination,
  relocatePackagedOutput,
  type RelocationClient
} from '../pipeline/output-relocation.js';
import type { JobRepository } from '../data/job-repo.js';
import { decodeEncoreJobId } from '../data/job-repo.js';
import type { AssetRepository } from '../data/asset-repo.js';
import { isStepComplete } from '../data/pipeline-repo.js';
import type { PipelineRepository, StepExecution } from '../data/pipeline-repo.js';
import { completeTranscode, type CallbackRendition } from '../pipeline/transcode.js';
// #1226: object-storage surface for reclaiming a cancelled job's late output.
import type { CancelledJobOutputStorage } from '../pipeline/cancelled-transcode-completion.js';
import type { SupersededOutputStorage } from '../pipeline/superseded-output.js';
// #1060: structured source-read failure detail for a failed `transcode` step.
import { buildSourceReadErrorDetail } from '../pipeline/encore-source-read-failure.js';
import type { PipelineLogSink } from '../services/pipeline-log.js';
// #829: the terminal-transcode webhook events are owned by the shared module so
// this route and the completion poller (src/pipeline/encore-callback-poller.ts)
// — the two paths that can apply a transcode completion — emit identical
// payloads from one place.
import { dispatchTranscodeCompletionEvents } from '../pipeline/transcode-completion-events.js';
// Package-step Job records (issue #976). The packager's failure callback is the
// live failure path — it carries no jobId, so it settles the job the same way it
// settles the execution: by correlating on a running `package` step.
import { failPackageJob } from '../pipeline/package-job.js';
// Machine-readable classification of a packager-reported failure (issue #1338).
// The callback's `message` is the only signal this path has, so the classifier
// matches against it; what lands on the step is a code plus a fixed user-safe
// sentence, never the message itself.
// #1340: the same callback may also carry a structured `reason` naming the
// failure class. `normalisePackageFailureReason` is the known-set check.
import {
  buildPackageFailureErrorDetail,
  normalisePackageFailureReason
} from '../pipeline/package-failure-detail.js';
import type { AuditEmitter } from '../data/audit-emit.js';
import type { WebhookDispatcher } from '../services/webhook-dispatcher.js';
import { keys, type EncoreInstanceRecord } from '../encore-scaler/types.js';
import { pinInstanceForPackaging, unpinInstanceForPackaging } from '../encore-scaler/packaging-pin.js';
import { resolvePackagingInstanceId } from '../encore-scaler/packaging-target.js';
import type { Redis } from 'ioredis';
import { runWithRequestStack } from '../services/request-stack-context.js';

// Packager callback schemas (verified from encore-packager callbackListener.ts 2026-07-07).
// The packager POSTs to {CallbackUrl}/packagerCallback/success or .../failure.
const packagerSuccessSchema = z.object({
  url: z.string().min(1),
  jobId: z.string().min(1), // echoed from our queue message; = assetId in our usage
  outputPath: z.string().optional()
});

// `reason` (issue #1340) is the packager naming the failure CLASS instead of
// leaving us to infer it from prose. OPTIONAL and loosely typed ON PURPOSE:
//   - optional, because the packager does not send it yet (verified against
//     Eyevinn/encore-packager@main, src/callbackListener.ts:88-108, whose
//     `onPackageFail` POSTs `{ message }` only). A body without it must keep
//     behaving exactly as before.
//   - `z.string()` rather than an enum of the known tokens, because the
//     callback is best-effort and fire-and-forget: the packager never reads our
//     response (same file — the failure path does not even check `response.ok`).
//     Rejecting an unrecognised token with a 400 would therefore not correct
//     anybody; it would DISCARD the failure signal, and the run would go back to
//     surfacing only at the 15-minute watchdog — the precise outcome #1340
//     exists to remove. So the known-set check lives one layer in
//     (`normalisePackageFailureReason`), where an unknown token degrades to the
//     text classification instead of to nothing.
const packagerFailureSchema = z.object({
  message: z.string(),
  reason: z.string().optional()
});

const ackSchema = z.object({ ok: z.boolean() });
const errorSchema = z.object({ error: z.string(), message: z.string().optional() });

// Encore completion callback payload (issue #8).
//
// SMOKE TEST CONFIRMED (2026-06-01): Encore POSTs its full EncoreJob document
// to progressCallbackUri. The relevant fields are:
//   externalId  — our encoreJobId (embeds workspaceId + jobId)
//   status      — "NEW"|"QUEUED"|"IN_PROGRESS"|"SUCCESSFUL"|"FAILED"|"CANCELLED"
//   message     — error message when status=FAILED
//   output      — array of MediaFile (VideoFile|AudioFile|ImageFile|SubtitleFile)
//                 VideoFile has: file (path), type ("VideoFile"),
//                 videoStreams[{width,height,codec,...}]
//
// We filter output to VideoFile entries only (type === "VideoFile") to extract
// rendition dimensions. The schema is lenient on unknown fields.
//
// `codec` (issue #1293): each videoStreams[i] is a media-analyzer VideoStream,
// where codec sits alongside profile/pixelFormat/bitDepth which we do not model.
// Contract verified against the version Encore actually pins —
// se.svt.oss:media-analyzer 2.0.11 (svt/encore encore-common/build.gradle.kts:8)
// — whose VideoStream declares `val codec: String?`
// (svt/media-analyzer@release-2.0.11,
// src/main/kotlin/se/svt/oss/mediaanalyzer/file/VideoStream.kt:8; nullable there,
// NOT the non-null `String` of the older release-2.0.7 that Encore does not use).
// VideoFile.videoStreams is a List<VideoStream> (VideoFile.kt:11-17).
// It was previously dropped here, so no stored Rendition ever had a codec even
// though Rendition.codec (src/data/asset-repo.ts:459) and
// CallbackRendition.codec (src/pipeline/transcode.ts:267) both exist and
// transcode.ts:446 copies it onto the stored rendition.
//
// Modelled NULLISH (`.nullable().optional()`), for two reasons:
//   1. Upstream is `String?` and Encore sets no Jackson default-property-inclusion,
//      so a stream with no detected codec serialises as `"codec": null`. A plain
//      `.optional()` rejects null ("expected string, received null") and the whole
//      completion callback would 400 — this schema must never reject a completion
//      over a field we only read for metadata.
//   2. An output may carry no videoStreams at all.
// normaliseRenditions below collapses null to undefined so a missing codec is
// absent rather than null on the stored rendition, which the read schema
// (renditionSchema, src/routes/assets.ts:1031, `codec: z.string().optional()`,
// serialiser wired at src/main.ts:256) requires.
const videoStreamSchema = z.object({
  width: z.number().optional(),
  height: z.number().optional(),
  codec: z.string().nullable().optional()
}).passthrough();

const callbackOutputSchema = z.object({
  file: z.string().optional(),       // path/key of the produced file
  type: z.string().optional(),       // "VideoFile" | "AudioFile" | "ImageFile" | ...
  videoStreams: z.array(videoStreamSchema).optional(),
  overallBitrate: z.number().optional()
}).passthrough();

const encoreCallbackSchema = z.object({
  externalId: z.string().min(1),
  status: z.string().min(1),
  message: z.string().optional(),
  output: z.array(callbackOutputSchema).optional()   // NOTE: "output" not "outputs"
}).passthrough();

const encoreAckSchema = z.object({
  applied: z.boolean(),
  renditionCount: z.number()
});

// The scaler-state Valkey for a job: the per-stack resolver when wired, else the
// injected connection.
async function redisForJob(
  opts: Pick<InternalRouterOptions, 'redis' | 'redisForJob'>,
  encoreJobId: string
): Promise<Redis | undefined> {
  if (!opts.redisForJob) return opts.redis;
  return opts.redisForJob(encoreJobId);
}

type InternalRouterOptions = {
  // The packaging service that resolves the callback to an asset and records
  // manifestUrls / packagingError. When absent (packaging not configured) the
  // packagerCallback endpoints respond 501.
  packaging?: PackagingService;
  // Transcode-callback dependencies (issue #8). When either is absent the
  // encore-callback endpoint responds 501.
  jobRepository?: JobRepository;
  repository?: AssetRepository;
  // Webhook event dispatcher (issue #13). When set, asset/job lifecycle events
  // surfaced by these callbacks are delivered to the workspace's registered
  // webhooks. Fire-and-forget: a delivery failure never affects the callback
  // response. Absent on deployments with webhooks disabled.
  webhookDispatcher?: WebhookDispatcher;
  // Redis client for looking up Encore instance URL at packaging trigger time.
  redis?: Redis;
  // Resolves the Valkey holding the scaler state of the stack a job was
  // dispatched on (every scaler key lives on the job's own stack's Valkey,
  // #615). Preferred over `redis`, which is the first stack's connection: the
  // job-instance, job-url and packaging-pin keys of a job on any other stack
  // are not there, so a pin taken for it was never released and the packaging
  // URL never resolved.
  redisForJob?: (encoreJobId: string) => Promise<Redis | undefined>;
  // PipelineExecution tracking (PipelineExecution feature). When set, transcode/
  // package completion callbacks advance the matching running execution.
  pipelineRepository?: PipelineRepository;
  // Post-package relocation (issue #208, ADR-011). Resolves the S3/MinIO client
  // and the packaged/staging bucket for the stack so a packaging success can
  // server-side-copy this execution's output to a per-execution
  // `destinationBucket` override. Returns undefined when storage is not
  // configured (no override relocation is then possible; behaviour is unchanged
  // for executions with no override anyway). Reuses the resolver-built
  // MinioClient (src/services/workspace-stack.ts) — no new client abstraction.
  resolveRelocation?: () => Promise<
    { client: RelocationClient; packagedBucket: string } | undefined
  >;
  // Best-effort audit emission (issue #564). Passed to completeTranscode so the
  // transcode job's terminal (done/failed) transition emits exactly one audit
  // entry, fire-and-forget. Absent => transcode completion runs un-audited.
  audit?: AuditEmitter;
  // The provisioned stack names, in parameter-store listing order (issue #1058).
  // The packager's callbacks carry no stack identity of ours, so they fall back
  // to searching the provisioned stacks for the execution/asset the callback
  // belongs to. Wired from WorkspaceStackResolver.listStackNames(). Absent (or
  // empty) => the single default resolution is used, unchanged.
  listStackNames?: () => Promise<string[]>;
  // Best-effort operational log emission (issue #995). Passed to
  // completeTranscode so the transcode job's terminal transition also appends one
  // record to the log store GET /api/v1/logs reads (src/main.ts,
  // `logStore`; read path src/routes/logs.ts:94). Absent => no log record.
  pipelineLog?: PipelineLogSink;
  // #1226: resolves object storage for the transcode OUTPUT bucket of the stack
  // a completion belongs to. Passed to completeTranscode, which calls it ONLY
  // when the completion arrives for a job the user already CANCELLED — the
  // output of the stopped run is then reclaimed so the job record (`cancelled`),
  // its renditionCount (0) and the files in the bucket agree. This route is one
  // of the paths that applies a transcode completion (the callback poller is the
  // other), so it is wired here too and the SAME rule applies whichever path
  // observed the completion. Absent => the discard is still recorded durably on
  // the job record and the objects are left for an operator.
  //
  // #1044 widened the signature with an optional bucket so the SAME binding also
  // serves the superseded-output delete path below (a successful RE-RUN removing
  // the renditions of the generation it replaced). Omitting the bucket keeps the
  // #1226 meaning — the stack's own output bucket; an explicit bucket covers a
  // rendition recorded as `s3://<other-bucket>/<key>`.
  resolveTranscodeOutputStorage?: (
    bucket?: string
  ) => Promise<(CancelledJobOutputStorage & SupersededOutputStorage) | undefined>;
};

// The provisioned stack names, never throwing (issue #1058). These callbacks are
// unauthenticated and best-effort: a parameter-store blip must degrade to "just
// the default stack", never fail the callback.
async function listStackNamesSafely(opts: InternalRouterOptions): Promise<string[]> {
  if (!opts.listStackNames) return [];
  try {
    return await opts.listStackNames();
  } catch {
    return [];
  }
}

// Are all steps of an execution settled? Used to close out an execution. A
// `skipped` optional step (issue #789) counts as settled alongside `done`, so a
// callback-driven `full` run still completes when the stack has no subtitles /
// scene-detection instance configured.
function allStepsDone(steps: StepExecution[]): boolean {
  return steps.every(isStepComplete);
}

// Build the Encore job API URL for packaging. Looks up the instance URL and
// the Encore-assigned UUID (stored at dispatch time) from the Redis pool.
// Returns undefined when the instance or UUID is not available.
async function resolveEncoreJobUrl(
  encoreJobId: string,
  redis: Redis | undefined
): Promise<string | undefined> {
  if (!redis) return undefined;
  // Fast path: full URL stored at dispatch time (survives pool teardown).
  const direct = await redis.get(keys.jobEncoreUrl(encoreJobId));
  if (direct) return direct;
  // Fallback: reconstruct from pool record + UUID (pre-jobEncoreUrl jobs).
  const decoded = decodeEncoreJobId(encoreJobId);
  if (!decoded) return undefined;
  const { workspaceId } = decoded;
  const instanceId = await redis.hget(keys.jobInstance(workspaceId), encoreJobId);
  if (!instanceId) return undefined;
  const [instanceJson, encoreUuid] = await Promise.all([
    redis.hget(keys.pool(workspaceId), instanceId),
    redis.get(keys.jobUuid(encoreJobId))
  ]);
  if (!instanceJson || !encoreUuid) return undefined;
  try {
    const record = JSON.parse(instanceJson) as EncoreInstanceRecord;
    return `${record.url.replace(/\/+$/, '')}/encoreJobs/${encoreUuid}`;
  } catch {
    return undefined;
  }
}

// Decrement the running Encore instance's activeJobs after a job completes.
// Mirrors in reverse the increment in scaler-loop.dispatch() so a completed job
// frees its slot rather than pinning the pool at capacity forever. Best-effort:
// the pool hash is the durable source of truth and any failure is swallowed.
async function decrementActiveJobs(
  encoreJobId: string,
  redis: Redis | undefined
): Promise<void> {
  if (!redis) return;
  try {
    const decoded = decodeEncoreJobId(encoreJobId);
    if (!decoded) return;
    const { workspaceId } = decoded;
    const instanceId = await redis.hget(keys.jobInstance(workspaceId), encoreJobId);
    if (!instanceId) return;
    const instanceJson = await redis.hget(keys.pool(workspaceId), instanceId);
    if (!instanceJson) return;
    const record = JSON.parse(instanceJson) as EncoreInstanceRecord;
    record.activeJobs = Math.max(0, record.activeJobs - 1);
    if (record.activeJobs === 0) {
      record.lastIdleAt = Date.now();
    }
    await redis.hset(keys.pool(workspaceId), instanceId, JSON.stringify(record));
  } catch {
    // Swallowed: freeing the slot is best-effort; reconciliation will correct
    // any drift on the next scaler tick.
  }
}

function normaliseRenditions(
  output: z.infer<typeof callbackOutputSchema>[] | undefined
): CallbackRendition[] {
  if (!output) return [];
  // Filter to video files only; other types (audio, image, subtitle) are not renditions.
  const videoFiles = output.filter((o) => !o.type || o.type === 'VideoFile');
  return videoFiles.map((o, i) => {
    const stream = o.videoStreams?.[0];
    return {
      label: `rendition-${i + 1}`,
      width: stream?.width ?? 0,
      height: stream?.height ?? 0,
      objectKey: o.file ?? `rendition-${i + 1}`,
      // First video stream's codec (issue #1293). Upstream is `String?`, so an
      // explicit null is collapsed to undefined: CallbackRendition.codec is
      // `codec?: string` (src/pipeline/transcode.ts:267) and the stored rendition
      // is read back through `codec: z.string().optional()`
      // (src/routes/assets.ts:1031), which rejects a literal null.
      codec: stream?.codec ?? undefined,
      bitrateBps: o.overallBitrate
    };
  });
}

export const internalRouter: FastifyPluginAsync<InternalRouterOptions> = async (fastify, opts) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // Which provisioned stack holds `assetId` (issue #1058).
  //
  // The packager's success callback identifies the work by OUR assetId and
  // nothing else, so unlike the Encore callback there is no stack identity to
  // decode. Probe the default resolution FIRST — on a single-stack install (and
  // for every asset on the first-listed stack) that is one lookup and the
  // behaviour is exactly as before — and only then try the other provisioned
  // stacks. Returns undefined when no stack owns the asset (the handler then
  // 404s as before), or when there is no asset repo wired at all.
  //
  // WHERE THE DOCUMENT WAS FOUND IS AUTHORITATIVE (issue #1097 review, BLOCKING
  // 1). The probe PROVES ownership: the asset was read out of that stack's
  // CouchDB. `Asset.stackName` (issue #1097) is a label stamped at create time,
  // and this function must never prefer the label over the location — if the two
  // ever disagreed, preferring the label would resolve a stack that does not
  // hold the bytes, which is exactly the #1058 symptom this line of work exists
  // to remove. So the default probe returns undefined (keep the default
  // resolution, and with it the `''` resolver cache key the callback path has
  // always used — no second client set is built) and a named probe returns the
  // name it probed under.
  //
  // `Asset.stackName` therefore deliberately plays no part in this function. It
  // could legitimately be used to SEED the probe order (try the labelled stack
  // first, saving a scan on a multi-stack install), but not to decide the
  // answer; that optimisation is not built here because the label is only
  // readable once the asset has already been found.
  async function stackOwningAsset(assetId: string): Promise<string | undefined> {
    const assets = opts.repository;
    if (!assets) return undefined;
    try {
      const onDefaultStack = await assets.get(assetId);
      if (onDefaultStack) return undefined;
      for (const name of await listStackNamesSafely(opts)) {
        const found = await runWithRequestStack(name, async () => assets.get(assetId));
        if (found) return name;
      }
    } catch (err) {
      // Best-effort: a lookup failure degrades to the default resolution rather
      // than failing an unauthenticated callback that would just be retried.
      fastify.log.warn({ err, assetId }, 'could not determine the stack owning the asset');
    }
    return undefined;
  }

  // Packager success callback (issue #9). No auth — see file header.
  // Path: {CallbackUrl}/packagerCallback/success
  // CONTRACT (verified from encore-packager callbackListener.ts 2026-07-07):
  //   body: { url, jobId, outputPath? }  where jobId = assetId we enqueued
  //   200 — manifestUrls written on asset
  //   404 — unknown assetId
  //   501 — packaging not configured
  app.post(
    '/packagerCallback/success',
    {
      schema: {
        body: packagerSuccessSchema,
        response: { 200: ackSchema, 404: errorSchema, 501: errorSchema }
      }
    },
    async (request, reply) => {
      // Not-configured first: a deployment without packaging must answer 501
      // without doing any lookup work at all.
      if (!opts.packaging) {
        return reply
          .code(501)
          .send({ error: 'not_configured', message: 'packaging is not configured' });
      }
      // The packager callback carries only `jobId` (= the assetId we enqueued)
      // and no stack identity (issue #1058). Find the stack whose asset store
      // actually holds that asset and run the whole handler — manifest write,
      // pipeline advance, relocation — inside it, so a packaging success for a
      // non-default stack is applied there instead of 404ing.
      const owningStack = await stackOwningAsset(request.body.jobId);
      return runWithRequestStack(owningStack, async () => {
        // ORDER MATTERS (issue #1279). Delivery to a caller-requested
        // destination is attempted FIRST, and only then is the `package` Job
        // settled — `done` if the output got there, `failed` if it did not.
        //
        // The previous order settled the Job `done` inside handleSuccess before
        // the copy was even attempted, and `done` is terminal
        // (ALLOWED_JOB_TRANSITIONS, src/data/job-repo.ts; both settle helpers
        // early-return on an inactive job, src/pipeline/package-job.ts), so the
        // failure path below could never write `failed` and
        // GET /api/v1/jobs/{id} kept answering `done` for an output that never
        // arrived.
        //
        // Reading the execution before handleSuccess is safe: handleSuccess
        // only writes the ASSET and settles the Job — it never touches the
        // execution (src/pipeline/packaging.ts handleSuccess), so the
        // running-`package`-step lookup resolves identically either side of it.
        // Set when the packaged output could NOT be copied to the destination
        // the caller requested (#1279). Declared out here because it decides
        // how the Job and the execution settle and which webhook is dispatched.
        let deliveryFailure: string | undefined;
        // Advance the matching PipelineExecution when packaging completes.
        const execution = opts.pipelineRepository
          ? await opts.pipelineRepository.findRunningByAssetAndStep(
              request.body.jobId,
              'package'
            )
          : undefined;
        // The relocation result to persist on the execution, set only when the
        // copy to the destination override actually succeeded. Hoisted to this
        // scope with `deliveryFailure` because the execution is now settled
        // AFTER handleSuccess (see above) rather than inside the block that
        // performs the copy.
        let relocationPatch:
          | Partial<
              Pick<
                NonNullable<typeof execution>,
                'resolvedOutputLocation' | 'relocatedPackagingIds'
              >
            >
          | undefined;
        if (opts.pipelineRepository && execution) {
          // #525 pt.2: packaging for this execution is confirmed complete —
          // release the pin (packaging-pin.ts) that kept the transcode
          // instance alive against premature scale-down while this was
          // pending. Best-effort: a release failure must never fail the
          // packager's callback (it would just retry); the pin's own TTL is
          // the safety net if this never runs.
          if (opts.redis || opts.redisForJob) {
            try {
              // Correlate via the `transcode` step, falling back to the
              // `package` step (issue #739). A package-only execution has NO
              // transcode step — its single `package` step carries the earlier
              // transcode's Encore job id, stamped at dispatch
              // (src/routes/assets.ts, package-only branch), which is the id the
              // pin was taken under. Without the fallback the lookup resolves
              // `undefined`, the unpin is skipped, and the pin holds an
              // otherwise-idle instance out of scale-down for its full TTL.
              // CONTRACT: `StepExecution.encoreJobId?: string`
              // (src/data/pipeline-repo.ts:43-56, field at :47).
              const encoreJobId =
                execution.steps.find((s) => s.name === 'transcode')?.encoreJobId ??
                execution.steps.find((s) => s.name === 'package')?.encoreJobId;
              const pinRedis = encoreJobId ? await redisForJob(opts, encoreJobId) : undefined;
              if (encoreJobId && pinRedis) {
                // Resolve the pinned instance through the shared resolver
                // (CONTRACT: `resolvePackagingInstanceId(redis, encoreJobId)`,
                // src/encore-scaler/packaging-target.ts) rather than reading
                // keys.jobInstance directly. By the time a packager success
                // callback arrives, the transcode it followed has succeeded —
                // and the callback poller hdel's keys.jobInstance on exactly
                // that event (encore-callback-poller.ts), so the direct read
                // resolved null and the unpin was silently skipped, holding an
                // idle instance out of scale-down for the pin's full TTL. The
                // resolver reads keys.jobTerminalInstance, which is retained
                // past terminal for precisely this.
                const instanceId = await resolvePackagingInstanceId(pinRedis, encoreJobId);
                if (instanceId) {
                  await unpinInstanceForPackaging(pinRedis, instanceId, encoreJobId);
                }
              }
            } catch (err) {
              fastify.log.warn({ err, executionId: execution.id }, 'failed to release packaging pin after packager success');
            }
          }
          // Post-package relocation (issue #208, ADR-011). If this execution
          // carries a per-execution destination override, server-side-copy the
          // packaged output from the default staging bucket to the override
          // destination and record the resolved location for delivery (#210).
          // Idempotent per packagingId: the packager callback is at-least-once,
          // so a repeat success for an already-relocated packagingId must not
          // re-copy or double-record. packagingId === assetId in our usage
          // (see packaging.ts:44), and assetId === request.body.jobId.
          const packagingId = request.body.jobId;
          const alreadyRelocated =
            execution.relocatedPackagingIds?.includes(packagingId) ?? false;
          if (
            execution.destinationBucket &&
            !alreadyRelocated &&
            opts.resolveRelocation
          ) {
            const destination = parseDestination(execution.destinationBucket);
            const relocation = await opts.resolveRelocation();
            if (destination && relocation) {
              try {
                const result = await relocatePackagedOutput(relocation.client, {
                  sourceBucket: relocation.packagedBucket,
                  sourcePrefix: outputPrefix(packagingId),
                  destination
                });
                relocationPatch = {
                  resolvedOutputLocation: {
                    bucket: result.destination.bucket,
                    prefix: result.destination.prefix
                  },
                  relocatedPackagingIds: [
                    ...(execution.relocatedPackagingIds ?? []),
                    packagingId
                  ]
                };
              } catch (err) {
                // The caller ASKED for the output at this destination (via
                // `destination`, `externalBackend` or `destinationBucket` —
                // all three normalize into execution.destinationBucket, see
                // resolveOutputDestination in routes/assets.ts) and the copy
                // did not get it there. Issue #1279: this used to be logged
                // and the execution then settled `done` below, so the output
                // sat only in the stack's internal staging storage while the
                // caller saw success and nothing on the job said otherwise.
                //
                // Record the reason and settle the `package` step and the
                // execution as FAILED instead (same shape as the packager
                // failure path above: `StepExecution.status = 'failed'` +
                // `StepExecution.error`, `PipelineExecution.status =
                // 'failed'` — src/data/pipeline-repo.ts). The relocation is
                // still left un-recorded, so re-driving the package step
                // re-attempts the copy; what we no longer do is report
                // success for an undelivered output.
                deliveryFailure = `output delivery to destination failed: ${
                  err instanceof Error ? err.message : String(err)
                }`;
                fastify.log.error(
                  { err, packagingId, executionId: execution.id },
                  'post-package relocation to destination override failed'
                );
              }
            }
          }
        }
        // Delivery is now known, so the asset writes + the terminal write on the
        // `package` Job can happen (#1279). `settleJob: false` leaves the Job
        // ACTIVE on a failed delivery so failPackageJob below can write `failed`
        // with the reason; on a delivered output handleSuccess settles it `done`
        // exactly as before (CONTRACT: `PackagingService.handleSuccess(payload,
        // options?: PackagerSuccessOptions)`, src/pipeline/packaging.ts).
        //
        // An unknown asset still answers 404 here. The copy above is attempted
        // before that check, but only for an asset that has a RUNNING `package`
        // step on a pipeline execution, so a callback for an asset we do not
        // hold does no relocation work.
        const applied = await opts.packaging!.handleSuccess(request.body, {
          settleJob: !deliveryFailure
        });
        if (!applied) return reply.code(404).send({ error: 'not_found' });
        if (opts.pipelineRepository && execution) {
          const now = new Date().toISOString();
          if (deliveryFailure) {
            // Delivery to the requested destination failed (#1279): settle
            // the `package` step and the execution as failed, carrying the
            // reason on the step's `error` so GET /api/v1/pipelines/{id} and
            // the asset's executions show WHY, and settle the matching
            // `package` Job with the same reason via failPackageJob — exactly
            // how the packager failure callback below attributes a failure.
            const runningPackageStep = execution.steps.find(
              (s) => s.name === 'package' && s.status === 'running'
            );
            const failedSteps = execution.steps.map((s) =>
              s.name === 'package' && s.status === 'running'
                ? {
                    ...s,
                    status: 'failed' as const,
                    error: deliveryFailure as string,
                    completedAt: now
                  }
                : s
            );
            await opts.pipelineRepository.update(execution.id, {
              steps: failedSteps,
              status: 'failed'
            });
            await failPackageJob(
              {
                jobs: opts.jobRepository,
                pipeline: opts.pipelineRepository,
                logger: fastify.log
              },
              { jobId: runningPackageStep?.jobId, assetId: execution.assetId },
              deliveryFailure
            );
          } else {
            const steps = execution.steps.map((s) =>
              s.name === 'package' && s.status === 'running'
                ? { ...s, status: 'done' as const, completedAt: now }
                : s
            );
            await opts.pipelineRepository.update(execution.id, {
              steps,
              status: allStepsDone(steps) ? 'done' : 'running',
              ...(relocationPatch ?? {})
            });
          }
        }
        if (opts.webhookDispatcher) {
          // #1279: an output that never reached the requested destination is
          // not a completed package — notify `package.failed` (the event the
          // packager failure path uses) instead of `package.complete`.
          void opts.webhookDispatcher.dispatch(
            deliveryFailure
              ? {
                  type: 'package.failed',
                  payload: { assetId: request.body.jobId, error: deliveryFailure }
                }
              : {
                  type: 'package.complete',
                  payload: { assetId: request.body.jobId }
                }
          );
        }
        return reply.code(200).send({ ok: true });
      });
    }
  );

  // Packager failure callback (issue #9, attribution hardened by #209). No auth
  // — see file header.
  // Path: {CallbackUrl}/packagerCallback/failure
  // CONTRACT: body: { message, reason? } — the packager does NOT echo the jobId
  //   on the failure path (verified from encore-packager callbackListener.ts).
  //   `reason` (#1340) is the optional failure class; it is additive and not yet
  //   sent by the packager, so the handler must behave identically without it.
  //   We cannot correlate the failure by a packager-supplied id. Instead we
  //   correlate by open-videocore-side EXECUTION STATE: any pipeline execution
  //   currently blocked on a running `package` step is awaiting exactly this
  //   packager callback, so we mark that step (and the execution) failed and
  //   record the packager's human-readable message as an attributable error on
  //   the execution record. This is what makes a destination that could not be
  //   pre-validated (issue #209 — e.g. an external `s3://` endpoint the API
  //   cannot probe) surface as a clear failure tied to the right execution
  //   rather than an opaque log line.
  //   200 — acknowledged (always; the callback is best-effort from the packager).
  app.post(
    '/packagerCallback/failure',
    {
      schema: {
        body: packagerFailureSchema,
        response: { 200: ackSchema }
      }
    },
    async (request, reply) => {
      const message = request.body.message;
      // #1340: validate the optional structured reason against the known set
      // HERE, so everything downstream deals in a canonical token or in
      // nothing. A token we do not know is logged once and then treated as
      // absent: the message classification still runs, so the failure is still
      // attributed in seconds — only the sharper code is lost. Never a 4xx; see
      // the schema comment for why rejecting the body would be the worse
      // outcome.
      const failureReason = normalisePackageFailureReason(request.body.reason);
      if (request.body.reason !== undefined && failureReason === undefined) {
        fastify.log.warn({
          msg: 'packager failure reason not recognised; classifying from the message instead',
          // Server-side only, like the `message` logged just below, and the one
          // way an operator sees the packager drifting from the known set.
          reason: request.body.reason
        });
      }
      // Always log — this is the durable record when no execution matches. The
      // `reason` member is spread in ONLY when a known one was sent, so a
      // callback without one logs the identical record it logged before #1340.
      fastify.log.error({
        msg: 'packager reported failure',
        message,
        ...(failureReason !== undefined ? { reason: failureReason } : {})
      });

      // This callback carries NO identifier of ours — not even an assetId — so
      // there is no stack identity to decode (issue #1058). Attribution is by
      // execution state, so run it once per PROVISIONED stack rather than only on
      // the first-listed one; otherwise a packager failure for an execution on any
      // other stack is never attributed and that execution stalls. With no
      // parameter store (env override / local run) the single default resolution
      // is used, byte-identical to before.
      const stacks = opts.listStackNames ? await listStackNamesSafely(opts) : [];
      const candidates: Array<string | undefined> = stacks.length > 0 ? stacks : [undefined];
      for (const stack of candidates) {
        await runWithRequestStack(stack, async () => {
          // Correlate by execution state (NOT a packager jobId, which is absent).
          // Every execution stalled on a running `package` step is waiting on the
          // packager; record the failure reason on each so the error is attributable
          // on the asset/execution record instead of only in logs.
          if (opts.pipelineRepository) {
            try {
              const running = await opts.pipelineRepository.listAll({ status: 'running' });
              const now = new Date().toISOString();
              for (const execution of running.items) {
                const hasRunningPackage = execution.steps.some(
                  (s) => s.name === 'package' && s.status === 'running'
                );
                if (!hasRunningPackage) continue;
                const reason = `packager failure: ${message}`;
                // #1338: classify the packager's message into a stable code so a
                // caller can branch (unparseable media -> re-ingest; rejected
                // credential -> operator fix; anything else -> retry) instead of
                // scraping `reason`. The detail carries the code and a fixed
                // user-safe sentence ONLY — `message` can contain the transcoder
                // job URL the packager was pointed at, and it stays where it
                // already was: on `error` and in the fastify.log.error above.
                // #1340: a known `reason` asserts the class outright and wins
                // over the message matching; without one (today's packager)
                // this is the pre-#1340 call verbatim. The reason is mapped to
                // a code only — never copied into the detail.
                const errorDetail = buildPackageFailureErrorDetail(message, failureReason);
                const runningPackageStep = execution.steps.find(
                  (s) => s.name === 'package' && s.status === 'running'
                );
                const steps = execution.steps.map((s) =>
                  s.name === 'package' && s.status === 'running'
                    ? {
                        ...s,
                        status: 'failed' as const,
                        error: reason,
                        errorDetail,
                        completedAt: now
                      }
                    : s
                );
                await opts.pipelineRepository.update(execution.id, {
                  steps,
                  status: 'failed'
                });
                // Settle this execution's `package` Job with the same reason (issue
                // #976). The packager's failure callback carries no jobId of ours,
                // so the job is resolved exactly the way the execution is: by the
                // step's own jobId (stamped at enqueue), falling back to the
                // asset's in-flight package job. Best-effort — never throws, so
                // attribution stays as resilient as it was.
                const failedPackageJobId = await failPackageJob(
                  { jobs: opts.jobRepository, pipeline: opts.pipelineRepository, logger: fastify.log },
                  { jobId: runningPackageStep?.jobId, assetId: execution.assetId },
                  reason
                );
                // Settle a pending PROTECTION here too (issue #1265, ADR-008 §12
                // "Packager fails after encryption started"). This is where a
                // packager failure is actually attributed — the callback carries
                // no jobId of ours and never reaches
                // `PackagingService.handleFailure` — so without this the DRM
                // block of an encrypted run would stay `pending` forever. Keyed
                // to the SAME package Job this failure was just recorded on, so
                // a clear re-package failing cannot mark an earlier protected
                // run failed. Best-effort and never throws (see
                // `settleProtectionFailure`); a no-op for every clear asset.
                await opts.packaging?.settleProtectionFailure(
                  execution.assetId,
                  failedPackageJobId
                );
                if (opts.webhookDispatcher) {
                  void opts.webhookDispatcher.dispatch({
                    type: 'package.failed',
                    payload: { assetId: execution.assetId, error: message }
                  });
                }
              }
            } catch (err) {
              // Attribution is best-effort: a repo error must never turn the
              // packager's callback into a 5xx (it would just be retried). The log
              // line above is the fallback record.
              fastify.log.error({ err }, 'failed to attribute packager failure to a running execution');
            }
          }
        });
      }

      return reply.code(200).send({ ok: true });
    }
  );

  // Encore transcode completion callback (issue #8). No auth — see file header.
  // Resolves the job by the embedded workspace+job encoreJobId, then idempotently
  // marks it done/failed and records the produced renditions as embedded variants
  // on the single source asset (issue #79 — no child assets).
  //   200 — callback applied (or no-op for a duplicate / already-terminal job)
  //   404 — unknown encoreJobId (existence not leaked)
  //   501 — transcoding is not configured on this deployment
  app.post(
    '/encore-callback',
    {
      schema: {
        body: encoreCallbackSchema,
        response: { 200: encoreAckSchema, 404: errorSchema, 501: errorSchema }
      }
    },
    async (request, reply) => {
      // Re-enter the stack this job belongs to (issue #1058). The callback is
      // unauthenticated and carries NO X-Stack-Name, so without this the data
      // plane resolves the first-listed stack and findByEncoreJobId misses a job
      // that lives on any other stack — the job would stay `running` and its
      // asset `processing` forever. The identity is already in the id we issued:
      // encodeEncoreJobId(contextId, jobLocalId) puts the resolved stack name in
      // the prefix (src/data/job-repo.ts), and decodeEncoreJobId reads it back.
      // A contextId that is not a provisioned stack name (the DEPLOYMENT_CONTEXT
      // fallback) resolves to the workspace default exactly as before.
      const callbackStack = decodeEncoreJobId(request.body.externalId)?.workspaceId;
      return runWithRequestStack(callbackStack, async () => {
        const { jobRepository, repository } = opts;
        if (!jobRepository || !repository) {
          return reply
            .code(501)
            .send({ error: 'not_configured', message: 'transcoding is not configured' });
        }
        const { externalId, status, message, output } = request.body;

        const found = await jobRepository.findByEncoreJobId(externalId);
        if (!found) {
          return reply.code(404).send({ error: 'not_found' });
        }
        // The Valkey this job's scaler state lives on: its own stack's.
        const redis = await redisForJob(opts, externalId);

        const upper = status.toUpperCase();
        const success = upper === 'SUCCESSFUL' || upper === 'SUCCESS';
        const result = await completeTranscode(
          {
            jobId: found.job.id,
            sourceAssetId: found.job.assetId,
            success,
            error: success ? undefined : (message ?? `encore status: ${status}`),
            renditions: success ? normaliseRenditions(output) : []
          },
          {
            jobs: jobRepository,
            assets: repository,
            audit: opts.audit,
            auditLog: fastify.log,
            // Operational log for the `transcode` stage's terminal state (issue
            // #995), appended at the same point as the audit entry inside
            // completeTranscode. This route is one of the paths that applies a
            // transcode terminal state, so without it a completion that arrives
            // here leaves the Logs tab showing a stage that started and never
            // finished. Emitted INSIDE the issue #1058 stack re-entry above, so
            // the record is written for the stack the job actually belongs to.
            pipelineLog: opts.pipelineLog,
            // #1226: reclaim the output of a run that was CANCELLED before this
            // completion arrived (cancel wins; see
            // src/pipeline/cancelled-transcode-completion.ts). Resolved lazily
            // inside the rule, so a normal completion builds no storage handle.
            resolveOutputStorage: opts.resolveTranscodeOutputStorage,
            // #1044: delete the output this run SUPERSEDED — the renditions of
            // the previous generation that the new `renditions` array no longer
            // references — once the asset is confirmed repointed at the new ones.
            // Same handle as above; completeTranscode only calls it on a
            // successful re-run over an asset that already had renditions.
            resolveSupersededStorage: opts.resolveTranscodeOutputStorage,
            // #1226: a completion for a job the user had cancelled. Log the
            // reclaim explicitly — a cancelled job reporting 0 renditions over a
            // complete output in the bucket is exactly the state this issue was
            // reported from, and it must be visible on whichever path observed
            // the completion.
            onCancelledCompletionDiscarded: (reclaim) =>
              fastify.log.info(
                {
                  jobId: found.job.id,
                  externalId,
                  status,
                  outputPrefix: reclaim.outputPrefix,
                  discardedRenditionCount: reclaim.discardedRenditionCount,
                  outputRemoved: reclaim.outputRemoved,
                  ...(reclaim.removalError ? { removalError: reclaim.removalError } : {}),
                  ...(reclaim.assetStatus ? { assetStatus: reclaim.assetStatus } : {})
                },
                'discarded a completion for a cancelled job and reclaimed its output'
              ),
            logWarn: (detail) => fastify.log.warn(detail)
          }
        );

        // #525 pt.2: pin the instance that ran this job against premature
        // scale-down BEFORE decrementActiveJobs below makes it look idle to the
        // scaler's teardown check — mirrors the same fix in
        // encore-callback-poller.ts (this route is this deployment's OTHER
        // transcode->package handoff path, subject to the identical race).
        // Released below on every exit that doesn't hand off to a genuinely
        // enqueued packaging job, by the packager's success callback once
        // packaging completes, or by the pin's own TTL otherwise.
        let pinnedInstanceId: string | undefined;
        if (result.applied && success && redis) {
          const decoded = decodeEncoreJobId(externalId);
          if (decoded) {
            try {
              const instanceId = await redis.hget(keys.jobInstance(decoded.workspaceId), externalId);
              if (instanceId) {
                await pinInstanceForPackaging(redis, instanceId, externalId);
                pinnedInstanceId = instanceId;
              }
            } catch (err) {
              fastify.log.warn({ err, externalId }, 'failed to pin instance for packaging handoff');
            }
          }
        }
        const releasePendingPackagingPin = async (): Promise<void> => {
          if (!pinnedInstanceId || !redis) return;
          try {
            await unpinInstanceForPackaging(redis, pinnedInstanceId, externalId);
          } catch (err) {
            fastify.log.warn({ err, externalId, instanceId: pinnedInstanceId }, 'failed to release packaging pin');
          }
        };
        let packagingHandedOff = false;

        // Free the slot on the Encore instance that ran this job so the scaler
        // can reuse its capacity. Only on a terminal completion that applied.
        if (result.applied) {
          await decrementActiveJobs(externalId, redis);
        }

        // Advance the matching PipelineExecution. If this transcode was part of a
        // pipeline (e.g. abr-vod / full), mark the transcode step done/failed and,
        // on success, trigger the next step when it is `package`.
        if (result.applied && opts.pipelineRepository) {
          const execution = await opts.pipelineRepository.findRunningByAssetAndStep(
            found.job.assetId,
            'transcode'
          );
          // Match the specific execution by the encoreJobId stored on the step, so
          // concurrent executions never advance the wrong one.
          if (execution && execution.steps.some((s) => s.name === 'transcode' && s.encoreJobId === externalId)) {
            const now = new Date().toISOString();
            const steps: StepExecution[] = execution.steps.map((s) => ({ ...s }));
            const tIdx = steps.findIndex((s) => s.name === 'transcode' && s.encoreJobId === externalId);

            if (!success) {
              const failureText = message ?? `encore status: ${status}`;
              // #1060: attach the structured source-read detail when the
              // transcoder's failure text is a source-read failure (storage
              // answered 404/403 for the input object, or the connection to it
              // failed). Same builder the other two settle paths use
              // (src/pipeline/failed-transcode-reconciler.ts releasePipelineLock
              // and src/pipeline/encore-callback-poller.ts), so the detail does
              // not depend on which path observed the failure. `error` is
              // unchanged.
              const errorDetail = buildSourceReadErrorDetail({
                failureText,
                encoreJobId: externalId,
                assetId: found.job.assetId
              });
              steps[tIdx] = {
                ...steps[tIdx],
                status: 'failed',
                error: failureText,
                ...(errorDetail ? { errorDetail } : {}),
                completedAt: now
              };
              await opts.pipelineRepository.update(execution.id, { steps, status: 'failed' });
            } else {
              steps[tIdx] = { ...steps[tIdx], status: 'done', completedAt: now };
              // Find the next pending step. When it is `package`, trigger packaging.
              const nextIdx = steps.findIndex((s) => s.status === 'pending');
              if (nextIdx >= 0 && steps[nextIdx].name === 'package' && opts.packaging && redis) {
                const encoreJobUrl = await resolveEncoreJobUrl(externalId, redis);
                if (encoreJobUrl) {
                  steps[nextIdx] = { ...steps[nextIdx], status: 'running', startedAt: now };
                  await opts.pipelineRepository.update(execution.id, { steps, status: 'running' });
                  // Awaited (was fire-and-forget) so the `package` Job record and
                  // its `steps[].jobId` stamp (issue #976) exist before the
                  // packager — which consumes the queue entry this call writes —
                  // can post its completion callback back at us. triggerPackaging
                  // still never throws: an enqueue failure records the reason on
                  // the asset and on the package job.
                  await opts.packaging.triggerPackaging(found.job.assetId, encoreJobUrl);
                  // #525 pt.2: packaging is genuinely in flight — leave the pin
                  // in place until the packager's success callback releases it.
                  packagingHandedOff = true;
                } else {
                  steps[nextIdx] = {
                    ...steps[nextIdx],
                    status: 'failed',
                    error: 'Encore instance no longer available for packaging',
                    completedAt: now
                  };
                  await opts.pipelineRepository.update(execution.id, { steps, status: 'failed' });
                }
              } else {
                await opts.pipelineRepository.update(execution.id, {
                  steps,
                  status: allStepsDone(steps) ? 'done' : 'running'
                });
              }
            }
          }
        }

        // #525 pt.2: any path above that did not hand this job's pin off to a
        // genuinely enqueued packaging job must release it here rather than
        // waiting out its TTL.
        if (!packagingHandedOff) {
          await releasePendingPackagingPin();
        }

        // Notify subscribers (issue #13). Fire-and-forget; only emitted when the
        // callback actually applied (not a duplicate/late no-op) so a redelivered
        // Encore callback never double-fires events. A delivery failure never
        // affects this 200 response. #829: the emission itself lives in
        // src/pipeline/transcode-completion-events.ts, shared with the completion
        // poller so both terminal-state paths produce identical payloads.
        dispatchTranscodeCompletionEvents({
          dispatcher: opts.webhookDispatcher,
          job: found.job,
          success,
          error: message ?? `encore status: ${status}`,
          result
        });

        return reply.code(200).send(result);
      });
    }
  );
};
