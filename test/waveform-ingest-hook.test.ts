// The waveform step's INGEST CALLER (issue #1387, PR #1410 review finding 1).
//
// The step hangs off technical-metadata extraction: every ingest path probes the
// source, and the extractor dispatches the waveform step detached once the probe
// succeeds. That is also what makes "a re-probe refreshes the stored tuple"
// structural — the re-drive path (POST /:id/extract-metadata) runs the same
// extractor, so it dispatches the same step against the newly probed tracks.
//
// CONTRACT GROUNDING (CLAUDE.md rule 7), read on this branch:
//   - `ExtractDeps` / `WaveformTrigger` (src/pipeline/metadata-extractor.ts) —
//     the hook's own shape.
//   - `AudioTrack` = { index, codec, channels, sampleRateHz }
//     (src/data/asset-repo.ts:344-349) — the probed tuple handed to the step.
//   - ffprobe stream fields consumed here (`codec_type`, `r_frame_rate`,
//     `channel_layout`): `FfprobeStream`, same file.

import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import {
  extractTechnicalMetadata,
  type FfprobeResult,
  type ProbeRunner,
  type WaveformTrigger
} from '../src/pipeline/metadata-extractor.js';
import type { AssetRepository } from '../src/data/asset-repo.js';
import type { WorkspaceStorage } from '../src/data/storage.js';
import { registerAuth } from '../src/auth/middleware.js';
import { assetsRouter } from '../src/routes/assets.js';
import { InMemoryAssetRepository } from '../src/data/asset-repo.js';
import type { GenerateWaveformsParams, generateWaveforms } from '../src/pipeline/waveform.js';
import type { WaveformStepRunner } from '../src/pipeline/osc-waveform.js';

function probeResult(streams: FfprobeResult['streams']): FfprobeResult {
  return { streams, format: { format_name: 'mov,mp4', duration: '10' } };
}

function fakeRepo() {
  const updates: Array<Record<string, unknown>> = [];
  const repo = {
    get: vi.fn(async () => ({ id: 'asset-1', status: 'processing' })),
    update: vi.fn(async (_id: string, input: Record<string, unknown>) => {
      updates.push(input);
      return undefined;
    })
  };
  return { repo: repo as unknown as AssetRepository, updates };
}

const storage = {
  presignedGet: vi.fn(async (key: string) => `https://s3/${key}`)
} as unknown as WorkspaceStorage;

function run(result: FfprobeResult, waveform?: (p: WaveformTrigger) => void) {
  const { repo, updates } = fakeRepo();
  const probe: ProbeRunner = vi.fn(async () => result) as unknown as ProbeRunner;
  return extractTechnicalMetadata(
    { assetId: 'asset-1', objectKey: 'src/a.mp4' },
    { assets: repo, storage, probe, ...(waveform ? { waveform } : {}) }
  ).then(() => updates);
}

describe('metadata extraction dispatches the waveform step', () => {
  it('hands the step the probed tuple, the exact rational and the channel layout', async () => {
    const calls: WaveformTrigger[] = [];
    await run(
      probeResult([
        { index: 0, codec_type: 'video', codec_name: 'h264', r_frame_rate: '30000/1001' },
        {
          index: 1,
          codec_type: 'audio',
          codec_name: 'aac',
          channels: 2,
          sample_rate: '48000',
          channel_layout: 'stereo'
        }
      ]),
      (p) => calls.push(p)
    );
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.assetId).toBe('asset-1');
    expect(call.objectKey).toBe('src/a.mp4');
    // The EXACT rational, not the 3-decimal rounded `frameRate` on the metadata.
    expect(call.rawFrameRate).toBe('30000/1001');
    expect(call.technical.frameRate).toBe(29.97);
    expect(call.technical.audioTracks).toEqual([
      { index: 1, codec: 'aac', channels: 2, sampleRateHz: 48000 }
    ]);
    expect(call.channelLayouts).toEqual({ 1: 'stereo' });
  });

  it('omits the layout map when the probe reported no channel layout', async () => {
    const calls: WaveformTrigger[] = [];
    await run(
      probeResult([
        { index: 0, codec_type: 'video', codec_name: 'h264', r_frame_rate: '25/1' },
        { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2, sample_rate: '48000' }
      ]),
      (p) => calls.push(p)
    );
    expect(calls[0]!.channelLayouts).toBeUndefined();
  });

  it('does not dispatch for a source with no audio stream', async () => {
    const waveform = vi.fn();
    await run(
      probeResult([{ index: 0, codec_type: 'video', codec_name: 'h264', r_frame_rate: '25/1' }]),
      waveform
    );
    expect(waveform).not.toHaveBeenCalled();
  });

  it('omits an unusable r_frame_rate so the step falls back to the stored rate', async () => {
    const calls: WaveformTrigger[] = [];
    await run(
      probeResult([
        { index: 0, codec_type: 'video', codec_name: 'h264', r_frame_rate: '0/0' },
        { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2, sample_rate: '48000' }
      ]),
      (p) => calls.push(p)
    );
    expect(calls[0]!.rawFrameRate).toBeUndefined();
  });

  it('still writes technical metadata when no waveform hook is wired', async () => {
    const updates = await run(
      probeResult([
        { index: 0, codec_type: 'video', codec_name: 'h264', r_frame_rate: '25/1' },
        { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2, sample_rate: '48000' }
      ])
    );
    expect(updates[0]).toMatchObject({ status: 'ready' });
  });
});

// The WEDGED RE-DRIVE branch of POST /:id/extract-metadata (PR #1410 review
// finding A). That branch calls `runExtractionSync`, a sibling of
// `triggerExtraction`; if only the latter splices in the waveform hook, a
// recovered asset gets fresh `technicalMetadata` while
// `waveform/<assetId>/index.json` keeps the previous probe's tuple. This case
// drives the branch through the route so the "every re-probe path refreshes the
// index" claim in osc-waveform.ts / waveform.ts is enforced, not just asserted.
//
// CONTRACT GROUNDING (CLAUDE.md rule 7), read on this branch:
//   - route options `waveformStep: RunnerOption<WaveformStepRunner>` and
//     `generateWaveforms: typeof generateWaveforms` (src/routes/assets.ts
//     AssetsRouterOptions) — a PLAIN runner is a valid RunnerOption arm
//     (src/pipeline/runner-option.ts `RunnerOption` / `isRunnerFactory`), so no
//     s3Config is needed here.
//   - `GenerateWaveformsParams` = { assetId, objectKey, technical, rawFrameRate?,
//     channelLayouts? } (src/pipeline/waveform.ts:69-79).
//   - wedged state + harness shape: test/redrive-extract-metadata.test.ts
//     (issue #281) — `processing` + `technicalMetadataError` set.
describe('the wedged re-drive branch also refreshes the waveform index', () => {
  it('dispatches the waveform step from POST /:id/extract-metadata re-drive', async () => {
    const seen: GenerateWaveformsParams[] = [];
    const app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    registerAuth(app);
    const repo = new InMemoryAssetRepository();
    const probe: ProbeRunner = (async () =>
      probeResult([
        { index: 0, codec_type: 'video', codec_name: 'h264', r_frame_rate: '30000/1001' },
        {
          index: 1,
          codec_type: 'audio',
          codec_name: 'aac',
          channels: 2,
          sample_rate: '48000',
          channel_layout: 'stereo'
        }
      ])) as unknown as ProbeRunner;
    const fakeGenerate = (async (params: GenerateWaveformsParams) => {
      seen.push(params);
      return { assetId: params.assetId, streams: [] };
    }) as unknown as typeof generateWaveforms;

    await app.register(assetsRouter, {
      prefix: '/api/v1/assets',
      repository: repo,
      storageFor: () => storage,
      probe,
      // A plain runner (not a factory): never invoked here because
      // generateWaveforms is stubbed, but its presence is what makes the route
      // wire the hook at all.
      waveformStep: (vi.fn() as unknown) as WaveformStepRunner,
      generateWaveforms: fakeGenerate
    });
    await app.ready();

    const asset = await repo.create({ name: 'clip', objectKey: 'sources/clip.mp4' });
    await repo.update(asset.id, { status: 'processing' });
    await repo.update(asset.id, { technicalMetadataError: 'update conflict during extraction' });

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/assets/${asset.id}/extract-metadata`,
      headers: { authorization: 'Bearer token-a' }
    });

    // The synchronous re-drive branch, not the 202 fire-and-forget one.
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ assetId: asset.id, status: 'ready' });

    // ...and it re-ran the waveform step against the FRESHLY probed tuple.
    expect(seen).toHaveLength(1);
    expect(seen[0]!.assetId).toBe(asset.id);
    expect(seen[0]!.objectKey).toBe('sources/clip.mp4');
    expect(seen[0]!.rawFrameRate).toBe('30000/1001');
    expect(seen[0]!.technical?.audioTracks).toEqual([
      { index: 1, codec: 'aac', channels: 2, sampleRateHz: 48000 }
    ]);

    await app.close();
  });
});
