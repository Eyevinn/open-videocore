// Unit tests for the waveform bucket grid (issue #1386).
//
// Pure arithmetic: no I/O, no fakes. The acceptance bullets covered here are
//   - "48 kHz at 30000/1001, where buckets are 1601 or 1602 samples and the
//      last boundary is within one sample of the stream end", and
//   - "no drift over a one-hour asset".
// The cross-checks are deliberately INDEPENDENT of the implementation: the
// closed-form boundary `floor(k*N*sr*den/num)` is compared against an
// incremental exact-numerator accumulator, which is a different algorithm that
// happens to agree only if neither drifts.

import { describe, expect, it } from 'vitest';

import {
  bucketBoundaries,
  bucketCountForSamples,
  bucketIndexForSample,
  bucketRange,
  bucketStartSample,
  bucketStartSampleBig,
  clippedBucketRange,
  resolveBucketGrid,
  tierBucketGrid
} from './bucket-grid.js';
import { NOMINAL_AUDIO_ONLY_FRAME_RATE, WaveformError } from './types.js';

const RATE_2997 = { num: 30000, den: 1001 } as const;
const SAMPLE_RATE = 48000;

/** One hour of 29.97 fps drop-frame timecode is exactly 107,892 frames. */
const ONE_HOUR_FRAMES = 107892;

describe('resolveBucketGrid', () => {
  it('defaults an audio-only asset to the nominal 25/1 rate', () => {
    const grid = resolveBucketGrid({ framesPerBucket: 1, sampleRate: 48000 });
    expect(grid.rate).toEqual(NOMINAL_AUDIO_ONLY_FRAME_RATE);
    // 48000 * 1 / 25 = 1920 samples, exactly, for every bucket.
    expect(bucketRange(grid, 0).sampleCount).toBe(1920);
    expect(bucketRange(grid, 123456).sampleCount).toBe(1920);
    expect(bucketStartSample(grid, 250)).toBe(480000);
  });

  it('rejects a non-integer or non-positive grid', () => {
    expect(() => resolveBucketGrid({ framesPerBucket: 0, sampleRate: 48000 })).toThrow(
      WaveformError
    );
    expect(() => resolveBucketGrid({ framesPerBucket: 1.5, sampleRate: 48000 })).toThrow(
      WaveformError
    );
    expect(() => resolveBucketGrid({ framesPerBucket: 1, sampleRate: -48000 })).toThrow(
      WaveformError
    );
    expect(() =>
      resolveBucketGrid({ framesPerBucket: 1, sampleRate: 48000, rate: { num: 30000, den: 0 } })
    ).toThrow(WaveformError);
    const grid = tierBucketGrid('f1', SAMPLE_RATE, RATE_2997);
    expect(() => bucketStartSample(grid, -1)).toThrow(WaveformError);
  });
});

describe('48 kHz at 30000/1001 (acceptance)', () => {
  const f1 = tierBucketGrid('f1', SAMPLE_RATE, RATE_2997);

  it('places the first boundaries exactly on floor(k * 1601.6)', () => {
    // 48000 * 1001 / 30000 = 1601.6 samples per frame.
    expect(bucketBoundaries(f1, 5)).toEqual([0, 1601, 3203, 4804, 6406, 8008]);
  });

  it('gives every bucket 1601 or 1602 samples, and uses both', () => {
    const seen = new Set<number>();
    for (let k = 0; k < 50000; k += 1) {
      const { sampleCount } = bucketRange(f1, k);
      expect(sampleCount === 1601 || sampleCount === 1602).toBe(true);
      seen.add(sampleCount);
    }
    expect([...seen].sort((a, b) => a - b)).toEqual([1601, 1602]);
  });

  it('lands the last boundary within one sample of the stream end', () => {
    // A stream of whole frames: its exact sample count is frames * 1601.6.
    const exactSamples = (BigInt(ONE_HOUR_FRAMES) * 48000n * 1001n) / 30000n;
    const totalSamples = Number(exactSamples);
    expect(totalSamples).toBe(172799827);

    const bucketCount = bucketCountForSamples(f1, totalSamples);
    expect(bucketCount).toBe(ONE_HOUR_FRAMES);

    const lastBoundary = bucketStartSample(f1, bucketCount);
    expect(Math.abs(lastBoundary - totalSamples)).toBeLessThanOrEqual(1);
    // The preceding boundary is strictly inside the stream, so no bucket is
    // wasted and none is dropped.
    expect(bucketStartSample(f1, bucketCount - 1)).toBeLessThan(totalSamples);
  });

  it('lands the last boundary within one sample of the end for every whole-frame length', () => {
    for (let frames = 1; frames <= 5000; frames += 1) {
      // Two independent readings of "how many samples are in `frames` frames":
      // the floor (what a decoder that drops the partial sample emits) and the
      // nearest integer (what one that rounds emits). The grid's last boundary
      // must sit within one sample of either.
      const scaled = BigInt(frames) * 48000n * 1001n;
      const flooredSamples = Number(scaled / 30000n);
      const roundedSamples = Number((scaled * 2n + 30000n) / 60000n);

      const bucketCount = bucketCountForSamples(f1, flooredSamples);
      expect(bucketCount).toBe(frames);
      const lastBoundary = bucketStartSample(f1, bucketCount);
      expect(lastBoundary).toBe(flooredSamples);
      expect(Math.abs(lastBoundary - roundedSamples)).toBeLessThanOrEqual(1);
    }
  });

  it('maps samples back to their bucket', () => {
    for (const k of [0, 1, 2, 3, 999, 107891]) {
      const { start, end } = bucketRange(f1, k);
      expect(bucketIndexForSample(f1, start)).toBe(k);
      expect(bucketIndexForSample(f1, end - 1)).toBe(k);
      expect(bucketIndexForSample(f1, end)).toBe(k + 1);
    }
  });

  it('clips the final partial bucket to the stream end', () => {
    const totalSamples = 5000; // inside bucket 3 ([4804, 6406))
    expect(bucketCountForSamples(f1, totalSamples)).toBe(4);
    expect(clippedBucketRange(f1, 3, totalSamples)).toEqual({
      start: 4804,
      end: 5000,
      sampleCount: 196
    });
    expect(clippedBucketRange(f1, 4, totalSamples)).toEqual({
      start: 5000,
      end: 5000,
      sampleCount: 0
    });
  });

  it('counts zero buckets for an empty stream', () => {
    expect(bucketCountForSamples(f1, 0)).toBe(0);
  });
});

describe('no drift over a one-hour asset (acceptance)', () => {
  const f1 = tierBucketGrid('f1', SAMPLE_RATE, RATE_2997);

  it('matches an independent exact accumulator at every one of the 107,892 boundaries', () => {
    // Independent algorithm: accumulate the exact NUMERATOR (k * sr * den) and
    // divide only when a boundary is read, so nothing is ever rounded twice.
    const perBucketNumerator = 48000n * 1001n;
    const denominator = 30000n;
    let numerator = 0n;
    let previous = 0;
    let longBuckets = 0;

    for (let k = 0; k <= ONE_HOUR_FRAMES; k += 1) {
      const expected = numerator / denominator;
      expect(bucketStartSampleBig(f1, k)).toBe(expected);
      const start = Number(expected);
      if (k > 0) {
        const delta = start - previous;
        expect(delta === 1601 || delta === 1602).toBe(true);
        if (delta === 1602) {
          longBuckets += 1;
        }
      }
      previous = start;
      numerator += perBucketNumerator;
    }

    // The last boundary is the stream end itself (172,799,827 samples), i.e.
    // the grid has neither gained nor lost a sample over the hour.
    expect(previous).toBe(172799827);
    // 107,892 buckets summing to 172,799,827 samples requires exactly 64,735 of
    // them to be 1602 long; that distribution is what keeps the grid locked.
    expect(longBuckets).toBe(64735);
    expect(1601 * (ONE_HOUR_FRAMES - longBuckets) + 1602 * longBuckets).toBe(172799827);
  });

  it('shows what a fixed integer bucket length would cost (why BigInt is used)', () => {
    // A 1601-sample fixed grid is short by 64,735 samples after an hour, about
    // 1.35 s of audio: the failure mode this module exists to avoid.
    const fixedGridEnd = 1601 * ONE_HOUR_FRAMES;
    expect(bucketStartSample(f1, ONE_HOUR_FRAMES) - fixedGridEnd).toBe(64735);
    expect((64735 / SAMPLE_RATE).toFixed(2)).toBe('1.35');
  });

  it('is drift-free at other awkward rate/sample-rate pairs', () => {
    const cases = [
      // 44100 * 1001 / 24000 = 1839.3375 samples per frame.
      { sampleRate: 44100, rate: { num: 24000, den: 1001 }, lengths: [1839, 1840] },
      { sampleRate: 48000, rate: { num: 24000, den: 1001 }, lengths: [2002] },
      { sampleRate: 44100, rate: { num: 30000, den: 1001 }, lengths: [1471, 1472] }
    ];
    for (const testCase of cases) {
      const grid = tierBucketGrid('f1', testCase.sampleRate, testCase.rate);
      const frames = 30000;
      let previous = 0;
      for (let k = 1; k <= frames; k += 1) {
        const start = bucketStartSample(grid, k);
        const delta = start - previous;
        expect(testCase.lengths).toContain(delta);
        previous = start;
      }
      // The accumulated boundary still equals the closed form exactly.
      const expected = Number(
        (BigInt(frames) * BigInt(testCase.sampleRate) * BigInt(testCase.rate.den)) /
          BigInt(testCase.rate.num)
      );
      expect(previous).toBe(expected);
    }
  });
});

describe('tier nesting', () => {
  it('starts coarse tier bucket k exactly on the f1 boundary it folds from', () => {
    const f1 = tierBucketGrid('f1', SAMPLE_RATE, RATE_2997);
    const tiers = [
      { tier: 'f4', n: 4 },
      { tier: 'f16', n: 16 },
      { tier: 'f64', n: 64 },
      { tier: 'f256', n: 256 }
    ] as const;
    for (const { tier, n } of tiers) {
      const grid = tierBucketGrid(tier, SAMPLE_RATE, RATE_2997);
      for (const k of [0, 1, 2, 7, 421]) {
        expect(bucketStartSample(grid, k)).toBe(bucketStartSample(f1, k * n));
        // A coarse bucket spans exactly the f1 buckets it folds.
        expect(bucketRange(grid, k).sampleCount).toBe(
          bucketStartSample(f1, (k + 1) * n) - bucketStartSample(f1, k * n)
        );
      }
    }
  });

  it('keeps the coarse bucket counts consistent with the f1 count', () => {
    const totalSamples = 172799827;
    const f1Count = bucketCountForSamples(tierBucketGrid('f1', SAMPLE_RATE, RATE_2997), totalSamples);
    for (const [tier, n] of [
      ['f4', 4],
      ['f16', 16],
      ['f64', 64],
      ['f256', 256]
    ] as const) {
      const count = bucketCountForSamples(tierBucketGrid(tier, SAMPLE_RATE, RATE_2997), totalSamples);
      expect(count).toBe(Math.ceil(f1Count / n));
    }
  });
});
