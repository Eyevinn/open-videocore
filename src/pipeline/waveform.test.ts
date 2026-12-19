// Unit tests for the waveform INGEST ORCHESTRATOR (issue #1387, PR #1410 review
// finding 1: the step now has a caller). The OSC step itself is a stub — no job
// is created and no bytes are decoded here; src/pipeline/osc-waveform.test.ts
// covers the OSC side.
//
// Covers: flag off (no presign, no step, no index), flag on (index stored), no
// audio stream, a re-probe that refreshes the tuple and deletes orphaned
// payloads, and the never-throw contract.

import { describe, it, expect, vi } from 'vitest';
import {
  generateWaveforms,
  indexedPayloadKeys,
  type GenerateWaveformsDeps
} from './waveform.js';
import {
  resolveWaveformPollBudgetMs,
  waveformPollBudgetWarning,
  waveformIndexObjectKey,
  waveformPayloadObjectKey,
  assertKeySafeAssetId,
  WaveformKeyError,
  WAVEFORM_ENABLED_ENV,
  WAVEFORM_TIERS,
  DEFAULT_WAVEFORM_POLL_BUDGET_MS,
  DEFAULT_WAVEFORM_URL_TTL_SECONDS,
  type WaveformIndex,
  type WaveformStepRunner
} from './osc-waveform.js';
import type { WorkspaceStorage } from '../data/storage.js';
import type { TechnicalMetadata } from '../data/asset-repo.js';
import { Readable } from 'stream';

const ON = { [WAVEFORM_ENABLED_ENV]: 'true' } as NodeJS.ProcessEnv;
const OFF = {} as NodeJS.ProcessEnv;

function technical(over: Partial<TechnicalMetadata> = {}): TechnicalMetadata {
  return {
    codec: 'h264',
    width: 1920,
    height: 1080,
    durationSeconds: 10,
    bitrateBps: 1_000_000,
    containerFormat: 'mov,mp4',
    audioTracks: [{ index: 1, codec: 'aac', channels: 2, sampleRateHz: 48000 }],
    extractedAt: '2026-12-19T00:00:00.000Z',
    frameRate: 25,
    ...over
  };
}

// In-memory WorkspaceStorage stand-in: only the five methods the orchestrator
// uses (src/data/storage.ts presignedGet/statObject/getObject/putStream/
// removeObject).
function fakeStorage(seed: Record<string, string> = {}) {
  const objects = new Map<string, Buffer>(
    Object.entries(seed).map(([k, v]) => [k, Buffer.from(v)])
  );
  const removed: string[] = [];
  const presignedGet = vi.fn(async (key: string, ttl: number) => `https://s3/${key}?ttl=${ttl}`);
  const storage = {
    presignedGet,
    statObject: vi.fn(async (key: string) =>
      objects.has(key) ? { size: objects.get(key)!.byteLength, etag: 'e' } : undefined
    ),
    getObject: vi.fn(async (key: string) => Readable.from([objects.get(key)!])),
    putStream: vi.fn(async (key: string, source: Readable) => {
      const chunks: Buffer[] = [];
      for await (const c of source as AsyncIterable<Buffer>) chunks.push(c);
      objects.set(key, Buffer.concat(chunks));
      return { etag: 'e', bytesTransferred: 0 };
    }),
    removeObject: vi.fn(async (key: string) => {
      removed.push(key);
      objects.delete(key);
    })
  };
  return { storage: storage as unknown as WorkspaceStorage, objects, removed, presignedGet };
}

function indexFor(assetId: string, streamIndices: number[]): WaveformIndex {
  return {
    assetId,
    streams: streamIndices.map((index) => ({
      index,
      codec: 'aac',
      channels: 2,
      sampleRateHz: 48000,
      frameRational: { num: 25, den: 1 },
      analysisRateHz: 8000,
      samplesPerFrame: 320,
      generatedAt: '2026-12-19T10:00:00.000Z',
      tiers: WAVEFORM_TIERS.map((tier) => ({
        tier,
        objectKey: waveformPayloadObjectKey(assetId, index, tier),
        bucketCount: 10
      }))
    }))
  };
}

function stubStep(index: WaveformIndex): WaveformStepRunner {
  return vi.fn(async () => index) as unknown as WaveformStepRunner;
}

function deps(
  over: Partial<GenerateWaveformsDeps> & Pick<GenerateWaveformsDeps, 'storage' | 'run'>
): GenerateWaveformsDeps {
  return { env: ON, logger: { warn: vi.fn() }, ...over };
}

describe('generateWaveforms — flag off', () => {
  it('runs no step, mints no presigned URL and writes no index', async () => {
    const { storage, objects, presignedGet } = fakeStorage();
    const run = stubStep(indexFor('asset-1', [1]));
    const index = await generateWaveforms(
      { assetId: 'asset-1', objectKey: 'src/a.mp4', technical: technical() },
      deps({ storage, run, env: OFF })
    );
    expect(index).toEqual({ assetId: 'asset-1', streams: [] });
    expect(run).not.toHaveBeenCalled();
    expect(presignedGet).not.toHaveBeenCalled();
    expect(objects.size).toBe(0);
  });
});

describe('generateWaveforms — flag on', () => {
  it('presigns the source, runs the step and stores the index', async () => {
    const { storage, objects, presignedGet } = fakeStorage();
    const stored = indexFor('asset-1', [1]);
    const run = stubStep(stored);
    const index = await generateWaveforms(
      { assetId: 'asset-1', objectKey: 'src/a.mp4', technical: technical(), rawFrameRate: '25/1' },
      deps({ storage, run })
    );
    expect(index).toEqual(stored);
    expect(presignedGet).toHaveBeenCalledWith('src/a.mp4', DEFAULT_WAVEFORM_URL_TTL_SECONDS);
    const key = waveformIndexObjectKey('asset-1');
    expect(objects.has(key)).toBe(true);
    expect(JSON.parse(objects.get(key)!.toString()) as WaveformIndex).toEqual(stored);
  });

  it('hands the step the same TTL the source URL was signed with', async () => {
    const { storage } = fakeStorage();
    const seen: Array<{ urlTtlSeconds?: number }> = [];
    const run: WaveformStepRunner = async (_params, io) => {
      seen.push(io);
      return indexFor('asset-1', [1]);
    };
    await generateWaveforms(
      { assetId: 'asset-1', objectKey: 'src/a.mp4', technical: technical() },
      deps({ storage, run, ttlSeconds: 900 })
    );
    expect(seen[0]).toMatchObject({ urlTtlSeconds: 900 });
  });

  it('does not run the step for an asset with no probed audio stream', async () => {
    const { storage, objects } = fakeStorage();
    const run = stubStep(indexFor('asset-1', [1]));
    const index = await generateWaveforms(
      { assetId: 'asset-1', objectKey: 'src/a.mp4', technical: technical({ audioTracks: [] }) },
      deps({ storage, run })
    );
    expect(index.streams).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    expect(objects.size).toBe(0);
  });
});

describe('generateWaveforms — re-probe', () => {
  it('overwrites the index and deletes payloads the re-probe orphaned', async () => {
    const before = indexFor('asset-1', [1, 2]);
    const { storage, objects, removed } = fakeStorage({
      [waveformIndexObjectKey('asset-1')]: JSON.stringify(before)
    });
    const after = indexFor('asset-1', [1]);
    const index = await generateWaveforms(
      { assetId: 'asset-1', objectKey: 'src/a.mp4', technical: technical() },
      deps({ storage, run: stubStep(after) })
    );
    expect(index.streams.map((s) => s.index)).toEqual([1]);
    expect(JSON.parse(objects.get(waveformIndexObjectKey('asset-1'))!.toString())).toEqual(after);
    // Stream 2's five payloads are gone; stream 1's are untouched.
    expect(removed.sort()).toEqual(
      WAVEFORM_TIERS.map((t) => waveformPayloadObjectKey('asset-1', 2, t)).sort()
    );
  });

  it('drops a stale index when the re-probe produced no streams', async () => {
    const { storage, removed } = fakeStorage({
      [waveformIndexObjectKey('asset-1')]: JSON.stringify(indexFor('asset-1', [1]))
    });
    await generateWaveforms(
      { assetId: 'asset-1', objectKey: 'src/a.mp4', technical: technical() },
      deps({ storage, run: stubStep({ assetId: 'asset-1', streams: [] }) })
    );
    expect(removed).toContain(waveformIndexObjectKey('asset-1'));
  });
});

describe('generateWaveforms — never throws', () => {
  it('swallows a failing step and returns an empty index', async () => {
    const { storage } = fakeStorage();
    const onError = vi.fn();
    const run = (async () => {
      throw new Error('boom');
    }) as unknown as WaveformStepRunner;
    const index = await generateWaveforms(
      { assetId: 'asset-1', objectKey: 'src/a.mp4', technical: technical() },
      deps({ storage, run, onError })
    );
    expect(index).toEqual({ assetId: 'asset-1', streams: [] });
    expect(onError).toHaveBeenCalled();
  });
});

describe('poll budget (ADR-027 D8.2)', () => {
  it('uses the configured budget when it fits inside the URL TTL', () => {
    const budget = resolveWaveformPollBudgetMs(DEFAULT_WAVEFORM_URL_TTL_SECONDS, undefined, {});
    expect(budget.budgetMs).toBe(DEFAULT_WAVEFORM_POLL_BUDGET_MS);
    expect(budget.clamped).toBe(false);
    // The defaults are exactly 5/6 of the TTL, so nothing is clamped by default.
    expect(budget.ceilingMs).toBe(DEFAULT_WAVEFORM_POLL_BUDGET_MS);
  });

  it('clamps a budget that outlives the presigned URL, and names both vars', () => {
    const budget = resolveWaveformPollBudgetMs(600, DEFAULT_WAVEFORM_POLL_BUDGET_MS);
    expect(budget.clamped).toBe(true);
    expect(budget.budgetMs).toBe(500_000);
    const warning = waveformPollBudgetWarning(budget);
    expect(warning).toContain('WAVEFORM_URL_TTL_SECONDS=600s');
    expect(warning).toContain('WAVEFORM_POLL_BUDGET_SECONDS');
  });

  it('reads the env override in seconds and ignores an unusable value', () => {
    expect(
      resolveWaveformPollBudgetMs(3600, undefined, { WAVEFORM_POLL_BUDGET_SECONDS: '120' }).budgetMs
    ).toBe(120_000);
    expect(
      resolveWaveformPollBudgetMs(3600, undefined, { WAVEFORM_POLL_BUDGET_SECONDS: 'soon' }).budgetMs
    ).toBe(DEFAULT_WAVEFORM_POLL_BUDGET_MS);
  });
});

describe('object-key safety', () => {
  it('refuses an asset id that would escape the waveform prefix', () => {
    expect(() => assertKeySafeAssetId('../../etc')).toThrow(WaveformKeyError);
    expect(() => waveformPayloadObjectKey('a/b', 1, 1)).toThrow(WaveformKeyError);
    expect(() => waveformIndexObjectKey('')).toThrow(WaveformKeyError);
    expect(assertKeySafeAssetId('01JF-abc_1')).toBe('01JF-abc_1');
  });

  it('enumerates every payload key a stored index points at', () => {
    expect(indexedPayloadKeys(indexFor('asset-1', [1, 2])).size).toBe(WAVEFORM_TIERS.length * 2);
    expect(indexedPayloadKeys(undefined).size).toBe(0);
  });
});
