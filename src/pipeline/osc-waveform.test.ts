// Unit tests for the waveform ingest step (issue #1387). The OSC
// eyevinn-ffmpeg-s3 call is mocked throughout — no live job is created. Covers
// the four acceptance cases: flag on, flag off, no audio stream, and a re-probe
// whose audio streams changed.

import { describe, it, expect, vi } from 'vitest';
import {
  runWaveformStep,
  waveformEnabled,
  waveformDecodeCmdLine,
  waveformPayloadObjectKey,
  waveformPcmObjectKey,
  parseFrameRational,
  rationalFromDecimal,
  resolveWaveformRational,
  waveformAnalysisRate,
  foldPcmToF1,
  foldTier,
  tierBucketsPerSecond,
  WaveformDecodeError,
  WAVEFORM_TIERS,
  WAVEFORM_ENABLED_ENV,
  AUDIO_ONLY_FRAME_RATIONAL,
  type OscWaveformJobApi,
  type WaveformPayload
} from './osc-waveform.js';
import type { AudioTrack, TechnicalMetadata } from '../data/asset-repo.js';

const ON = { [WAVEFORM_ENABLED_ENV]: 'true' } as NodeJS.ProcessEnv;

function track(index: number, over: Partial<AudioTrack> = {}): AudioTrack {
  return { index, codec: 'aac', channels: 2, sampleRateHz: 48000, ...over };
}

function technical(over: Partial<TechnicalMetadata> = {}): TechnicalMetadata {
  return {
    codec: 'h264',
    width: 1920,
    height: 1080,
    durationSeconds: 10,
    bitrateBps: 1_000_000,
    containerFormat: 'mov,mp4',
    audioTracks: [track(1)],
    extractedAt: '2026-12-19T00:00:00.000Z',
    frameRate: 25,
    ...over
  };
}

// `sampleCount` mono s16le samples, all at the same magnitude.
function pcm(sampleCount: number, magnitude = 16384): Uint8Array {
  const buf = new Uint8Array(sampleCount * 2);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < sampleCount; i += 1) view.setInt16(i * 2, magnitude, true);
  return buf;
}

type Fake = {
  api: OscWaveformJobApi;
  createJob: ReturnType<typeof vi.fn>;
  puts: Array<{ key: string; payload: WaveformPayload }>;
  removedObjects: string[];
};

function fakeApi(opts: { pcmBytes?: Uint8Array; status?: string; missing?: boolean } = {}): Fake {
  const createJob = vi.fn(async () => ({}));
  const puts: Array<{ key: string; payload: WaveformPayload }> = [];
  const removedObjects: string[] = [];
  const api: OscWaveformJobApi = {
    context: {
      getServiceAccessToken: vi.fn(async () => 'sat-token')
    } as unknown as OscWaveformJobApi['context'],
    createJob: createJob as unknown as OscWaveformJobApi['createJob'],
    getJob: (vi.fn(async () => ({ status: opts.status ?? 'SuccessCriteriaMet' })) as never),
    getLogsForInstance: (vi.fn(async () => 'log line') as never),
    removeJob: (vi.fn(async () => ({})) as never),
    s3Endpoint: 'https://minio.example',
    s3AccessKey: 'ak',
    s3SecretKey: 'sk',
    s3Bucket: 'core-bucket',
    readAudioObject: vi.fn(async () => (opts.missing ? undefined : (opts.pcmBytes ?? pcm(800)))),
    removeAudioObject: vi.fn(async (key: string) => {
      removedObjects.push(key);
    }),
    putWaveformObject: vi.fn(async (key: string, body: Uint8Array) => {
      puts.push({ key, payload: JSON.parse(new TextDecoder().decode(body)) as WaveformPayload });
    }),
    logger: { warn: vi.fn() }
  };
  return { api, createJob, puts, removedObjects };
}

describe('waveform feature flag', () => {
  it('is off when the env var is absent', () => {
    expect(waveformEnabled({} as NodeJS.ProcessEnv)).toBe(false);
  });
  it('is off for any value that is not an explicit opt-in', () => {
    expect(waveformEnabled({ [WAVEFORM_ENABLED_ENV]: 'maybe' } as NodeJS.ProcessEnv)).toBe(false);
    expect(waveformEnabled({ [WAVEFORM_ENABLED_ENV]: '0' } as NodeJS.ProcessEnv)).toBe(false);
    expect(waveformEnabled({ [WAVEFORM_ENABLED_ENV]: '' } as NodeJS.ProcessEnv)).toBe(false);
  });
  // House style (THUMBNAIL_MULTI_SIZE, src/pipeline/thumbnail.ts:64): ONLY the
  // exact string `true` opts in. The earlier revision of this suite asserted the
  // looser `1`/`yes`/`on`/`TRUE` set, which contradicted the style this flag's
  // README row claims to follow (PR #1410 review, finding 3).
  it('is on only for the exact string true', () => {
    expect(waveformEnabled({ [WAVEFORM_ENABLED_ENV]: 'true' } as NodeJS.ProcessEnv)).toBe(true);
    for (const v of ['1', 'TRUE', 'True', 'yes', 'on', ' true']) {
      expect(waveformEnabled({ [WAVEFORM_ENABLED_ENV]: v } as NodeJS.ProcessEnv)).toBe(false);
    }
  });
});

describe('frame rational resolution', () => {
  it('parses an exact probed rational', () => {
    expect(parseFrameRational('30000/1001')).toEqual({ num: 30000, den: 1001 });
    expect(parseFrameRational('25/1')).toEqual({ num: 25, den: 1 });
    expect(parseFrameRational('50')).toEqual({ num: 50, den: 1 });
  });
  it('rejects unusable rate strings', () => {
    expect(parseFrameRational('0/0')).toBeUndefined();
    expect(parseFrameRational('abc')).toBeUndefined();
    expect(parseFrameRational(undefined)).toBeUndefined();
  });
  it('reconstructs an exact rational from the stored decimal rate', () => {
    expect(rationalFromDecimal(25)).toEqual({ num: 25, den: 1 });
    expect(rationalFromDecimal(29.97)).toEqual({ num: 2997, den: 100 });
  });
  it('prefers the raw probed rational over the rounded stored number', () => {
    expect(resolveWaveformRational(technical({ frameRate: 29.97 }), '30000/1001')).toEqual({
      num: 30000,
      den: 1001
    });
  });
  it('falls back to 25/1 for an audio-only asset with no probed frame rate', () => {
    const audioOnly = technical({ frameRate: undefined, codec: 'unknown', width: 0, height: 0 });
    expect(resolveWaveformRational(audioOnly)).toEqual(AUDIO_ONLY_FRAME_RATIONAL);
    expect(resolveWaveformRational(null)).toEqual(AUDIO_ONLY_FRAME_RATIONAL);
  });
  it('picks an analysis rate that is an exact integer multiple of the rational', () => {
    const at25 = waveformAnalysisRate({ num: 25, den: 1 });
    expect(at25).toEqual({ analysisRateHz: 8000, samplesPerFrame: 320 });
    expect(at25.analysisRateHz / at25.samplesPerFrame).toBe(25);

    const ntsc = waveformAnalysisRate({ num: 30000, den: 1001 });
    expect(ntsc).toEqual({ analysisRateHz: 30000, samplesPerFrame: 1001 });
    expect(ntsc.analysisRateHz / ntsc.samplesPerFrame).toBeCloseTo(30000 / 1001, 12);
  });
});

describe('folding', () => {
  it('folds PCM into one f1 bucket per frame at full scale normalisation', () => {
    // 960 samples at 320 samples/frame => 3 f1 buckets, each at 16384/32768.
    expect(foldPcmToF1(pcm(960), 320)).toEqual([0.5, 0.5, 0.5]);
  });
  it('keeps a trailing partial bucket', () => {
    expect(foldPcmToF1(pcm(400), 320)).toHaveLength(2);
  });
  it('throws on a truncated (odd-length) PCM object', () => {
    expect(() => foldPcmToF1(new Uint8Array(5), 320)).toThrow(WaveformDecodeError);
  });
  it('folds coarser tiers as the peak of their f1 group', () => {
    const f1 = [0.1, 0.9, 0.2, 0.3, 0.4];
    expect(foldTier(f1, 1)).toEqual(f1);
    expect(foldTier(f1, 4)).toEqual([0.9, 0.4]);
  });
  it('keeps buckets-per-second exact for a fractional rational', () => {
    // 30000/(1001*4) reduced — still exact, never a rounded 7.4925.
    expect(tierBucketsPerSecond({ num: 30000, den: 1001 }, 4)).toEqual({ num: 7500, den: 1001 });
  });
});

describe('ffmpeg-s3 command line', () => {
  it('maps the probed stream index, downmixes and writes one s16le output', () => {
    expect(
      waveformDecodeCmdLine('https://example.com/a.mp4?sig=x', 2, 8000, 's3://b/waveform/pcm/j.s16le')
    ).toBe(
      '-y -i "https://example.com/a.mp4?sig=x" -vn -map 0:2 -ac 1 -ar 8000 -f s16le "s3://b/waveform/pcm/j.s16le"'
    );
  });
  it('keeps the .s16le extension on the staged object key', () => {
    expect(waveformPcmObjectKey('wave123')).toBe('waveform/pcm/wave123.s16le');
  });
  it('uses a deterministic per-(stream, tier) payload key so a re-run overwrites', () => {
    expect(waveformPayloadObjectKey('asset-1', 1, 16)).toBe('waveform/asset-1/stream-1/f16.json');
  });
});

describe('runWaveformStep — flag off', () => {
  it('runs no OSC job, writes nothing and returns an empty index', async () => {
    const { api, createJob, puts } = fakeApi();
    const index = await runWaveformStep(
      { assetId: 'asset-1', sourceUrl: 'https://s/a.mp4', technical: technical(), env: {} as NodeJS.ProcessEnv },
      api
    );
    expect(index).toEqual({ assetId: 'asset-1', streams: [] });
    expect(createJob).not.toHaveBeenCalled();
    expect(puts).toHaveLength(0);
  });
});

describe('runWaveformStep — flag on', () => {
  it('runs one decode per probed stream and writes every tier', async () => {
    const { api, createJob, puts } = fakeApi({ pcmBytes: pcm(320 * 10) });
    const index = await runWaveformStep(
      {
        assetId: 'asset-1',
        sourceUrl: 'https://s/a.mp4',
        technical: technical({ audioTracks: [track(1), track(2, { codec: 'ac3', channels: 6 })] }),
        channelLayouts: { 1: 'stereo', 2: '5.1' },
        now: () => '2026-12-19T10:00:00.000Z',
        env: ON
      },
      api
    );

    // One decode pass per stream — not one per (stream, tier).
    expect(createJob).toHaveBeenCalledTimes(2);
    expect(index.streams).toHaveLength(2);
    expect(puts).toHaveLength(2 * WAVEFORM_TIERS.length);

    const first = index.streams[0]!;
    expect(first).toMatchObject({
      index: 1,
      codec: 'aac',
      channels: 2,
      sampleRateHz: 48000,
      channelLayout: 'stereo',
      frameRational: { num: 25, den: 1 },
      analysisRateHz: 8000,
      samplesPerFrame: 320,
      generatedAt: '2026-12-19T10:00:00.000Z'
    });
    expect(first.tiers.map((t) => t.tier)).toEqual([...WAVEFORM_TIERS]);
    expect(index.streams[1]).toMatchObject({ index: 2, codec: 'ac3', channels: 6, channelLayout: '5.1' });

    // f1 has one bucket per frame; coarser tiers are folded from it.
    const f1 = puts.find((p) => p.key === waveformPayloadObjectKey('asset-1', 1, 1))!;
    expect(f1.payload.bucketCount).toBe(10);
    expect(f1.payload.bucketsPerSecond).toEqual({ num: 25, den: 1 });
    const f4 = puts.find((p) => p.key === waveformPayloadObjectKey('asset-1', 1, 4))!;
    expect(f4.payload.bucketCount).toBe(3);
    expect(f4.payload.bucketsPerSecond).toEqual({ num: 25, den: 4 });
    const f256 = puts.find((p) => p.key === waveformPayloadObjectKey('asset-1', 1, 256))!;
    expect(f256.payload.bucketCount).toBe(1);
  });

  it('deletes the transient PCM object after folding', async () => {
    const { api, removedObjects } = fakeApi();
    await runWaveformStep(
      { assetId: 'asset-1', sourceUrl: 'https://s/a.mp4', technical: technical(), env: ON },
      api
    );
    expect(removedObjects).toHaveLength(1);
    expect(removedObjects[0]).toMatch(/^waveform\/pcm\/.*\.s16le$/);
  });

  it('drops a stream whose job did not succeed, without throwing', async () => {
    const { api, puts } = fakeApi({ status: 'Failed' });
    const index = await runWaveformStep(
      { assetId: 'asset-1', sourceUrl: 'https://s/a.mp4', technical: technical(), env: ON },
      api
    );
    expect(index.streams).toEqual([]);
    expect(puts).toHaveLength(0);
  });

  it('drops a stream whose PCM object is missing, without throwing', async () => {
    const { api, puts } = fakeApi({ missing: true });
    const index = await runWaveformStep(
      { assetId: 'asset-1', sourceUrl: 'https://s/a.mp4', technical: technical(), env: ON },
      api
    );
    expect(index.streams).toEqual([]);
    expect(puts).toHaveLength(0);
  });

  it('omits channelLayout when no layout was supplied', async () => {
    const { api } = fakeApi();
    const index = await runWaveformStep(
      { assetId: 'asset-1', sourceUrl: 'https://s/a.mp4', technical: technical(), env: ON },
      api
    );
    expect(index.streams[0]).not.toHaveProperty('channelLayout');
  });
});

describe('runWaveformStep — no audio stream', () => {
  it('produces nothing and does not error', async () => {
    const { api, createJob, puts } = fakeApi();
    const index = await runWaveformStep(
      {
        assetId: 'asset-1',
        sourceUrl: 'https://s/a.mp4',
        technical: technical({ audioTracks: [] }),
        env: ON
      },
      api
    );
    expect(index).toEqual({ assetId: 'asset-1', streams: [] });
    expect(createJob).not.toHaveBeenCalled();
    expect(puts).toHaveLength(0);
  });

  it('produces nothing when there is no technical metadata at all', async () => {
    const { api, createJob } = fakeApi();
    const index = await runWaveformStep(
      { assetId: 'asset-1', sourceUrl: 'https://s/a.mp4', technical: null, env: ON },
      api
    );
    expect(index.streams).toEqual([]);
    expect(createJob).not.toHaveBeenCalled();
  });
});

describe('runWaveformStep — re-probe with changed streams', () => {
  it('refreshes the stored tuple and drops streams the re-probe no longer reports', async () => {
    const before = fakeApi();
    const firstIndex = await runWaveformStep(
      {
        assetId: 'asset-1',
        sourceUrl: 'https://s/a.mp4',
        technical: technical({ audioTracks: [track(1), track(2, { codec: 'mp3' })] }),
        env: ON
      },
      before.api
    );
    expect(firstIndex.streams.map((s) => s.index)).toEqual([1, 2]);

    // Re-probe: stream 1 now reports a different codec/channel/rate tuple, and
    // stream 2 is gone.
    const after = fakeApi();
    const secondIndex = await runWaveformStep(
      {
        assetId: 'asset-1',
        sourceUrl: 'https://s/a.mp4',
        technical: technical({
          audioTracks: [track(1, { codec: 'eac3', channels: 6, sampleRateHz: 44100 })]
        }),
        env: ON
      },
      after.api
    );

    expect(secondIndex.streams.map((s) => s.index)).toEqual([1]);
    expect(secondIndex.streams[0]).toMatchObject({
      index: 1,
      codec: 'eac3',
      channels: 6,
      sampleRateHz: 44100
    });
    // Idempotent keys: the refreshed run overwrites the same payload objects.
    expect(after.puts.map((p) => p.key)).toEqual(
      WAVEFORM_TIERS.map((t) => waveformPayloadObjectKey('asset-1', 1, t))
    );
  });

  it('rebuilds f1 on a changed frame rational after a re-probe', async () => {
    const { api, puts } = fakeApi({ pcmBytes: pcm(1001 * 4) });
    const index = await runWaveformStep(
      {
        assetId: 'asset-1',
        sourceUrl: 'https://s/a.mp4',
        technical: technical({ frameRate: 29.97 }),
        rawFrameRate: '30000/1001',
        env: ON
      },
      api
    );
    expect(index.streams[0]).toMatchObject({
      frameRational: { num: 30000, den: 1001 },
      analysisRateHz: 30000,
      samplesPerFrame: 1001
    });
    const f1 = puts.find((p) => p.key === waveformPayloadObjectKey('asset-1', 1, 1))!;
    expect(f1.payload.bucketCount).toBe(4);
    expect(f1.payload.bucketsPerSecond).toEqual({ num: 30000, den: 1001 });
  });
});
