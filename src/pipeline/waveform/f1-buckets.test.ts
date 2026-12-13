// Unit tests for the PCM / stats -> f1 bucket adapter (issue #1386).
//
// Two kinds of case: hand-computable ones on a toy grid (100 Hz at 25/1 = 4
// samples per bucket, so every expectation can be verified by eye), and the
// real 48 kHz @ 30000/1001 grid, where a single marker sample proves that the
// 1601/1602 boundaries are the ones actually used to slice the PCM.

import { describe, expect, it } from 'vitest';

import { f1BucketsFromPcm, f1BucketsFromStats, toF1Buckets } from './f1-buckets.js';
import { foldF1ToTier } from './fold.js';
import { decodeOmwf, encodeOmwf } from './codec.js';
import { EMPTY_BUCKET, WaveformError } from './types.js';

describe('f1BucketsFromPcm', () => {
  it('buckets mono int16 PCM on a 4-sample grid', () => {
    // 100 Hz at the nominal 25/1 rate: exactly 4 samples per f1 bucket.
    const result = f1BucketsFromPcm({
      kind: 'pcm',
      samples: Int16Array.from([1, -2, 3, -4, 5, 6, -7, 8]),
      channelCount: 1,
      sampleRate: 100
    });
    expect(result.totalSamples).toBe(8);
    expect(result.grid).toEqual({ framesPerBucket: 1, sampleRate: 100, rate: { num: 25, den: 1 } });
    expect(result.channels).toHaveLength(1);
    expect(result.channels[0]).toHaveLength(2);
    expect(result.channels[0][0]).toEqual({
      min: -4,
      max: 3,
      rms: Math.sqrt((1 + 4 + 9 + 16) / 4),
      sampleCount: 4
    });
    expect(result.channels[0][1]).toEqual({
      min: -7,
      max: 8,
      rms: Math.sqrt((25 + 36 + 49 + 64) / 4),
      sampleCount: 4
    });
  });

  it('separates interleaved channels', () => {
    const result = f1BucketsFromPcm({
      kind: 'pcm',
      // L, R, L, R, ... two buckets of 4 samples per channel.
      samples: Int16Array.from([1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6, 7, -7, 8, -8]),
      channelCount: 2,
      sampleRate: 100
    });
    expect(result.totalSamples).toBe(8);
    expect(result.channels[0][0]).toMatchObject({ min: 1, max: 4, sampleCount: 4 });
    expect(result.channels[1][0]).toMatchObject({ min: -4, max: -1, sampleCount: 4 });
    expect(result.channels[0][1]).toMatchObject({ min: 5, max: 8 });
    expect(result.channels[1][1]).toMatchObject({ min: -8, max: -5 });
  });

  it('reads planar channels when told to', () => {
    const result = f1BucketsFromPcm({
      kind: 'pcm',
      // channel 0: 1..4, channel 1: -1..-4
      samples: Int16Array.from([1, 2, 3, 4, -1, -2, -3, -4]),
      channelCount: 2,
      sampleRate: 100,
      layout: 'planar'
    });
    expect(result.channels[0][0]).toMatchObject({ min: 1, max: 4 });
    expect(result.channels[1][0]).toMatchObject({ min: -4, max: -1 });
  });

  it('scales normalised float PCM into int16 sample units', () => {
    const result = f1BucketsFromPcm({
      kind: 'pcm',
      // Includes an out-of-range sample (1.5), which clamps rather than wraps.
      samples: Float32Array.from([0.5, -1, 0, 1.5]),
      channelCount: 1,
      sampleRate: 100
    });
    expect(result.channels[0][0].min).toBe(-32767);
    expect(result.channels[0][0].max).toBe(32767);
  });

  it('slices the real 48 kHz @ 30000/1001 grid at 1601/1602 samples', () => {
    const totalSamples = 6406; // four f1 buckets: 0, 1601, 3203, 4804, 6406
    const samples = new Int16Array(totalSamples);
    samples[1601] = 30000; // first sample of bucket 1
    samples[3202] = -20000; // last sample of bucket 1

    const result = f1BucketsFromPcm({
      kind: 'pcm',
      samples,
      channelCount: 1,
      sampleRate: 48000,
      rate: { num: 30000, den: 1001 }
    });
    expect(result.channels[0].map((bucket) => bucket.sampleCount)).toEqual([
      1601, 1602, 1601, 1602
    ]);
    expect(result.channels[0][0]).toMatchObject({ min: 0, max: 0, rms: 0 });
    expect(result.channels[0][1]).toMatchObject({ min: -20000, max: 30000 });
    expect(result.channels[0][1].rms).toBeCloseTo(
      Math.sqrt((30000 * 30000 + 20000 * 20000) / 1602),
      10
    );
    expect(result.channels[0][2]).toMatchObject({ min: 0, max: 0 });
  });

  it('clips the final partial bucket to the samples it has', () => {
    const result = f1BucketsFromPcm({
      kind: 'pcm',
      samples: Int16Array.from([1, 2, 3, 4, 5, 6]),
      channelCount: 1,
      sampleRate: 100
    });
    expect(result.channels[0]).toHaveLength(2);
    expect(result.channels[0][1]).toEqual({
      min: 5,
      max: 6,
      rms: Math.sqrt((25 + 36) / 2),
      sampleCount: 2
    });
  });

  it('returns no buckets for no samples, and rejects a ragged interleave', () => {
    const empty = f1BucketsFromPcm({
      kind: 'pcm',
      samples: new Int16Array(0),
      channelCount: 2,
      sampleRate: 100
    });
    expect(empty.channels).toEqual([[], []]);
    expect(() =>
      f1BucketsFromPcm({
        kind: 'pcm',
        samples: Int16Array.from([1, 2, 3]),
        channelCount: 2,
        sampleRate: 100
      })
    ).toThrow(WaveformError);
  });
});

describe('f1BucketsFromStats', () => {
  it('passes grid-aligned segments straight through', () => {
    const result = f1BucketsFromStats({
      kind: 'stats',
      channels: [
        [
          { startSample: 0, sampleCount: 4, min: -4, max: 3, rms: 2 },
          { startSample: 4, sampleCount: 4, min: -7, max: 8, rms: 4 }
        ]
      ],
      sampleRate: 100
    });
    expect(result.totalSamples).toBe(8);
    expect(result.channels[0]).toEqual([
      { min: -4, max: 3, rms: 2, sampleCount: 4 },
      { min: -7, max: 8, rms: 4, sampleCount: 4 }
    ]);
  });

  it('apportions a segment that straddles an f1 boundary', () => {
    const result = f1BucketsFromStats({
      kind: 'stats',
      channels: [
        [
          { startSample: 0, sampleCount: 2, min: -1, max: 1, rms: 1 },
          // Covers samples 2..5, i.e. the last 2 of bucket 0 and the first 2 of
          // bucket 1.
          { startSample: 2, sampleCount: 4, min: -10, max: 10, rms: 10 }
        ]
      ],
      sampleRate: 100,
      totalSamples: 8
    });
    expect(result.channels[0]).toHaveLength(2);
    // Bucket 0: min/max widened by the straddling segment, energy apportioned
    // over the 2 samples it contributes: (1^2 * 2 + 10^2 * 2) / 4.
    expect(result.channels[0][0]).toEqual({
      min: -10,
      max: 10,
      rms: Math.sqrt((1 * 1 * 2 + 10 * 10 * 2) / 4),
      sampleCount: 4
    });
    // Bucket 1 only has the 2 covered samples; samples 6 and 7 were never
    // measured, so they are not counted.
    expect(result.channels[0][1]).toEqual({ min: -10, max: 10, rms: 10, sampleCount: 2 });
  });

  it('leaves an uncovered bucket empty', () => {
    const result = f1BucketsFromStats({
      kind: 'stats',
      channels: [[{ startSample: 8, sampleCount: 4, min: -2, max: 2, rms: 2 }]],
      sampleRate: 100
    });
    expect(result.channels[0]).toHaveLength(3);
    expect(result.channels[0][0]).toEqual(EMPTY_BUCKET);
    expect(result.channels[0][1]).toEqual(EMPTY_BUCKET);
    expect(result.channels[0][2]).toMatchObject({ min: -2, max: 2, sampleCount: 4 });
  });

  it('rejects overlapping or descending segments and an empty channel list', () => {
    expect(() =>
      f1BucketsFromStats({
        kind: 'stats',
        channels: [
          [
            { startSample: 0, sampleCount: 4, min: 0, max: 0, rms: 0 },
            { startSample: 3, sampleCount: 4, min: 0, max: 0, rms: 0 }
          ]
        ],
        sampleRate: 100
      })
    ).toThrow(/non-overlapping/);
    expect(() => f1BucketsFromStats({ kind: 'stats', channels: [], sampleRate: 100 })).toThrow(
      WaveformError
    );
  });
});

describe('toF1Buckets', () => {
  it('dispatches on kind', () => {
    const pcm = toF1Buckets({
      kind: 'pcm',
      samples: Int16Array.from([1, -2, 3, -4]),
      channelCount: 1,
      sampleRate: 100
    });
    expect(pcm.channels[0][0]).toMatchObject({ min: -4, max: 3 });

    const stats = toF1Buckets({
      kind: 'stats',
      channels: [[{ startSample: 0, sampleCount: 4, min: -4, max: 3, rms: 1 }]],
      sampleRate: 100
    });
    expect(stats.channels[0][0]).toMatchObject({ min: -4, max: 3 });
  });

  it('feeds the whole pipeline: PCM -> f1 -> f4 fold -> OMWF -> decode', () => {
    const totalSamples = 6406;
    const samples = new Int16Array(totalSamples);
    for (let s = 0; s < totalSamples; s += 1) {
      samples[s] = s % 2 === 0 ? 10000 : -10000;
    }
    const f1 = toF1Buckets({
      kind: 'pcm',
      samples,
      channelCount: 1,
      sampleRate: 48000,
      rate: { num: 30000, den: 1001 }
    });
    const f4 = foldF1ToTier(f1.channels[0], 'f4');
    expect(f4).toHaveLength(1);
    expect(f4[0]).toMatchObject({ min: -10000, max: 10000, sampleCount: 6406 });
    expect(f4[0].rms).toBeCloseTo(10000, 6);

    const decoded = decodeOmwf(
      encodeOmwf({
        channels: [f4],
        framesPerBucket: 4,
        sampleRate: 48000,
        rate: { num: 30000, den: 1001 }
      }),
      { totalSamples }
    );
    expect(decoded.channels[0][0]).toEqual({
      min: -10000,
      max: 10000,
      rms: 10000,
      sampleCount: 6406
    });
  });
});
