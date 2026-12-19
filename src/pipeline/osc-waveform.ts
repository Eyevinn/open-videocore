// Waveform payload production for probed audio streams, backed by ephemeral OSC
// eyevinn-ffmpeg-s3 jobs (issue #1387). Sits beside osc-ffprobe.ts and
// osc-thumbnail.ts and drives the same create-run-read-delete runner.
//
// WHAT THIS STEP PRODUCES
// One audio DECODE PASS per probed audio stream (one ephemeral ffmpeg-s3 job
// each), yielding a peak series at tier f1 — one bucket per video frame on the
// source's own frame-rate rational. f4, f16, f64 and f256 are then FOLDED from
// the f1 series in-process (peak of each group of N f1 buckets), so the file is
// decoded exactly once per stream no matter how many tiers are stored. Each
// (stream, tier) pair is written as one JSON payload to the core-managed object
// store, and a per-stream index entry records the probed tuple, the rational,
// `generatedAt` and the tiers that exist.
//
// WHY THE SERIES COMES BACK AS AN S3 OBJECT, NOT FROM THE LOG
// ffmpeg's measurement filters (`astats`, `showinfo`) report on stderr, and
// eyevinn-ffmpeg-s3 only forwards stderr to the job log when ffmpeg exits
// NON-ZERO — docs/contracts/eyevinn-ffmpeg-s3-job-and-logs.json, symbol
// `runFFmpeg` (upstream src/ffmpeg.ts:217-236): the single
// `console.error(stderr.toString())` sits inside `if (status !== 0)`. A job that
// SUCCEEDS therefore logs no ffmpeg output at all, so an `astats`-scraping
// implementation would read "silence" for every asset. The same reasoning
// already drove scene detection onto an S3 object
// (src/pipeline/osc-scene-detect-ffmpeg-s3.ts:12-22). Here the muxer output IS
// the measurement: `-f s16le` writes mono 16-bit PCM at an analysis rate that is
// an exact integer multiple of the frame rational, and this module folds those
// samples into per-frame peaks.
//
// CONTRACT SOURCES (CLAUDE.md rule 7) — all read on this branch, nothing guessed:
//   - ffmpeg-s3 invocation shape (service id, create-job body fields `name`,
//     `cmdLineArgs`, `awsAccessKeyId`, `awsSecretAccessKey`, `s3EndpointUrl`,
//     terminal-status ALLOW-list, read-back-then-remove ordering, job-name rule):
//     src/pipeline/osc-scene-detect-ffmpeg-s3.ts:25-49 (citation block) and
//     :388-448 (makeFfmpegS3SceneDetector), which this module mirrors verbatim
//     in structure. Service id: src/services/stack.ts:117 FFPROBE_SERVICE_ID
//     ('eyevinn-ffmpeg-s3').
//   - Single output per invocation, and the dest-basename match the uploader
//     requires: docs/contracts/eyevinn-ffmpeg-s3-job-and-logs.json, symbols
//     `rewriteCmdString output detection` (upstream src/ffmpeg.ts:90-99, "the
//     output is the LAST argument that does not start with `-`") and
//     `rewriteCmdString output substitution` (src/ffmpeg.ts:171-190). This is
//     why each stream is its own job and why the PCM object keeps a `.s16le`
//     extension.
//   - Probed audio-stream tuple: src/data/asset-repo.ts:344-349 `AudioTrack`
//     = { index, codec, channels, sampleRateHz }. NOTE: that type carries NO
//     channel-layout field, so `channelLayout` on the index entry is populated
//     only from an explicitly supplied lookup and is otherwise absent — it is
//     never invented from `channels`.
//   - Probed frame rate: src/data/asset-repo.ts:384 `TechnicalMetadata.frameRate`
//     (optional, absent for a source with no video stream) and
//     src/pipeline/metadata-extractor.ts:128-142 parseFrameRate, which rounds
//     `r_frame_rate` to 3 decimals. Because the stored number is rounded, the
//     EXACT rational is taken from the raw `r_frame_rate` string when a caller
//     can supply it, and otherwise reconstructed exactly from the stored number.
//   - Terminal status + poll helper: src/pipeline/osc-job-poll.ts
//     TERMINAL_STATUS / pollOscJobUntilDone.
//
// OSC FRICTION: eyevinn-ffmpeg-s3 has no waveform/astats capability that returns
// data through any documented channel, and the OSC catalog's get-service-schema
// returns provisioning config only (docs/contracts/README.md). Logged in the
// agent-team repo as `docs/osc-feedback/incoming-ffmpeg-s3-no-readable-audio-statistics.md`
// (eng-open-videocore-agents; friction logs live there per CLAUDE.md rule 6, not
// in this repo — an earlier revision of this comment cited the path as if it
// were repo-local, where it does not exist).
//
// WHO CALLS THIS
// `makeOscWaveformStep` below is resolved per request from the stack record
// (runner-option.ts `runnerFactory`, like the thumbnail/clip runners) and handed
// to `generateWaveforms` (src/pipeline/waveform.ts), which the metadata
// extractor dispatches detached after a SUCCESSFUL probe
// (src/pipeline/metadata-extractor.ts, `deps.waveform`). Hanging the step off the
// probe is what makes issue #1387's "a re-probe refreshes the stored tuple" true
// by construction: every path that re-probes an asset (ingest, the
// POST /:id/extract-metadata re-drive, the URL-pull follow-up) runs the step
// again against the freshly probed `technicalMetadata.audioTracks`.
//
// FAILURE SEMANTICS
// Per-stream. A stream whose job or read-back fails contributes NO index entry
// and no payloads; the other streams still complete. An asset with no probed
// audio stream produces nothing and does not error. The whole step is a no-op
// when the env flag is off.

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
import type { AudioTrack, TechnicalMetadata } from '../data/asset-repo.js';

// Env flag gating the whole step. OFF BY DEFAULT (issue #1387).
//
// ACCEPTED VALUES follow the THUMBNAIL_MULTI_SIZE house style verbatim
// (src/pipeline/thumbnail.ts:64, `process.env['THUMBNAIL_MULTI_SIZE'] === 'true'`,
// documented in README.md: "only the exact string `true` enables it, so a typo
// (`TRUE`, `1`, `yes`) fails safe"). An earlier revision of this file also
// accepted `1`/`yes`/`on` and case-folded — a LOOSER contract than the one it
// claimed to follow, which would have let `WAVEFORM_ENABLED=1` silently start
// decoding every ingest in a deployment whose operator read the thumbnail row
// and expected `1` to be inert. One flag style per codebase: exact `true`.
export const WAVEFORM_ENABLED_ENV = 'WAVEFORM_ENABLED';

export function waveformEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[WAVEFORM_ENABLED_ENV] === 'true';
}

// Zoom tiers, in f1 buckets per output bucket. f1 is one bucket per video frame;
// every coarser tier is folded from f1 with NO second decode (issue #1387).
export const WAVEFORM_TIERS = [1, 4, 16, 64, 256] as const;
export type WaveformTier = (typeof WAVEFORM_TIERS)[number];

// Key prefix for both the transient PCM object and the stored payloads, inside
// the core-managed bucket. A shared prefix keeps a leaked PCM object sweepable
// (the job applies no lifecycle of its own and removeJob does not delete
// objects — osc-scene-detect-ffmpeg-s3.ts:81-86).
export const WAVEFORM_KEY_PREFIX = 'waveform/';

// Payload schema version, so a reader can tell a re-generated payload from an
// older one written by a previous shape.
export const WAVEFORM_PAYLOAD_VERSION = 1;

// Frame rational used for an audio-only asset, which has no video stream to read
// a rate off (TechnicalMetadata.frameRate is absent for exactly that case —
// metadata-extractor.ts:188-192). Issue #1387 fixes this at 25/1.
export const AUDIO_ONLY_FRAME_RATIONAL: FrameRational = { num: 25, den: 1 };

// ---------------------------------------------------------------------------
// POLL BUDGET (ADR-027 D8 / D8.2), following the osc-scene-detect-ffmpeg-s3.ts
// precedent rather than the shared 5-minute default.
//
// Like scene detection, this step DECODES THE WHOLE FILE (it cannot seek: every
// frame's peak is the output), so DEFAULT_JOB_POLL_TIMEOUT_MS — sized for a
// seek/stream-copy job — is not a sensible ceiling: a 90-minute source would be
// abandoned at 5 minutes while the job was still running, and the PCM object
// would be left behind with no reader. And like scene detection the budget is
// paired with the presigned source URL's lifetime, because that URL is ffmpeg's
// `-i`: a budget that outlives the URL does not wait longer, it guarantees a
// mid-decode 403.
//
// The pairing is RESOLVED, not asserted in prose (D8.2): the ceiling is
// re-derived per call from the TTL this deployment is configured with
// (WAVEFORM_URL_TTL_SECONDS, src/pipeline/waveform.ts), and a configured budget
// above it is CLAMPED and warn-logged — not a startup failure, because the step
// is dispatched detached on every ingest and one env-var mistake must not fail
// the step for every asset. Same clamp-and-log reasoning, same 5/6 fraction, and
// the same default ratio (25 min of a 30 min TTL) as the scene detector.
// ---------------------------------------------------------------------------

// TTL of the presigned GET URL handed to the decode job, in seconds. It is
// ffmpeg's `-i` for the whole decode, so it is the ceiling the poll budget is
// resolved against (below). Same default and same degradation rule as
// sceneUrlTtlSeconds() (src/pipeline/scene-detector.ts:56-63).
export const DEFAULT_WAVEFORM_URL_TTL_SECONDS = 30 * 60; // 30 minutes
export const WAVEFORM_URL_TTL_ENV = 'WAVEFORM_URL_TTL_SECONDS';

export function waveformUrlTtlSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[WAVEFORM_URL_TTL_ENV];
  if (!raw) return DEFAULT_WAVEFORM_URL_TTL_SECONDS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_WAVEFORM_URL_TTL_SECONDS;
}

export const DEFAULT_WAVEFORM_POLL_BUDGET_MS = 25 * 60_000; // 25 minutes

// Env override for the per-stream poll budget, in SECONDS — the same unit as
// WAVEFORM_URL_TTL_SECONDS, which it must be configured against. Non-numeric or
// non-positive values fall back to the default.
export const WAVEFORM_POLL_BUDGET_ENV = 'WAVEFORM_POLL_BUDGET_SECONDS';

// Fraction of the presigned-GET lifetime the poll budget may occupy. 5/6 is the
// ratio the pair of defaults already expresses (25 min of a 30 min TTL), so
// deriving the ceiling from the configured TTL reproduces the chosen defaults
// exactly while leaving ~17% of the URL's life as headroom for queueing and
// image pull (SCENE_POLL_BUDGET_TTL_FRACTION, osc-scene-detect-ffmpeg-s3.ts:116).
export const WAVEFORM_POLL_BUDGET_TTL_FRACTION = 5 / 6;

export function waveformPollBudgetCeilingMs(ttlSeconds: number): number {
  return Math.floor(ttlSeconds * 1000 * WAVEFORM_POLL_BUDGET_TTL_FRACTION);
}

// The configured budget before it is checked against the TTL.
export function configuredWaveformPollBudgetMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[WAVEFORM_POLL_BUDGET_ENV];
  if (!raw) return DEFAULT_WAVEFORM_POLL_BUDGET_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed * 1000 : DEFAULT_WAVEFORM_POLL_BUDGET_MS;
}

export type WaveformPollBudget = {
  // The budget to actually pass to pollOscJobUntilDone.
  budgetMs: number;
  // What was configured before clamping (caller/env/default).
  requestedMs: number;
  // The TTL the ceiling was derived from, and the ceiling itself.
  ttlSeconds: number;
  ceilingMs: number;
  // True when the configured budget outlived the URL and was cut back.
  clamped: boolean;
};

export function resolveWaveformPollBudgetMs(
  ttlSeconds: number,
  requestedMs?: number,
  env: NodeJS.ProcessEnv = process.env
): WaveformPollBudget {
  const requested =
    typeof requestedMs === 'number' && Number.isFinite(requestedMs) && requestedMs > 0
      ? requestedMs
      : configuredWaveformPollBudgetMs(env);
  const ceilingMs = waveformPollBudgetCeilingMs(ttlSeconds);
  const clamped = requested > ceilingMs;
  return {
    budgetMs: clamped ? ceilingMs : requested,
    requestedMs: requested,
    ttlSeconds,
    ceilingMs,
    clamped
  };
}

// The operator-facing warning for a clamped budget. Separated from the runner so
// the message is assertable without running a job (scenePollBudgetWarning,
// osc-scene-detect-ffmpeg-s3.ts:184).
export function waveformPollBudgetWarning(budget: WaveformPollBudget): string {
  const below =
    budget.budgetMs < DEFAULT_JOB_POLL_TIMEOUT_MS
      ? ` The clamped budget is BELOW the shared ${DEFAULT_JOB_POLL_TIMEOUT_MS / 1000}s` +
        ` job-poll default, so the waveform decode now has less time than every other` +
        ` ephemeral job in this deployment.`
      : '';
  return (
    `[waveform] configured poll budget ${budget.requestedMs / 1000}s exceeds the ` +
    `presigned source URL's usable lifetime (WAVEFORM_URL_TTL_SECONDS=${budget.ttlSeconds}s, ` +
    `usable ceiling ${budget.ceilingMs / 1000}s); clamping to ${budget.budgetMs / 1000}s. ` +
    `A budget above the TTL cannot work: the URL is ffmpeg's input, so the job would ` +
    `fail mid-decode with a 403 instead of waiting longer. Raise WAVEFORM_URL_TTL_SECONDS ` +
    `together with ${WAVEFORM_POLL_BUDGET_ENV} if longer decodes are needed.${below}`
  );
}

// Lowest PCM sample rate we will ask ffmpeg to resample to. The analysis rate is
// always an exact integer multiple of the frame rational's numerator, so raising
// it never moves a bucket boundary — it only gives the resampler a sane target
// (a literal `-ar 25` would be a pathological low-pass).
export const MIN_ANALYSIS_RATE_HZ = 8000;

// Bytes per decoded sample: `-f s16le` is 16-bit little-endian, mono after
// `-ac 1`.
const BYTES_PER_SAMPLE = 2;
const FULL_SCALE = 32768;

// Hard cap on the transient PCM this process will hold for ONE stream, in bytes
// (PR #1410 review, non-blocking "in-memory PCM up to 864 MB for a 4h asset").
// The fold is a single pass over the whole stream, so the bytes cannot be
// streamed away under the current read-back shape — the honest mitigation is a
// bound. 256 MB of mono s16le at the worst-case 48 kHz analysis rate is ~46 min
// of audio and, at the common 8 kHz rate (any integer frame rational), ~4.6 h;
// past that the stream is DROPPED from the index with a warning rather than
// read into an OOM that would take the whole API process down with it. Override
// per deployment with `maxPcmBytes` on the job api.
export const WAVEFORM_MAX_PCM_BYTES = 256 * 1024 * 1024;

// The ONLY statuses that mean the job finished successfully. ALLOW-list, mirrored
// from osc-scene-detect-ffmpeg-s3.ts:201-204 / osc-clip.ts SUCCESS_STATUSES
// (issue #786: a failure DENY-list let every unknown terminal value pass).
const SUCCESS_STATUSES = new Set(['SuccessCriteriaMet', 'Complete']);

export type FrameRational = {
  num: number;
  den: number;
};

export class OscWaveformJobError extends OscJobError {
  constructor(message: string, jobLog: string) {
    super(message, jobLog);
    this.name = 'OscWaveformJobError';
  }
}

// Subset of the OSC SDK surface this runner needs, declared structurally so the
// real SDK functions satisfy it and tests pass lightweight fakes (mirrors
// OscSceneJobApi in osc-scene-detect-ffmpeg-s3.ts:216-255).
export type OscWaveformJobApi = {
  context: Context;
  createJob: typeof createJob;
  getJob: typeof getJob;
  getLogsForInstance: typeof getLogsForInstance;
  removeJob: typeof removeJob;
  // Object-store coordinates for the native S3 writer, passed in the job body
  // exactly as osc-clip.ts / osc-scene-detect-ffmpeg-s3.ts do. The PCM object is
  // written into the core-managed bucket, so no second credential is involved.
  s3Endpoint: string;
  s3AccessKey: string;
  s3SecretKey: string;
  s3Bucket: string;
  // Read the finished PCM object back with the core's own storage credentials.
  // Resolves undefined when the object is absent — a FAILURE for that stream,
  // never an empty waveform.
  readAudioObject: (objectKey: string) => Promise<Uint8Array | undefined>;
  // Best-effort delete of the transient PCM object once folded. Optional so a
  // deployment without delete rights still gets payloads.
  removeAudioObject?: (objectKey: string) => Promise<void>;
  // Write one (stream, tier) payload to the core-managed object store.
  putWaveformObject: (objectKey: string, body: Uint8Array, contentType: string) => Promise<void>;
  // Per-stream poll budget (ADR-027 D8). Defaults to the configured budget
  // (WAVEFORM_POLL_BUDGET_SECONDS, else DEFAULT_WAVEFORM_POLL_BUDGET_MS) and is,
  // in either case, clamped to the presigned-URL TTL by
  // resolveWaveformPollBudgetMs (D8.2) — a caller cannot opt out of the pairing.
  pollBudgetMs?: number;
  // The presigned-GET TTL the budget is checked against, in seconds. Defaults to
  // waveformUrlTtlSeconds(); a caller that presigns the source URL itself MUST
  // pass the same number it presigned with (src/pipeline/waveform.ts does).
  urlTtlSeconds?: number;
  // Hard cap on the transient PCM object this process will hold in memory, in
  // bytes. See WAVEFORM_MAX_PCM_BYTES: the fold needs the whole stream, so an
  // oversized source is REFUSED for that stream (one dropped index entry)
  // instead of being read into an OOM.
  maxPcmBytes?: number;
  keyPrefix?: string;
  logger?: {
    warn?(...a: unknown[]): void;
  };
};

export type WaveformTierEntry = {
  tier: WaveformTier;
  objectKey: string;
  // Number of buckets in this tier's payload.
  bucketCount: number;
};

// Index metadata for ONE probed audio stream (issue #1387). `index`, `codec`,
// `channels` and `sampleRateHz` are the probed tuple copied straight off
// `TechnicalMetadata.audioTracks[]` (AudioTrack, asset-repo.ts:344-349), so a
// re-probe that changes a stream refreshes the stored tuple.
export type WaveformStreamIndexEntry = {
  index: number;
  codec: string;
  channels: number;
  sampleRateHz: number;
  // Absent unless a caller supplies it: AudioTrack carries no channel-layout
  // field, and it is never derived from `channels`.
  channelLayout?: string;
  frameRational: FrameRational;
  // Decode rate actually used, and how many PCM samples make up one f1 bucket.
  analysisRateHz: number;
  samplesPerFrame: number;
  generatedAt: string;
  tiers: WaveformTierEntry[];
};

export type WaveformIndex = {
  assetId: string;
  streams: WaveformStreamIndexEntry[];
};

export type WaveformPayload = {
  version: number;
  assetId: string;
  streamIndex: number;
  tier: WaveformTier;
  // Buckets per second as an exact rational: f1 is `frameRational` itself, and
  // tier N divides the numerator-side rate by N (den is multiplied instead so the
  // value stays exact for a rational like 30000/1001).
  bucketsPerSecond: FrameRational;
  bucketCount: number;
  // Peak absolute amplitude per bucket, normalised to [0, 1].
  peaks: number[];
};

// Parse an ffprobe `r_frame_rate` / `avg_frame_rate` string ("25/1",
// "30000/1001", or a bare "25") into its EXACT rational. Returns undefined for
// anything unusable, so a caller falls back rather than storing a wrong rate.
export function parseFrameRational(value: string | undefined | null): FrameRational | undefined {
  if (value === undefined || value === null) return undefined;
  const [numerator, denominator = '1'] = String(value).trim().split('/');
  const num = Number(numerator);
  const den = Number(denominator);
  if (!Number.isFinite(num) || !Number.isFinite(den)) return undefined;
  if (num <= 0 || den <= 0) return undefined;
  if (!Number.isInteger(num) || !Number.isInteger(den)) {
    // A non-integer rational ("29.97/1") is still exactly representable by
    // scaling both sides; reuse the decimal path.
    return rationalFromDecimal(num / den);
  }
  return reduceRational(num, den);
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0 ? 1 : x;
}

function reduceRational(num: number, den: number): FrameRational {
  const g = gcd(num, den);
  return { num: num / g, den: den / g };
}

// Exact rational for a decimal frame rate. `TechnicalMetadata.frameRate` is
// rounded to 3 decimals by parseFrameRate (metadata-extractor.ts:140-142), so
// scaling by 1000 and reducing reproduces the STORED number exactly. It does not
// recover 30000/1001 from 29.97 — which is precisely why
// `resolveWaveformRational` prefers a caller-supplied raw `r_frame_rate`.
export function rationalFromDecimal(rate: number): FrameRational | undefined {
  if (!Number.isFinite(rate) || rate <= 0) return undefined;
  if (Number.isInteger(rate)) return { num: rate, den: 1 };
  return reduceRational(Math.round(rate * 1000), 1000);
}

// The rational f1 is built on, per issue #1387: the exact probed frame rate for
// a source with video, and 25/1 for an audio-only asset.
//
// `rawFrameRate` is the probe's own `r_frame_rate` string when the caller still
// has it (the exact rational); otherwise the stored, rounded
// `technicalMetadata.frameRate` is used.
export function resolveWaveformRational(
  technical: Pick<TechnicalMetadata, 'frameRate'> | null | undefined,
  rawFrameRate?: string
): FrameRational {
  return (
    parseFrameRational(rawFrameRate) ??
    (technical?.frameRate !== undefined ? rationalFromDecimal(technical.frameRate) : undefined) ??
    AUDIO_ONLY_FRAME_RATIONAL
  );
}

export type AnalysisRate = {
  // `-ar` value handed to ffmpeg.
  analysisRateHz: number;
  // PCM samples folded into one f1 bucket. Exact: analysisRateHz / samplesPerFrame
  // equals the frame rational by construction.
  samplesPerFrame: number;
};

// Pick a decode rate that is an exact integer multiple of the frame rational, so
// every f1 bucket spans a whole number of PCM samples and no bucket boundary is
// approximated.
//
// Taking `-ar = k*num` makes one f1 bucket exactly `k*den` samples
// (k*num samples/s divided by num/den buckets/s), for ANY integer k >= 1. k is
// therefore the smallest integer with k*num >= MIN_ANALYSIS_RATE_HZ — note the
// bound is on the NUMERATOR, not on frames per second: for 30000/1001 the
// numerator already clears the floor at k=1, and scaling by frames per second
// instead would ask ffmpeg for a needless 8.01 MHz.
//   25/1       -> k=320 -> 8000 Hz,  320 samples per frame
//   30000/1001 -> k=1   -> 30000 Hz, 1001 samples per frame (exactly 29.97 fps)
export function waveformAnalysisRate(rational: FrameRational): AnalysisRate {
  const k = Math.max(1, Math.ceil(MIN_ANALYSIS_RATE_HZ / rational.num));
  return { analysisRateHz: k * rational.num, samplesPerFrame: k * rational.den };
}

// A unique, OSC-valid ephemeral job name: lowercase alphanumeric, bounded
// length. Same rule as sceneDetectJobName (osc-scene-detect-ffmpeg-s3.ts:260-264)
// / clipJobName / probeJobName.
export function waveformJobName(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  const ts = Date.now().toString(36).slice(-6);
  return `wave${ts}${rand}`.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40);
}

// Key for one job's transient PCM object. The `.s16le` extension is not
// cosmetic: the service's uploader matches the staged file by the destination's
// basename (contract symbol `rewriteCmdString output substitution`, upstream
// src/ffmpeg.ts:171-190), so muxer output and destination must agree.
export function waveformPcmObjectKey(
  jobName: string,
  prefix: string = WAVEFORM_KEY_PREFIX
): string {
  return `${prefix}pcm/${jobName}.s16le`;
}

// Asset ids this module is willing to put in an object key (PR #1410 review,
// non-blocking "unvalidated assetId in object keys"). Ids are repository-minted
// UUIDs, but this module builds a key by string concatenation, so an id
// containing `/` or `..` would silently write OUTSIDE the waveform prefix —
// past the prefix the orphan sweep and the per-asset delete both scan. Rejected
// loudly at key-build time instead: a caller handing in a malformed id gets one
// dropped stream, not a payload in another asset's namespace.
const SAFE_ASSET_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export class WaveformKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WaveformKeyError';
  }
}

export function assertKeySafeAssetId(assetId: string): string {
  if (!SAFE_ASSET_ID.test(assetId) || assetId.includes('..')) {
    throw new WaveformKeyError(
      `asset id ${JSON.stringify(assetId)} is not usable as an object-key segment`
    );
  }
  return assetId;
}

// Deterministic key for one stored (stream, tier) payload. Deterministic so a
// re-run (re-probe, retry, resumed ingest) OVERWRITES rather than accumulating —
// the step is idempotent per asset.
export function waveformPayloadObjectKey(
  assetId: string,
  streamIndex: number,
  tier: WaveformTier,
  prefix: string = WAVEFORM_KEY_PREFIX
): string {
  return `${prefix}${assertKeySafeAssetId(assetId)}/stream-${streamIndex}/f${tier}.json`;
}

// Deterministic key for the per-asset index (issue #1387, "store index metadata
// per stream"). One object per asset, overwritten on every run, so a re-probe
// REPLACES the stored tuple rather than appending a second index.
export function waveformIndexObjectKey(
  assetId: string,
  prefix: string = WAVEFORM_KEY_PREFIX
): string {
  return `${prefix}${assertKeySafeAssetId(assetId)}/index.json`;
}

// `s3://bucket/key` destination for the native S3 writer. Same form as
// sceneCutDestinationUri (osc-scene-detect-ffmpeg-s3.ts:276-278).
export function waveformDestinationUri(bucket: string, objectKey: string): string {
  return `s3://${bucket}/${objectKey}`;
}

// The ffmpeg command line for ONE audio stream's decode pass:
//
//   -y -i <source> -vn -map 0:<index> -ac 1 -ar <rate> -f s16le <dest>
//
// `-vn` drops video, `-map 0:<index>` selects exactly the probed ffprobe stream
// index (AudioTrack.index, asset-repo.ts:345) so a multi-language container is
// measured per track, `-ac 1` downmixes to one channel and `-ar` resamples to the
// exact multiple of the frame rational. ONE input and ONE output, the only shape
// eyevinn-ffmpeg-s3 supports (contract symbol `rewriteCmdString output
// detection`, upstream src/ffmpeg.ts:90-99; see also osc-thumbnail.ts:63-82).
export function waveformDecodeCmdLine(
  sourceUrl: string,
  streamIndex: number,
  analysisRateHz: number,
  destination: string
): string {
  return (
    `-y -i "${sourceUrl}" -vn -map 0:${streamIndex} -ac 1 ` +
    `-ar ${analysisRateHz} -f s16le "${destination}"`
  );
}

export class WaveformDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WaveformDecodeError';
  }
}

// Fold raw mono s16le PCM into the f1 peak series: one bucket per
// `samplesPerFrame` samples, value = max |sample| / 32768 in [0, 1]. A trailing
// partial bucket is kept (it is real audio), so the series covers the whole
// stream.
//
// THROWS on an odd byte length — a 16-bit stream cannot have a half sample, so
// that is the signature of a truncated object and must not be folded into a
// payload that reads as complete.
export function foldPcmToF1(pcm: Uint8Array, samplesPerFrame: number): number[] {
  if (!Number.isInteger(samplesPerFrame) || samplesPerFrame <= 0) {
    throw new WaveformDecodeError(`samplesPerFrame must be a positive integer, got ${samplesPerFrame}`);
  }
  if (pcm.byteLength % BYTES_PER_SAMPLE !== 0) {
    throw new WaveformDecodeError(
      `PCM object has ${pcm.byteLength} bytes, not a whole number of 16-bit samples (truncated)`
    );
  }
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const sampleCount = pcm.byteLength / BYTES_PER_SAMPLE;
  const peaks: number[] = [];
  for (let start = 0; start < sampleCount; start += samplesPerFrame) {
    const end = Math.min(start + samplesPerFrame, sampleCount);
    let peak = 0;
    for (let i = start; i < end; i += 1) {
      const magnitude = Math.abs(view.getInt16(i * BYTES_PER_SAMPLE, true));
      if (magnitude > peak) peak = magnitude;
    }
    peaks.push(Math.min(1, peak / FULL_SCALE));
  }
  return peaks;
}

// Fold an f1 series down to a coarser tier: peak over each group of `tier`
// buckets. No second decode — issue #1387's "fold f4, f16, f64 and f256 from f1".
export function foldTier(f1: number[], tier: WaveformTier): number[] {
  if (tier === 1) return [...f1];
  const out: number[] = [];
  for (let start = 0; start < f1.length; start += tier) {
    const end = Math.min(start + tier, f1.length);
    let peak = 0;
    for (let i = start; i < end; i += 1) {
      const v = f1[i] ?? 0;
      if (v > peak) peak = v;
    }
    out.push(peak);
  }
  return out;
}

// Buckets per second for a tier, kept exact: tier N multiplies the DENOMINATOR
// so 30000/1001 at f4 is 30000/4004, not a rounded 7.4925.
export function tierBucketsPerSecond(rational: FrameRational, tier: WaveformTier): FrameRational {
  return reduceRational(rational.num, rational.den * tier);
}

export function buildWaveformPayload(
  assetId: string,
  streamIndex: number,
  tier: WaveformTier,
  rational: FrameRational,
  peaks: number[]
): WaveformPayload {
  return {
    version: WAVEFORM_PAYLOAD_VERSION,
    assetId,
    streamIndex,
    tier,
    bucketsPerSecond: tierBucketsPerSecond(rational, tier),
    bucketCount: peaks.length,
    peaks
  };
}

export type WaveformStepParams = {
  assetId: string;
  // Presigned GET URL (or `s3://bucket/key` for an external backend) handed to
  // ffmpeg as `-i`, exactly as the scene detector receives it.
  sourceUrl: string;
  // The PROBED technical metadata — `audioTracks` here is
  // TechnicalMetadata.audioTracks (AudioTrack[], asset-repo.ts:344-349), NOT the
  // editorial `asset.audioTracks` (AssetAudioTrack[], asset-repo.ts:785).
  technical: TechnicalMetadata | null | undefined;
  // The probe's raw `r_frame_rate` string, when the caller still holds it. Gives
  // the EXACT rational; omitted, the stored rounded `frameRate` is used.
  rawFrameRate?: string;
  // Optional per-stream channel layout, keyed by ffprobe stream index. AudioTrack
  // has no layout field, so the index records a layout only when supplied.
  channelLayouts?: Record<number, string | undefined>;
  // Injectable clock for `generatedAt`.
  now?: () => string;
  // Injectable env for the feature flag.
  env?: NodeJS.ProcessEnv;
};

// Run the waveform step for ONE asset.
//
// Returns the index that should REPLACE any stored index for this asset:
//   - flag off            -> `{ assetId, streams: [] }`, and no OSC job is created
//   - no probed audio     -> `{ assetId, streams: [] }`, and no OSC job is created
//   - otherwise           -> one entry per stream that completed
//
// Never throws: a per-stream failure drops that stream from the index and leaves
// the rest intact, so the step is safe to dispatch detached from ingest.
export async function runWaveformStep(
  params: WaveformStepParams,
  api: OscWaveformJobApi
): Promise<WaveformIndex> {
  const index: WaveformIndex = { assetId: params.assetId, streams: [] };
  if (!waveformEnabled(params.env ?? process.env)) return index;

  // The PROBED tracks (asset-repo.ts:344-349). An asset with no audio stream
  // produces nothing and does not error (issue #1387).
  const tracks: AudioTrack[] = params.technical?.audioTracks ?? [];
  if (tracks.length === 0) return index;

  const rational = resolveWaveformRational(params.technical, params.rawFrameRate);
  const { analysisRateHz, samplesPerFrame } = waveformAnalysisRate(rational);
  const nowIso = params.now ?? (() => new Date().toISOString());

  for (const track of tracks) {
    try {
      const f1 = await decodeOneStream(params, api, track, analysisRateHz, samplesPerFrame);
      const tiers: WaveformTierEntry[] = [];
      for (const tier of WAVEFORM_TIERS) {
        const peaks = foldTier(f1, tier);
        const payload = buildWaveformPayload(params.assetId, track.index, tier, rational, peaks);
        const objectKey = waveformPayloadObjectKey(
          params.assetId,
          track.index,
          tier,
          api.keyPrefix ?? WAVEFORM_KEY_PREFIX
        );
        const body = new TextEncoder().encode(JSON.stringify(payload));
        await api.putWaveformObject(objectKey, body, 'application/json');
        tiers.push({ tier, objectKey, bucketCount: peaks.length });
      }
      const layout = params.channelLayouts?.[track.index];
      index.streams.push({
        // The probed tuple, copied verbatim so a re-probe refreshes it.
        index: track.index,
        codec: track.codec,
        channels: track.channels,
        sampleRateHz: track.sampleRateHz,
        ...(layout !== undefined ? { channelLayout: layout } : {}),
        frameRational: rational,
        analysisRateHz,
        samplesPerFrame,
        generatedAt: nowIso(),
        tiers
      });
    } catch (err) {
      const warn = api.logger?.warn ?? console.warn;
      warn(
        `[waveform] asset ${params.assetId} stream ${track.index}: ` +
          `${err instanceof Error ? err.message : String(err)}`
      );
      // Per-stream failure: no index entry, other streams continue.
    }
  }

  return index;
}

// ---------------------------------------------------------------------------
// FACTORY + the shape the ingest caller injects.
//
// The credentials half of OscWaveformJobApi (OSC context, SDK functions, the
// stack's object-store endpoint/bucket) is resolved ONCE per request from the
// stack record, exactly like the thumbnail / re-wrap / clip runners
// (`runnerFactory`, src/pipeline/runner-option.ts). The object-IO half is
// supplied per call by the orchestrator (src/pipeline/waveform.ts), which holds
// the WorkspaceStorage handle for the asset's stack. Splitting them keeps the
// two things that are resolved at different times from being resolved together.
// ---------------------------------------------------------------------------

export type WaveformObjectIo = Pick<
  OscWaveformJobApi,
  'readAudioObject' | 'putWaveformObject'
> &
  Partial<
    Pick<
      OscWaveformJobApi,
      'removeAudioObject' | 'urlTtlSeconds' | 'maxPcmBytes' | 'keyPrefix' | 'logger'
    >
  >;

export type WaveformStepRunner = (
  params: WaveformStepParams,
  io: WaveformObjectIo
) => Promise<WaveformIndex>;

export type OscWaveformStepConfig = Pick<
  OscWaveformJobApi,
  | 'context'
  | 'createJob'
  | 'getJob'
  | 'getLogsForInstance'
  | 'removeJob'
  | 's3Endpoint'
  | 's3AccessKey'
  | 's3SecretKey'
  | 's3Bucket'
> &
  Partial<Pick<OscWaveformJobApi, 'pollBudgetMs' | 'keyPrefix'>>;

export function makeOscWaveformStep(cfg: OscWaveformStepConfig): WaveformStepRunner {
  return (params, io) => runWaveformStep(params, { ...cfg, ...io });
}

// One ephemeral eyevinn-ffmpeg-s3 job: create -> poll to a terminal status ->
// read the PCM object back -> fold -> delete the object. The job itself is
// removed before the read-back, exactly as makeFfmpegS3SceneDetector does
// (osc-scene-detect-ffmpeg-s3.ts:405-450), and the log is captured BEFORE
// removal because it is only fetchable while the instance exists.
async function decodeOneStream(
  params: WaveformStepParams,
  api: OscWaveformJobApi,
  track: AudioTrack,
  analysisRateHz: number,
  samplesPerFrame: number
): Promise<number[]> {
  const sat = await api.context.getServiceAccessToken(FFPROBE_SERVICE_ID);
  const name = waveformJobName();
  const pcmKey = waveformPcmObjectKey(name, api.keyPrefix ?? WAVEFORM_KEY_PREFIX);
  const destination = waveformDestinationUri(api.s3Bucket, pcmKey);

  await api.createJob(api.context, FFPROBE_SERVICE_ID, sat, {
    name,
    cmdLineArgs: waveformDecodeCmdLine(params.sourceUrl, track.index, analysisRateHz, destination),
    awsAccessKeyId: api.s3AccessKey,
    awsSecretAccessKey: api.s3SecretKey,
    s3EndpointUrl: api.s3Endpoint
  });

  // ADR-027 D8.2: the wait budget is resolved against the TTL this deployment
  // presigns with, and a budget that outlived the URL is clamped + warn-logged
  // once per decode (the step is detached, so this log line is the only notice).
  const budget = resolveWaveformPollBudgetMs(
    api.urlTtlSeconds ?? waveformUrlTtlSeconds(),
    api.pollBudgetMs
  );
  if (budget.clamped) {
    (api.logger?.warn ?? console.warn)(waveformPollBudgetWarning(budget));
  }

  let failure: string | undefined;
  try {
    const status = await pollOscJobUntilDone(api, FFPROBE_SERVICE_ID, name, sat, {
      timeoutMs: budget.budgetMs
    });
    if (!SUCCESS_STATUSES.has(status)) {
      failure = `OSC waveform job "${name}" ended with non-success status "${status}"`;
    }
  } catch (err) {
    failure = `OSC waveform job "${name}" did not complete: ${
      err instanceof Error ? err.message : String(err)
    }`;
  }

  // captureJobLogs redacts presigned query strings before retaining them — the
  // ffmpeg-s3 job log echoes the signed input URL in full.
  const logs = failure ? await captureJobLogs(api, FFPROBE_SERVICE_ID, name, sat) : '';

  try {
    await api.removeJob(api.context, FFPROBE_SERVICE_ID, name, sat);
  } catch {
    // ignore cleanup failure
  }

  const cleanup = async (): Promise<void> => {
    if (!api.removeAudioObject) return;
    try {
      await api.removeAudioObject(pcmKey);
    } catch {
      // ignore cleanup failure
    }
  };

  if (failure) {
    await cleanup();
    throw new OscWaveformJobError(failure, logs);
  }

  const pcm = await api.readAudioObject(pcmKey);
  if (pcm === undefined) {
    await cleanup();
    throw new Error(
      `OSC waveform job "${name}" reported success but its PCM object "${pcmKey}" is missing`
    );
  }

  const maxPcmBytes = api.maxPcmBytes ?? WAVEFORM_MAX_PCM_BYTES;
  if (pcm.byteLength > maxPcmBytes) {
    await cleanup();
    throw new WaveformDecodeError(
      `OSC waveform job "${name}" produced ${pcm.byteLength} bytes of PCM, above the ` +
        `${maxPcmBytes}-byte in-memory fold cap; dropping this stream rather than ` +
        `buffering it (raise maxPcmBytes only on a deployment sized for it)`
    );
  }

  try {
    const f1 = foldPcmToF1(pcm, samplesPerFrame);
    await cleanup();
    return f1;
  } catch (err) {
    await cleanup();
    throw new Error(
      `OSC waveform job "${name}" produced an unreadable PCM object "${pcmKey}": ` +
        `${err instanceof Error ? err.message : String(err)}`
    );
  }
}
