// OSC runner for the timeline strip job (issue #1391, decomposed from #1385):
// ONE decode pass of the source, then per-sheet tiling of the frames that pass
// extracted — never a second decode of the source.
//
// WHY TWO KINDS OF JOB RATHER THAN ONE
// #1385 acceptance criterion 1 requires one decode pass per asset, and #1390's
// nesting invariant makes that possible in principle: tier 0's frame list IS the
// union of every tier's frames (stripSourceFrames, src/pipeline/strip-ladder.ts
// :396-402). What is NOT possible is emitting all the sheets from that single
// invocation, because `eyevinn-ffmpeg-s3` carries exactly ONE output object per
// job (see CONTRACT SOURCES below). So the pass is split:
//
//   1. FRAME PACK (one job, THE only decode of the source). `select` keeps every
//      S0-th frame by FRAME INDEX — no `-ss`, so ffmpeg decodes the file once,
//      sequentially — scales each kept frame to tile size, and muxes the kept
//      frames into ONE intermediate object.
//   2. SHEETS (one job per sheet, NO source decode). Each reads the frame pack —
//      a handful of 160x90 frames, not the source — selects that sheet's slice
//      of it and `tile`s the slice into a single sprite sheet image.
//
// The source is therefore decoded exactly once however many tiers and sheets the
// ladder has, which is the property the job record reports as
// `sourceDecodePasses: 1` (src/data/job-repo.ts). The tiling jobs decode the
// INTERMEDIATE; they are cheap by construction (the pack frames are already at
// tile resolution) and they never touch the asset's source object.
//
// PACK-INDEX ARITHMETIC. Pack frame `p` is source frame `p * baseSpacingFrames`.
// Because every tier multiplier divides the next (#1390's invariant), tier
// `multiplier = m` is exactly every m-th frame of the pack, so tile `i` of that
// tier is pack frame `i * m`. A sheet covering tile indices [i0, i1] is thus the
// pack slice `between(n, i0*m, i1*m)` taken every m frames — all integer
// arithmetic on the plan, no re-derivation from timecodes.
//
// CONTRACT SOURCES (CLAUDE.md rule 7) — verified before writing any call here:
//   - LIVE CATALOG, fetched 2026-12-13 from
//     `https://catalog.svc.prod.osaas.io/mysubscriptions` (the endpoint
//     @osaas/client-core `getService` itself calls, lib/core.js:9-22, with
//     header `x-pat-jwt: Bearer <PAT>`), entry `serviceId: "eyevinn-ffmpeg-s3"`:
//       * `availableServiceInstanceOptions` = ["name","cmdLineArgs",
//         "awsAccessKeyId","awsSecretAccessKey","awsSessionToken","awsRegion",
//         "s3EndpointUrl"] — the five this file sends are all in that list.
//       * `serviceInstanceOptions[].name = "name"` — `mandatory: true`,
//         `regexValidator: "^\\w+$"`, which stripJobName() satisfies (lowercase
//         alphanumeric only).
//       * `serviceInstanceOptions[].name = "cmdLineArgs"` — `mandatory: true`,
//         `type: "string"`, described as "FFmpeg command line arguments
//         including input and output specifications. Supports S3 URLs for both
//         source and destination files." ONE string, and the schema has NO
//         outputs array / multi-destination field of any kind: the catalog
//         cannot express a single-pass multi-output extraction. Gap logged at
//         docs/osc-feedback/incoming-1391-ffmpeg-s3-no-single-pass-multi-output.md.
//       * `serviceInstanceOptions[].name` = "awsAccessKeyId" / "awsSecretAccessKey"
//         (both `sensitive: true`) and "s3EndpointUrl" ("Custom S3-compatible
//         endpoint URL for non-AWS S3 services like MinIO") — the credential
//         triple this file passes for native S3 output.
//   - PINNED UPSTREAM CONTRACT docs/contracts/eyevinn-ffmpeg-s3-job-and-logs.json
//     (Eyevinn/ffmpeg-s3 @ 95ede50d3486cc4b2145871af08a4138ba5e3b9d), symbols:
//       * `rewriteCmdString output detection` (src/ffmpeg.ts:90-99) — "the output
//         is the LAST argument that does not start with `-`", and an output is
//         mandatory. Every command below therefore ends with its single
//         `s3://` destination.
//       * `uploadResult single-file S3 branch` (src/ffmpeg.ts:337-345) — only the
//         staged file whose basename equals the destination basename is
//         uploaded. So the muxer must write exactly one file, named after the
//         destination: `-frames:v 1` plus a non-pattern basename for a sheet,
//         and a single container file for the pack.
//       * `aws s3 presign for s3:// inputs` (src/ffmpeg.ts:60-79) — an earlier
//         `s3://` argument is treated as an INPUT and presigned to HTTPS GET,
//         which is how the sheet jobs read the pack without this process
//         minting a URL (same trick as scaledThumbnailFrameCmdLine,
//         src/pipeline/osc-thumbnail.ts:87-96).
//       * `splitCmdLineArgs` (src/util.ts:21-49) — `"` is a quote toggle and is
//         REMOVED, `\` is an escape and is removed, and single quotes survive
//         into the argument for libavfilter to strip. Consequence for the filter
//         strings below: a comma inside `'...'` must NOT be backslash-escaped
//         (the backslash would be eaten and the bare comma would then read as a
//         filter separator), and the filter value must contain no spaces. The
//         live run of 2026-10-28 recorded in the same contract file proves the
//         unescaped-comma-inside-single-quotes form works end to end
//         (`sceneCutReadback.viaS3Object.liveRun.runs['with-cuts'].cmdLineArgs`
//         = `-vf "select='gt(scene,0.4)'"`, final status SuccessCriteriaMet).
//       * `doFFmpeg` (src/ffmpeg.ts:16-30) — a non-zero ffmpeg exit throws before
//         `uploadResult`, so a failed command writes NO object. That is what lets
//         the orchestrator treat "object present" as proof of success.
//   - Service id: src/services/stack.ts:88 FFPROBE_SERVICE_ID ('eyevinn-ffmpeg-s3').
//   - Terminal status + poll helper: src/pipeline/osc-job-poll.ts
//     pollOscJobUntilDone / DEFAULT_JOB_POLL_TIMEOUT_MS, and the success
//     ALLOW-list idiom from src/pipeline/osc-clip.ts SUCCESS_STATUSES (issue
//     #786: a failure DENY-list let unknown terminal values pass as success).
//
// NOT VERIFIED BY A LIVE RUN. The JOB CONTRACT above is verified; what the
// service's ffmpeg build does with `select`/`scale`/`tile` and with
// mjpeg-in-matroska is not, because no strip job has been run against the live
// service from this branch. #1393 owns that verification (it runs a generated
// asset with burnt-in frame numbers and checks sampled tiles against the
// manifest), which is one more reason this whole feature ships behind an
// off-by-default flag.

import {
  createJob,
  getJob,
  getLogsForInstance,
  removeJob,
  type Context
} from '@osaas/client-core';
import { FFPROBE_SERVICE_ID } from '../services/stack.js';
import { pollOscJobUntilDone, DEFAULT_JOB_POLL_TIMEOUT_MS } from './osc-job-poll.js';
import { captureJobLogs, OscJobError } from './osc-job-log.js';
import type {
  StripExtractor,
  StripFramePackHooks,
  StripFramePackTarget,
  StripSheetTarget
} from './strip-job.js';

// The ONLY statuses that mean the job finished successfully. ALLOW-list, copied
// from osc-clip.ts SUCCESS_STATUSES (issue #786).
const SUCCESS_STATUSES = new Set(['SuccessCriteriaMet', 'Complete']);

// Poll budget for the ONE decode pass. The pack job decodes the whole source
// sequentially — the same cost class as scene detection, which is why the shared
// 5-minute default (DEFAULT_JOB_POLL_TIMEOUT_MS) is not a sensible ceiling for
// it — so it gets its own, longer budget. Must stay inside the presigned source
// URL's lifetime: the URL is ffmpeg's `-i`, so a budget outliving it would only
// trade a timeout for a mid-decode 403 (the ADR-027 D8.2 pairing, applied here
// by strip-job.ts, which presigns with STRIP_URL_TTL_SECONDS).
export const DEFAULT_STRIP_PACK_POLL_BUDGET_MS = 25 * 60_000; // 25 minutes

// Poll budget for ONE sheet-tiling job. These read the frame pack (a few
// hundred 160x90 frames at most) and encode one JPEG, so they are short; the
// shared default is more than enough and is used as-is.
export const DEFAULT_STRIP_SHEET_POLL_BUDGET_MS = DEFAULT_JOB_POLL_TIMEOUT_MS;

export class OscStripJobError extends OscJobError {
  constructor(message: string, jobLog: string) {
    super(message, jobLog);
    this.name = 'OscStripJobError';
  }
}

// Subset of the OSC SDK surface this runner needs, declared structurally so the
// real SDK functions satisfy it and tests pass lightweight fakes (mirrors
// OscJobApi in osc-thumbnail.ts / OscSceneJobApi in
// osc-scene-detect-ffmpeg-s3.ts).
export type OscStripJobApi = {
  context: Context;
  createJob: typeof createJob;
  getJob: typeof getJob;
  getLogsForInstance: typeof getLogsForInstance;
  removeJob: typeof removeJob;
  // Object-store coordinates for the native S3 writer, passed in the job body
  // exactly as osc-thumbnail.ts does. Both the frame pack and the sheets are
  // written into the stack's own bucket, so no second credential is involved.
  s3Endpoint: string;
  s3AccessKey: string;
  s3SecretKey: string;
  s3Bucket: string;
  // Per-call poll budgets (tests, and deployments with slower sources).
  packPollBudgetMs?: number;
  sheetPollBudgetMs?: number;
};

// A unique, OSC-valid ephemeral job name. The live catalog's `name` option
// carries `regexValidator: "^\\w+$"`, so the result is stripped to lowercase
// alphanumeric and bounded, exactly as thumbnailJobName (osc-thumbnail.ts:98) /
// sceneDetectJobName (osc-scene-detect-ffmpeg-s3.ts:260) do.
export function stripJobName(kind: 'pack' | 'sheet'): string {
  const rand = Math.random().toString(36).slice(2, 8);
  const ts = Date.now().toString(36).slice(-6);
  return `strip${kind}${ts}${rand}`.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40);
}

// An ffmpeg `select` expression over the frame index `n`, with NO spaces and no
// backslash-escaped commas (splitCmdLineArgs would eat the backslash; the single
// quotes are what protect the commas — see the header's contract note).
//
// `stride` is the frame step to keep and [from, to] the inclusive index window.
// A stride of 1 drops the modulo term entirely so tier 0's command is the
// simplest expression that can express it.
export function stripSelectExpression(stride: number, from: number, to: number): string {
  const window = `between(n,${from},${to})`;
  if (stride <= 1) return window;
  return `not(mod(n,${stride}))*${window}`;
}

// THE SINGLE DECODE PASS. One input (the presigned source GET), one output (the
// frame pack object).
//
//   -y -i "<source>" -an -sn -fps_mode passthrough
//      -vf "select='not(mod(n,<S0>))',scale=<w>:<h>"
//      -c:v mjpeg -q:v <q> -f matroska "s3://<bucket>/<packKey>"
//
// WHY EACH PART IS THERE:
//   - No `-ss`. Seeking per frame is what the existing per-timecode extractor
//     does (osc-thumbnail.ts) and is exactly what #1385 is replacing: `select`
//     over `n` keeps frames out of ONE sequential decode.
//   - `select` by FRAME INDEX, not by time. #1390's grid is frame-defined, so
//     the kept frames are frames `0, S0, 2*S0, ...` of the source — which is the
//     manifest's `tile.frame`, with `timecodeSeconds` derived from it.
//   - `-an -sn` so only video frames reach the muxer (the `-an` precedent is the
//     scene-detect command, which relies on the same property).
//   - `-fps_mode passthrough` stops ffmpeg from re-timing the sparse kept frames
//     into a constant-rate stream, which would duplicate or drop frames and
//     break the 1:1 pack-index-to-tile mapping the sheet jobs depend on.
//   - `scale` to the TILE size here, in the decode pass, so every later job
//     handles tile-sized frames only.
//   - mjpeg in matroska: each pack frame is an independent intra-coded picture,
//     so a sheet job can select an arbitrary window of the pack without
//     inter-frame dependencies, and a single container file is one output object
//     (the service's single-file upload branch needs exactly one).
export function stripFramePackCmdLine(
  sourceUrl: string,
  pack: StripFramePackTarget,
  bucket: string
): string {
  const stride = pack.selectEveryFrames > 1 ? `select='not(mod(n,${pack.selectEveryFrames}))',` : '';
  return (
    `-y -i "${sourceUrl}" -an -sn -fps_mode passthrough ` +
    `-vf "${stride}scale=${pack.tileWidth}:${pack.tileHeight}" ` +
    `-c:v mjpeg -q:v ${pack.quality} -f matroska "s3://${bucket}/${pack.objectKey}"`
  );
}

// ONE SPRITE SHEET, tiled from the frame pack — no source decode.
//
//   -y -i "s3://<bucket>/<packKey>" -an -sn
//      -vf "select='<stride/window expr>',tile=<cols>x<rows>"
//      -frames:v 1 -f image2 "s3://<bucket>/<sheetKey>"
//
// The input is handed as `s3://...` so the JOB presigns it itself (upstream
// `aws s3 presign for s3:// inputs`), exactly as the scaled-thumbnail derive
// command does — this process never mints a URL for the intermediate.
// `tile=<cols>x<rows>` uses THE SHEET'S OWN occupied extent from the manifest
// (`StripSheet.columns`/`rows`, which are short on a tier's last sheet), so the
// image a consumer fetches matches the grid the manifest told it to expect.
// `-frames:v 1` keeps the muxer to a single file named after the destination
// basename, which is the only file the service's uploader will carry.
export function stripSheetCmdLine(
  packObjectKey: string,
  sheet: StripSheetTarget,
  bucket: string
): string {
  const expr = stripSelectExpression(sheet.packStride, sheet.firstPackIndex, sheet.lastPackIndex);
  return (
    `-y -i "s3://${bucket}/${packObjectKey}" -an -sn ` +
    `-vf "select='${expr}',tile=${sheet.columns}x${sheet.rows}" ` +
    `-frames:v 1 -f image2 "s3://${bucket}/${sheet.objectKey}"`
  );
}

// Dispatch ONE ephemeral job for an already-built command line and wait for it.
// Body fields are the five verified in the header (live catalog +
// pinned contract). The job log is captured ONLY on failure and BEFORE
// removeJob, because the log is readable only while the instance exists
// (osc-job-log.ts header, #786) — and captureJobLogs redacts the presigned
// source URL, which the ffmpeg-s3 log echoes in full (liveRun.findings SECURITY
// NOTE).
// `onDispatched` (pack jobs only) is called once the service has ACCEPTED the
// job and not before, so the orchestrator can tell "the source was decoded (or
// at least the decode was handed over)" from "nothing ever ran" — see
// StripFramePackHooks in strip-job.ts. It deliberately fires after createJob
// resolves: everything before that (the service access token, the create call
// itself) can fail without the service decoding a single frame.
async function runOneStripJob(
  api: OscStripJobApi,
  kind: 'pack' | 'sheet',
  cmdLineArgs: string,
  sat: string,
  timeoutMs: number,
  onDispatched?: () => void
): Promise<void> {
  const name = stripJobName(kind);
  await api.createJob(api.context, FFPROBE_SERVICE_ID, sat, {
    name,
    cmdLineArgs,
    awsAccessKeyId: api.s3AccessKey,
    awsSecretAccessKey: api.s3SecretKey,
    s3EndpointUrl: api.s3Endpoint
  });
  onDispatched?.();

  let failure: string | undefined;
  try {
    // No failFastOnUnknownStatus: the strip job is dispatched detached from any
    // held request (like osc-ffprobe / osc-thumbnail), so an unseen-but-healthy
    // queueing status must not fail the run.
    const status = await pollOscJobUntilDone(api, FFPROBE_SERVICE_ID, name, sat, { timeoutMs });
    if (!SUCCESS_STATUSES.has(status)) {
      failure = `OSC strip ${kind} job "${name}" ended with non-success status "${status}"`;
    }
  } catch (err) {
    failure = `OSC strip ${kind} job "${name}" did not complete: ${
      err instanceof Error ? err.message : String(err)
    }`;
  }

  const logs = failure ? await captureJobLogs(api, FFPROBE_SERVICE_ID, name, sat) : '';

  try {
    await api.removeJob(api.context, FFPROBE_SERVICE_ID, name, sat);
  } catch {
    // ignore cleanup failure
  }

  if (failure) throw new OscStripJobError(failure, logs);
}

// Construct the production StripExtractor. Two entry points, one decode pass:
// `extractFramePack` is the only one that reads the SOURCE, `tileSheet` only
// ever reads the pack object the first one wrote.
export function makeOscStripExtractor(api: OscStripJobApi): StripExtractor {
  return {
    async extractFramePack(
      sourceUrl: string,
      pack: StripFramePackTarget,
      hooks?: StripFramePackHooks
    ): Promise<void> {
      const sat = await api.context.getServiceAccessToken(FFPROBE_SERVICE_ID);
      await runOneStripJob(
        api,
        'pack',
        stripFramePackCmdLine(sourceUrl, pack, api.s3Bucket),
        sat,
        api.packPollBudgetMs ?? DEFAULT_STRIP_PACK_POLL_BUDGET_MS,
        hooks?.onDispatched
      );
    },

    async tileSheet(packObjectKey: string, sheet: StripSheetTarget): Promise<void> {
      const sat = await api.context.getServiceAccessToken(FFPROBE_SERVICE_ID);
      await runOneStripJob(
        api,
        'sheet',
        stripSheetCmdLine(packObjectKey, sheet, api.s3Bucket),
        sat,
        api.sheetPollBudgetMs ?? DEFAULT_STRIP_SHEET_POLL_BUDGET_MS
      );
    }
  };
}
