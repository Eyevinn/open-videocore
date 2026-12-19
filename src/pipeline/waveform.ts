// Waveform pipeline step — the INGEST-SIDE orchestrator for issue #1387.
//
// `osc-waveform.ts` owns the OSC side (one ephemeral eyevinn-ffmpeg-s3 decode
// per probed audio stream, the fold to f1/f4/f16/f64/f256, the per-(stream,tier)
// payload writes). This module is what ingest actually calls: it resolves the
// presigned source URL, hands the step its object IO, persists the per-stream
// INDEX, and reconciles payloads left over from a previous run. Same split, and
// the same never-throw contract, as scene-detector.ts (orchestration) over
// osc-scene-detect-ffmpeg-s3.ts (the OSC runner).
//
// WIRING (PR #1410 review, finding 1 — "no caller exists"). The step is
// dispatched DETACHED by the metadata extractor, immediately after a successful
// probe writes `technicalMetadata` (src/pipeline/metadata-extractor.ts,
// `deps.waveform`). That hook point is deliberate:
//   - the step consumes the PROBED `technicalMetadata.audioTracks`
//     (AudioTrack[], src/data/asset-repo.ts:344-349), which only exists after a
//     probe, so no earlier hook could run it;
//   - every re-probe path (ingest, POST /:id/extract-metadata, the URL-pull
//     follow-up) goes through the same extractor, which is what makes issue
//     #1387's "a re-probe refreshes the stored tuple" structural rather than a
//     second code path that has to be kept in step.
//
// WHERE THE INDEX LIVES. One JSON object per asset in the core-managed bucket,
// `waveform/<assetId>/index.json` (waveformIndexObjectKey). NOT a new field on
// the asset document: the payloads it points at are objects in the same prefix,
// the index is written by the same credential that writes them, and the asset
// metadata schema is not this surface's to extend. A reader lists/fetches the
// index for an asset and follows `tiers[].objectKey`.
//
// FLAG OFF => the step is never dispatched, no OSC job is created, no presigned
// URL is minted and no index object is written, so "the index is empty" is the
// absence of the object (issue #1387).
//
// NEVER THROWS. Dispatched detached from the ingest path, so every failure is
// logged and swallowed, exactly like detectScenes/extractTechnicalMetadata. A
// waveform is not part of the asset lifecycle: it never changes asset status and
// a failure never fails ingest.
//
// CONTRACT SOURCES (CLAUDE.md rule 7), verified on this branch:
//   - ffmpeg-s3 create-job body + log route: docs/contracts/eyevinn-ffmpeg-s3-job-and-logs.json,
//     `job.createJob.bodyFields` (`name`, `cmdLineArgs`, `awsAccessKeyId`,
//     `awsSecretAccessKey`, `s3EndpointUrl`) and `job.logs.route`; consumed in
//     osc-waveform.ts, not here.
//   - Object IO: src/data/storage.ts WorkspaceStorage — `presignedGet(localKey,
//     expirySeconds)` (:142), `getObject(localKey): Promise<Readable>` (:164),
//     `statObject(localKey)` (:146), `putStream(localKey, source, { maxBytes })`
//     (:281) and `removeObject(localKey)` (:158).
//   - Probed tuple: src/data/asset-repo.ts:344-349 `AudioTrack`.

import { Readable } from 'stream';
import type { TechnicalMetadata } from '../data/asset-repo.js';
import type { WorkspaceStorage } from '../data/storage.js';
import {
  WAVEFORM_KEY_PREFIX,
  WAVEFORM_MAX_PCM_BYTES,
  waveformEnabled,
  waveformIndexObjectKey,
  waveformUrlTtlSeconds,
  type WaveformIndex,
  type WaveformObjectIo,
  type WaveformStepRunner
} from './osc-waveform.js';

// Upper bound on the index object we will read back when reconciling a previous
// run. An index is a few KB per stream; 8 MB is far above any real one and keeps
// a corrupted/huge object from being pulled into memory.
export const WAVEFORM_MAX_INDEX_BYTES = 8 * 1024 * 1024;

export type GenerateWaveformsParams = {
  assetId: string;
  // Key of the source object in the asset's own stack bucket.
  objectKey: string;
  // The PROBED technical metadata the step reads `audioTracks` off.
  technical: TechnicalMetadata | null | undefined;
  // The probe's raw `r_frame_rate` string, when the caller still holds it.
  rawFrameRate?: string;
  // Per-stream `channel_layout` as ffprobe reported it, keyed by stream index.
  channelLayouts?: Record<number, string | undefined>;
};

export type GenerateWaveformsDeps = {
  storage: WorkspaceStorage;
  // The OSC step, already bound to this stack's object-store credentials
  // (makeOscWaveformStep, resolved through runner-option.ts).
  run: WaveformStepRunner;
  // Presigned-GET lifetime. Defaults to waveformUrlTtlSeconds(); whatever is
  // used here is ALSO the ceiling the step's poll budget is clamped to, so the
  // two cannot drift (ADR-027 D8.2).
  ttlSeconds?: number;
  env?: NodeJS.ProcessEnv;
  now?: () => string;
  keyPrefix?: string;
  maxPcmBytes?: number;
  logger?: { warn?(...a: unknown[]): void };
  // Test observability hook fired on a swallowed failure.
  onError?: (err: unknown) => void;
};

function warnWith(deps: GenerateWaveformsDeps): (...a: unknown[]) => void {
  const warn = deps.logger?.warn;
  return warn ? warn.bind(deps.logger) : console.warn;
}

// Read a whole object into memory, refusing anything above `maxBytes`. The cap
// is enforced BOTH from the stat (cheap, avoids the transfer entirely) and while
// streaming (a stat can be stale or absent), so an oversized object is never
// fully buffered.
export async function readObjectBytes(
  storage: WorkspaceStorage,
  objectKey: string,
  maxBytes: number
): Promise<Uint8Array | undefined> {
  const stat = await storage.statObject(objectKey);
  if (!stat) return undefined;
  if (stat.size > maxBytes) {
    throw new Error(
      `object "${objectKey}" is ${stat.size} bytes, above the ${maxBytes}-byte read cap`
    );
  }
  const stream: Readable = await storage.getObject(objectKey);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > maxBytes) {
      stream.destroy();
      throw new Error(`object "${objectKey}" exceeded the ${maxBytes}-byte read cap mid-transfer`);
    }
    chunks.push(chunk);
  }
  return new Uint8Array(Buffer.concat(chunks, total));
}

// Every payload key a stored index points at. Used to delete the payloads a
// re-probe orphaned (PR #1410 review, non-blocking "orphaned payloads after a
// re-probe"): a source whose audio tracks changed leaves `stream-<i>/f*.json`
// objects behind for streams the new probe no longer reports, and nothing else
// in the system knows those keys.
export function indexedPayloadKeys(index: WaveformIndex | undefined): Set<string> {
  const keys = new Set<string>();
  for (const stream of index?.streams ?? []) {
    for (const tier of stream.tiers) keys.add(tier.objectKey);
  }
  return keys;
}

// Run the waveform step for one asset and persist its index. NEVER throws.
//
// Returns the index that was stored, or `{ assetId, streams: [] }` when the step
// did not run (flag off, no probed audio, or a failure) — the same "empty index"
// the flag-off case produces.
export async function generateWaveforms(
  params: GenerateWaveformsParams,
  deps: GenerateWaveformsDeps
): Promise<WaveformIndex> {
  const empty: WaveformIndex = { assetId: params.assetId, streams: [] };
  const env = deps.env ?? process.env;
  // Flag off (issue #1387): ingest does not run the step at all. Checked here as
  // well as inside runWaveformStep so the off path mints no presigned URL and
  // touches no object store.
  if (!waveformEnabled(env)) return empty;
  if ((params.technical?.audioTracks ?? []).length === 0) return empty;

  const prefix = deps.keyPrefix ?? WAVEFORM_KEY_PREFIX;
  const indexKey = waveformIndexObjectKey(params.assetId, prefix);
  const warn = warnWith(deps);

  try {
    const ttlSeconds = deps.ttlSeconds ?? waveformUrlTtlSeconds(env);
    const sourceUrl = await deps.storage.presignedGet(params.objectKey, ttlSeconds);

    const io: WaveformObjectIo = {
      readAudioObject: (key) =>
        readObjectBytes(deps.storage, key, deps.maxPcmBytes ?? WAVEFORM_MAX_PCM_BYTES),
      removeAudioObject: (key) => deps.storage.removeObject(key),
      putWaveformObject: async (key, body) => {
        await deps.storage.putStream(key, bodyStream(body), { maxBytes: body.byteLength });
      },
      // The SAME TTL the source URL was signed with, so the step's poll budget is
      // clamped against the real lifetime of its own input (ADR-027 D8.2).
      urlTtlSeconds: ttlSeconds,
      ...(deps.maxPcmBytes !== undefined ? { maxPcmBytes: deps.maxPcmBytes } : {}),
      keyPrefix: prefix,
      ...(deps.logger ? { logger: deps.logger } : {})
    };

    // The index a previous run stored, read BEFORE the new one overwrites it, so
    // payloads the re-probe orphaned can be deleted.
    let previous: WaveformIndex | undefined;
    try {
      const raw = await readObjectBytes(deps.storage, indexKey, WAVEFORM_MAX_INDEX_BYTES);
      if (raw) previous = JSON.parse(new TextDecoder().decode(raw)) as WaveformIndex;
    } catch {
      // An unreadable/corrupt previous index must not stop a fresh one being
      // written; it only costs the orphan cleanup for this run.
    }

    const index = await deps.run(
      {
        assetId: params.assetId,
        sourceUrl,
        technical: params.technical,
        ...(params.rawFrameRate !== undefined ? { rawFrameRate: params.rawFrameRate } : {}),
        ...(params.channelLayouts ? { channelLayouts: params.channelLayouts } : {}),
        ...(deps.now ? { now: deps.now } : {}),
        env
      },
      io
    );

    // Store the index LAST: a reader never sees an index naming payloads that
    // are not written yet, and a crash mid-run leaves the previous index intact.
    if (index.streams.length > 0) {
      const body = new TextEncoder().encode(JSON.stringify(index));
      await deps.storage.putStream(indexKey, bodyStream(body), { maxBytes: body.byteLength });
    } else if (previous) {
      // Every stream failed, or the re-probe reports no audio at all: drop the
      // stale index rather than leaving it pointing at a tuple that no longer
      // describes this asset.
      await deps.storage.removeObject(indexKey).catch(() => undefined);
    }

    // Orphan cleanup: payloads the previous index named that the new one does
    // not. Best-effort — a failed delete is a leaked object under the swept
    // `waveform/` prefix, never a failed step.
    const live = indexedPayloadKeys(index);
    for (const stale of indexedPayloadKeys(previous)) {
      if (live.has(stale)) continue;
      try {
        await deps.storage.removeObject(stale);
      } catch (err) {
        warn(
          `[waveform] asset ${params.assetId}: could not delete orphaned payload "${stale}": ` +
            `${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    return index;
  } catch (err) {
    deps.onError?.(err);
    warn(
      `[waveform] asset ${params.assetId}: step failed: ` +
        `${err instanceof Error ? err.message : String(err)}`
    );
    return empty;
  }
}

// A Readable over an in-memory body, for WorkspaceStorage.putStream (which takes
// a stream, not a buffer).
function bodyStream(body: Uint8Array): Readable {
  return Readable.from([Buffer.from(body)]);
}
