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
import {
  extractTechnicalMetadata,
  type FfprobeResult,
  type ProbeRunner,
  type WaveformTrigger
} from '../src/pipeline/metadata-extractor.js';
import type { AssetRepository } from '../src/data/asset-repo.js';
import type { WorkspaceStorage } from '../src/data/storage.js';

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
