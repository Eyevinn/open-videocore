// Timeline strip job orchestration (issue #1391, decomposed from #1385).
//
// WHAT IT DOES. Given a stored source object and its frame rate / frame count,
// it plans the nested tier ladder (#1390's planner), extracts the UNION of every
// tier's frames in ONE decode pass of the source, tiles that union into sprite
// sheets per tier, stores the sheets and the serialised manifest under the
// asset's strip prefix, and records the run as a `strip` job whose
// `sourceDecodePasses` is 1 — #1385 acceptance criterion 1 ("the job record
// shows one decode, not one per batch"). That count is a MEASUREMENT, not a
// constant: a run that fails before the decode pass is dispatched records 0,
// because it decoded nothing (StripFramePackHooks below).
//
// OFF BY DEFAULT. Everything here is gated on `STRIP_JOBS_ENABLED` (default
// off, same `=== 'true'` convention as `THUMBNAIL_MULTI_SIZE`
// (src/pipeline/thumbnail.ts:63) and `WATCH_FOLDER_ENABLED`
// (src/pipeline/watch-folder.ts)). With the flag off, runStripJob() returns a
// no-op result BEFORE it creates a job record, presigns anything, writes any
// object or dispatches any OSC job — see the early return in runStripJob.
// Nothing in this file is imported by the ingest path or by
// `POST /api/v1/assets/:id/thumbnails` at all, so both behave exactly as they do
// at `00c13c8`; wiring them to this job (still behind the flag) is #1393, and
// the strip read routes are #1392.
//
// SEPARATION OF CONCERNS. This module holds the orchestration and the
// storage/verification rules; the OSC specifics (job body, ffmpeg command lines,
// polling) live in osc-strip-extract.ts behind the `StripExtractor` port, so
// this file is testable without OSC — the same split thumbnail.ts /
// osc-thumbnail.ts use.
//
// VERIFY, THEN RECORD (the #332 rule). A manifest that names a sheet object
// which was never written is the exact failure #332 fixed for `thumbnails[]`: a
// listed key that 404/500s on read. So every sheet is `statObject`-verified
// after its job, and the manifest object is written ONLY when every planned
// sheet is confirmed present. A partial run leaves the sheets it did write (the
// keys are deterministic, so a re-run overwrites them in place) but publishes no
// manifest, and the job record settles `failed` naming what is missing.
//
// IDEMPOTENT AND RE-RUNNABLE. Every object key is a pure function of
// (assetId, tier spacing, sheet index) — stripSheetObjectKey /
// stripManifestObjectKey, src/pipeline/strip-ladder.ts:202-213 — so re-running
// for the same asset overwrites the same objects rather than orphaning a second
// set. The intermediate frame pack is removed in a `finally`: the ffmpeg-s3 job
// applies no lifecycle of its own and platform job removal does NOT delete
// objects (docs/contracts/eyevinn-ffmpeg-s3-job-and-logs.json,
// `liveRun.findings` "Object location").
//
// CONTRACT SOURCES (CLAUDE.md rule 7):
//   - OSC `eyevinn-ffmpeg-s3` job body + the one-output-per-job limit that
//     dictates the pack/sheet split: cited in full at the top of
//     osc-strip-extract.ts (live catalog `mysubscriptions` entry fetched
//     2026-12-13 + the pinned upstream contract).
//   - Planner and manifest model: src/pipeline/strip-ladder.ts —
//     `planStripLadder`, `StripManifest`, `StripTier`, `StripSheet`,
//     `stripSourceFrames`, `stripSheetObjectKey`, `stripManifestObjectKey`
//     (#1390, merged).
//   - Job record: src/data/job-repo.ts — `JOB_TYPES` (now including 'strip'),
//     `CreateJobInput.type/assetId/outputPrefix`, `UpdateJobInput.status/error`,
//     and `sourceDecodePasses` on `Job` + `UpdateJobInput`.
//   - Storage: src/data/storage.ts `WorkspaceStorage` — `presignedGet`
//     (:142), `statObject` (:146, returns undefined for a missing key),
//     `putStream` (:281) and `removeObject` (:158). Only these four are used,
//     and they are declared structurally below so tests pass fakes.

import { Readable } from 'node:stream';
import type { JobRepository } from '../data/job-repo.js';
import {
  planStripLadder,
  stripManifestObjectKey,
  stripSourceFrames,
  type StripLadderInput,
  type StripManifest
} from './strip-ladder.js';

// ---------------------------------------------------------------------------
// Flag
// ---------------------------------------------------------------------------

export const STRIP_JOBS_ENABLED_ENV = 'STRIP_JOBS_ENABLED';

// Per-deployment on/off switch (#1385 acceptance criterion 4, #1391). OFF
// unless the env var is exactly the string 'true', which is the convention every
// other feature flag in this codebase uses.
export function stripJobsEnabled(): boolean {
  return process.env[STRIP_JOBS_ENABLED_ENV] === 'true';
}

// TTL for the presigned source GET handed to the decode pass. The URL is
// ffmpeg's `-i` for the WHOLE decode, so it must outlive the pack job's poll
// budget (DEFAULT_STRIP_PACK_POLL_BUDGET_MS = 25 min in osc-strip-extract.ts) —
// the ADR-027 D8.2 pairing. 30 minutes, matching DEFAULT_SCENE_URL_TTL_SECONDS,
// the other whole-file decode in this codebase.
export const DEFAULT_STRIP_URL_TTL_SECONDS = 30 * 60;

export function stripUrlTtlSeconds(): number {
  const raw = process.env['STRIP_URL_TTL_SECONDS'];
  if (!raw) return DEFAULT_STRIP_URL_TTL_SECONDS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_STRIP_URL_TTL_SECONDS;
}

// mjpeg `-q:v` for the pack frames (2 = best, 31 = worst). The pack is an
// intermediate that the sheets are re-encoded from, so it is kept near-lossless
// to avoid stacking two generations of visible artefacts on a 160x90 tile.
export const STRIP_PACK_QUALITY = 2;

// ---------------------------------------------------------------------------
// Extraction plan (the ports the OSC runner implements)
// ---------------------------------------------------------------------------

// The single intermediate object the ONE decode pass writes: every frame the
// manifest needs, already at tile size, in source order.
export type StripFramePackTarget = {
  objectKey: string;
  // Keep every Nth frame of the source, by frame index. This is the manifest's
  // `baseSpacingFrames` (S0): because the ladder nests, tier 0's frame list is
  // the union of every tier's frames (stripSourceFrames).
  selectEveryFrames: number;
  tileWidth: number;
  tileHeight: number;
  quality: number;
};

// One sprite sheet to tile OUT OF THE FRAME PACK (no source decode). The three
// pack-index fields are the whole reason a second decode is unnecessary:
// pack frame `p` is source frame `p * baseSpacingFrames`, so tile `i` of a tier
// with multiplier `m` is pack frame `i * m`.
export type StripSheetTarget = {
  // Where this sheet sits in the manifest, so a failure can be attributed.
  tierIndex: number;
  sheetIndex: number;
  // Frame spacing of the tier, used in the object key (stripSheetObjectKey).
  spacingFrames: number;
  objectKey: string;
  // Occupied grid of THIS sheet (short on a tier's last sheet) — copied from
  // `StripSheet.columns`/`rows` so the tiled image matches the manifest.
  columns: number;
  rows: number;
  tileCount: number;
  // Take every `packStride`-th pack frame (the tier's multiplier) between
  // `firstPackIndex` and `lastPackIndex` inclusive.
  packStride: number;
  firstPackIndex: number;
  lastPackIndex: number;
};

// Progress signals the frame-pack extraction reports back to the orchestrator.
//
// WHY THIS EXISTS: `sourceDecodePasses` on the job record is a MEASUREMENT (the
// field #1385 acceptance criterion 1 is read from), so it may only count a pass
// that actually happened. An extraction can fail before the service has been
// asked to decode anything at all — a credential/token failure, a create-job
// rejection, a transport error on dispatch — and such a run decoded the source
// zero times. The extractor therefore tells the orchestrator when the decode has
// been DISPATCHED to the service, and only from that point is a pass counted.
export type StripFramePackHooks = {
  // Called exactly once, by the extractor, as soon as the frame-pack job has
  // been accepted by the service (createJob returned). Everything after that
  // point — polling, a non-success terminal status, a missing output object —
  // happens to a job that was dispatched, so it still counts as one source
  // decode pass attempt. Anything that throws BEFORE this fires counts as zero.
  onDispatched?: () => void;
};

// The OSC-facing port. TWO operations, and the split between them is the
// single-decode property itself: `extractFramePack` is the ONLY one that reads
// the asset's source object; `tileSheet` reads the pack that call produced.
export type StripExtractor = {
  extractFramePack: (
    sourceUrl: string,
    pack: StripFramePackTarget,
    hooks?: StripFramePackHooks
  ) => Promise<void>;
  tileSheet: (packObjectKey: string, sheet: StripSheetTarget) => Promise<void>;
};

// Object key of the intermediate frame pack. Lives under the asset's own strip
// prefix so a leaked intermediate is swept with the rest of the asset's objects,
// and is deterministic so a re-run reuses (overwrites) it rather than leaving a
// second copy behind. `.mkv` is not cosmetic: the service's uploader matches the
// staged file by the destination's BASENAME (upstream src/ffmpeg.ts:337-345), so
// the muxer's output name and the destination must agree.
export function stripFramePackObjectKey(assetId: string): string {
  return `thumbnails/${assetId}/strip/pack.mkv`;
}

// Derive the extraction plan from a manifest: one frame pack plus one target per
// sheet of every tier. Pure — no I/O, no clock — so the pack/sheet arithmetic is
// assertable without running anything.
export function planStripExtraction(manifest: StripManifest): {
  pack: StripFramePackTarget;
  sheets: StripSheetTarget[];
} {
  const tileWidth = manifest.tiers[0]?.tileWidth ?? 0;
  const tileHeight = manifest.tiers[0]?.tileHeight ?? 0;

  const pack: StripFramePackTarget = {
    objectKey: stripFramePackObjectKey(manifest.assetId),
    selectEveryFrames: manifest.baseSpacingFrames,
    tileWidth,
    tileHeight,
    quality: STRIP_PACK_QUALITY
  };

  const sheets: StripSheetTarget[] = [];
  for (const tier of manifest.tiers) {
    for (const sheet of tier.sheets) {
      // Tile indices covered by this sheet, from the manifest's own tiles —
      // never recomputed from a sheet size, so a short last sheet needs no
      // special case here.
      const tiles = tier.tiles.filter((t) => t.sheetIndex === sheet.index);
      if (tiles.length === 0) continue;
      const firstTile = tiles[0]!;
      const lastTile = tiles[tiles.length - 1]!;
      sheets.push({
        tierIndex: tier.index,
        sheetIndex: sheet.index,
        spacingFrames: tier.spacingFrames,
        objectKey: sheet.objectKey,
        columns: sheet.columns,
        rows: sheet.rows,
        tileCount: sheet.tileCount,
        // The tier's multiplier IS its stride through the pack, because the pack
        // holds every tier-0 frame and every multiplier divides the next
        // (#1390's nesting invariant).
        packStride: tier.multiplier,
        firstPackIndex: firstTile.index * tier.multiplier,
        lastPackIndex: lastTile.index * tier.multiplier
      });
    }
  }

  return { pack, sheets };
}

// ---------------------------------------------------------------------------
// Job
// ---------------------------------------------------------------------------

// The subset of WorkspaceStorage (src/data/storage.ts) this job uses.
export type StripJobStorage = {
  presignedGet: (objectKey: string, expirySeconds?: number) => Promise<string>;
  statObject: (objectKey: string) => Promise<{ size: number; etag: string } | undefined>;
  putStream: (
    objectKey: string,
    source: Readable,
    opts: { maxBytes: number; totalBytes?: number }
  ) => Promise<{ etag: string; bytesTransferred: number }>;
  removeObject: (objectKey: string) => Promise<void>;
};

export type RunStripJobParams = {
  assetId: string;
  // Source object key of the asset's video (the thing decoded once).
  objectKey: string;
  // Frame rate and frame count of the source's primary video stream, from
  // technical metadata (`TechnicalMetadata.frameRate`, src/data/asset-repo.ts
  // :384). The planner validates them.
  frameRate: number;
  frameCount: number;
  // Optional ladder / geometry overrides, passed straight to planStripLadder.
  ladder?: Pick<
    StripLadderInput,
    'multipliers' | 'baseSpacingFrames' | 'tileWidth' | 'tileHeight' | 'columns' | 'rows'
  >;
};

export type RunStripJobDeps = {
  jobs: JobRepository;
  storage: StripJobStorage;
  extractor: StripExtractor;
  // Injectable for tests; defaults to the env flag. When false (the DEFAULT)
  // runStripJob does nothing at all.
  enabled?: boolean;
  // Injectable for tests; defaults to the env-derived TTL.
  ttlSeconds?: number;
};

export type StripJobResult =
  | {
      // The flag-off no-op. No job record, no object, no OSC call.
      ran: false;
      reason: 'disabled';
    }
  | {
      ran: true;
      jobId: string;
      status: 'done' | 'failed';
      // How many times THIS run decoded the source. 1 once the decode pass has
      // been dispatched — and never more than 1 however many tiers and sheets
      // the ladder has, because the union of every tier's frames comes out of
      // that single pass and the per-sheet tiling jobs read the intermediate
      // pack instead. 0 for a run that failed before the pass was dispatched
      // (or that had no tiles to extract at all), which decoded nothing.
      sourceDecodePasses: number;
      manifest: StripManifest;
      // Written only when every planned sheet was confirmed in storage.
      manifestObjectKey?: string;
      // Sheet keys confirmed present after tiling, and those that are not.
      storedSheetKeys: string[];
      missingSheetKeys: string[];
      error?: string;
    };

// How many bytes the serialised manifest may occupy. putStream requires a cap;
// an hour-long asset's tier 0 is ~7k tiles, roughly 1 MB of JSON, so 64 MB is
// headroom for any ladder a deployment can configure rather than a tuning knob.
const MANIFEST_MAX_BYTES = 64 * 1024 * 1024;

// Run one strip job to completion.
//
// ORDER MATTERS: the flag is checked FIRST, before the job record exists and
// before anything is presigned, written or dispatched. That is what makes the
// flag-off path a true no-op rather than "a job that does nothing".
export async function runStripJob(
  params: RunStripJobParams,
  deps: RunStripJobDeps
): Promise<StripJobResult> {
  const enabled = deps.enabled ?? stripJobsEnabled();
  if (!enabled) return { ran: false, reason: 'disabled' };

  const { assetId, objectKey } = params;

  // Plan first: a bad frame rate / frame count throws StripLadderError out of
  // here with no job record created and nothing written, which is the same
  // "reject before any side effect" shape the planner was written for.
  const manifest = planStripLadder({
    assetId,
    frameRate: params.frameRate,
    frameCount: params.frameCount,
    ...(params.ladder ?? {})
  });
  const { pack, sheets } = planStripExtraction(manifest);

  const job = await deps.jobs.create({
    type: 'strip',
    assetId,
    // The strip prefix every object of this run is written under, so an operator
    // can go from the job record to the produced objects (the same role
    // `outputPrefix` plays for transcode/package jobs).
    outputPrefix: `thumbnails/${assetId}/strip/`
  });
  await deps.jobs.update(job.id, { status: 'running' });

  const settleFailed = async (error: string, decodes: number): Promise<StripJobResult> => {
    await deps.jobs.update(job.id, { status: 'failed', error, sourceDecodePasses: decodes });
    return {
      ran: true,
      jobId: job.id,
      status: 'failed',
      sourceDecodePasses: decodes,
      manifest,
      storedSheetKeys: [],
      missingSheetKeys: sheets.map((s) => s.objectKey),
      error
    };
  };

  // Nothing to extract (frameCount 0): no decode, no sheets. Settled `failed`
  // rather than `done` because a strip with no tiles is not a usable artefact,
  // and NO manifest is published for it.
  if (sheets.length === 0) {
    return settleFailed(
      `strip job for asset "${assetId}" has no tiles to extract ` +
        `(frameCount ${manifest.frameCount})`,
      0
    );
  }

  const sourceUrl = await deps.storage.presignedGet(objectKey, deps.ttlSeconds ?? stripUrlTtlSeconds());

  // ---- THE SINGLE DECODE PASS -------------------------------------------
  // One job over the source, writing every frame the manifest needs into the
  // intermediate pack. `stripSourceFrames(manifest)` is the frame list this pass
  // is expected to produce; it is computed here (cheap, pure) so the count can
  // be reported and asserted, and so the pack's `selectEveryFrames` can never
  // silently disagree with the manifest it came from.
  const unionFrames = stripSourceFrames(manifest);
  // Counts a pass only once the extraction reports the decode DISPATCHED (see
  // StripFramePackHooks). A run that fails earlier than that — auth, createJob,
  // transport — never asked the service to decode anything and must report 0,
  // not 1: this number is the #1385 AC1 measurement, and a measurement that
  // counts passes that did not happen is worse than no measurement.
  let sourceDecodePasses = 0;
  try {
    await deps.extractor.extractFramePack(sourceUrl, pack, {
      onDispatched: () => {
        sourceDecodePasses = 1;
      }
    });
    // Belt and braces: a success means the pack job ran, so the pass is counted
    // even if an extractor implementation reports no dispatch signal. Still once
    // and only once — there is no code path in this function that calls
    // extractFramePack twice.
    sourceDecodePasses = 1;
  } catch (err) {
    // `sourceDecodePasses` is whatever the dispatch signal left it as: 1 for a
    // dispatched pass that then failed (non-success status, timeout, no output),
    // 0 for a failure before dispatch.
    return settleFailed(
      `strip decode pass ${sourceDecodePasses === 1 ? 'failed' : 'could not be dispatched'} ` +
        `for asset "${assetId}" (${unionFrames.length} frames requested): ${
          err instanceof Error ? err.message : String(err)
        }`,
      sourceDecodePasses
    );
  }

  // Record the decode on the job record as soon as it is known, so a crash
  // during tiling still leaves the single-decode fact durable.
  await deps.jobs.update(job.id, { sourceDecodePasses });

  // The pack is the input of every tiling job below; a missing object means
  // ffmpeg reported success without writing (the #786 failure mode: the
  // container exits 0 even when ffmpeg failed, so "status says success" is not
  // proof of output — only the object is).
  const cleanupPack = async (): Promise<void> => {
    try {
      await deps.storage.removeObject(pack.objectKey);
    } catch {
      // Best-effort: a leaked intermediate is sweepable under the asset's own
      // strip prefix and must not mask the run's real outcome.
    }
  };

  try {
    const packStat = await deps.storage.statObject(pack.objectKey);
    if (!packStat || packStat.size === 0) {
      return settleFailed(
        `strip decode pass for asset "${assetId}" reported success but its frame ` +
          `pack "${pack.objectKey}" is ${packStat ? 'empty' : 'missing'}`,
        sourceDecodePasses
      );
    }

    // ---- TILING: one sheet per job, reading the PACK, never the source ----
    const storedSheetKeys: string[] = [];
    const missingSheetKeys: string[] = [];
    const failures: string[] = [];
    for (const sheet of sheets) {
      try {
        await deps.extractor.tileSheet(pack.objectKey, sheet);
      } catch (err) {
        // Keep going: one unusable sheet must not cost the asset every other
        // sheet, and the verification below decides what actually landed.
        failures.push(
          `tier ${sheet.tierIndex} sheet ${sheet.sheetIndex}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
      const stat = await deps.storage.statObject(sheet.objectKey);
      if (stat && stat.size > 0) storedSheetKeys.push(sheet.objectKey);
      else missingSheetKeys.push(sheet.objectKey);
    }

    if (missingSheetKeys.length > 0) {
      // No manifest is published for an incomplete strip: a manifest naming an
      // absent sheet is precisely the #332 defect. The sheets that DID land stay
      // in place, and a re-run overwrites them at the same deterministic keys.
      const detail = failures.length > 0 ? `; job failures: ${failures.join('; ')}` : '';
      const error =
        `strip job for asset "${assetId}" produced ${storedSheetKeys.length} of ` +
        `${sheets.length} sheets; no manifest written. Missing: ` +
        `${missingSheetKeys.slice(0, 5).join(', ')}` +
        `${missingSheetKeys.length > 5 ? ` (+${missingSheetKeys.length - 5} more)` : ''}${detail}`;
      await deps.jobs.update(job.id, { status: 'failed', error, sourceDecodePasses });
      return {
        ran: true,
        jobId: job.id,
        status: 'failed',
        sourceDecodePasses,
        manifest,
        storedSheetKeys,
        missingSheetKeys,
        error
      };
    }

    // ---- MANIFEST ---------------------------------------------------------
    // Written LAST, and only now: its presence is the signal that every sheet it
    // names exists. Serialised exactly as the planner produced it (#1390 owns the
    // model; nothing is added or renamed here).
    const manifestObjectKey = stripManifestObjectKey(assetId);
    const body = Buffer.from(JSON.stringify(manifest), 'utf8');
    await deps.storage.putStream(manifestObjectKey, Readable.from(body), {
      maxBytes: MANIFEST_MAX_BYTES,
      totalBytes: body.byteLength
    });

    await deps.jobs.update(job.id, { status: 'done', sourceDecodePasses });
    return {
      ran: true,
      jobId: job.id,
      status: 'done',
      sourceDecodePasses,
      manifest,
      manifestObjectKey,
      storedSheetKeys,
      missingSheetKeys
    };
  } finally {
    await cleanupPack();
  }
}
