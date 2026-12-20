// Unit tests for the waveform fold arithmetic (issue #1386).
//
// Covers the acceptance bullet "the exact f4 fold of four f1 buckets" with
// hand-computable numbers, plus the properties the coarse tiers depend on:
// sample-count weighting (buckets are 1601 OR 1602 samples, so the weighting is
// not cosmetic), gap handling, and the cascade/direct equivalence.

import { describe, expect, it } from 'vitest';

import {
  foldAllTiersFromF1,
  foldBucketGroup,
  foldBuckets,
  foldChainFromF1,
  foldChannelsAllTiers,
  foldF1ToTier
} from './fold.js';
import { EMPTY_BUCKET, WaveformError, type WaveformBucket } from './types.js';

/** Four f1 buckets with 48 kHz @ 30000/1001 lengths and round statistics. */
const FOUR_F1_BUCKETS: WaveformBucket[] = [
  { min: -1000, max: 900, rms: 100, sampleCount: 1601 },
  { min: -2000, max: 1800, rms: 200, sampleCount: 1602 },
  { min: -500, max: 400, rms: 300, sampleCount: 1601 },
  { min: -1500, max: 1700, rms: 400, sampleCount: 1602 }
];

describe('exact f4 fold of four f1 buckets (acceptance)', () => {
  it('takes min of mins, max of maxes and the sample-count-weighted RMS', () => {
    const [f4] = foldF1ToTier(FOUR_F1_BUCKETS, 'f4');

    expect(f4.min).toBe(-2000);
    expect(f4.max).toBe(1800);
    expect(f4.sampleCount).toBe(1601 + 1602 + 1601 + 1602);
    expect(f4.sampleCount).toBe(6406);

    // Expected RMS written out longhand from the spec formula, independent of
    // the implementation:
    //   sqrt( (100^2*1601 + 200^2*1602 + 300^2*1601 + 400^2*1602) / 6406 )
    const weightedSquares =
      100 * 100 * 1601 + 200 * 200 * 1602 + 300 * 300 * 1601 + 400 * 400 * 1602;
    expect(weightedSquares).toBe(480_500_000);
    const expectedRms = Math.sqrt(weightedSquares / 6406);
    expect(expectedRms).toBeCloseTo(273.8755, 4);
    expect(f4.rms).toBeCloseTo(expectedRms, 12);
  });

  it('weights by sample count, not by bucket count', () => {
    // The unweighted mean of squares would give a measurably different answer,
    // which is what makes the weighting load-bearing on a 1601/1602 grid.
    const unweighted = Math.sqrt((100 * 100 + 200 * 200 + 300 * 300 + 400 * 400) / 4);
    const [f4] = foldF1ToTier(FOUR_F1_BUCKETS, 'f4');
    expect(f4.rms).not.toBeCloseTo(unweighted, 3);

    // With equal sample counts the two agree, which pins the formula from the
    // other side.
    const equal = FOUR_F1_BUCKETS.map((bucket) => ({ ...bucket, sampleCount: 1600 }));
    expect(foldBucketGroup(equal).rms).toBeCloseTo(unweighted, 12);
  });

  it('produces one f4 bucket from exactly four f1 buckets', () => {
    expect(foldF1ToTier(FOUR_F1_BUCKETS, 'f4')).toHaveLength(1);
    expect(foldBuckets([...FOUR_F1_BUCKETS, ...FOUR_F1_BUCKETS], 4)).toHaveLength(2);
  });
});

describe('foldBucketGroup', () => {
  it('ignores empty buckets so a gap cannot pull min up or max down', () => {
    const folded = foldBucketGroup([
      EMPTY_BUCKET,
      { min: -3000, max: -1000, rms: 2000, sampleCount: 1601 },
      EMPTY_BUCKET
    ]);
    expect(folded).toEqual({ min: -3000, max: -1000, rms: 2000, sampleCount: 1601 });
  });

  it('folds an all-empty group to the empty bucket', () => {
    expect(foldBucketGroup([])).toEqual(EMPTY_BUCKET);
    expect(foldBucketGroup([EMPTY_BUCKET, EMPTY_BUCKET])).toEqual(EMPTY_BUCKET);
  });

  it('is idempotent for a single bucket', () => {
    const only = { min: -7, max: 9, rms: 3.5, sampleCount: 1602 };
    expect(foldBucketGroup([only])).toEqual(only);
  });
});

describe('foldBuckets', () => {
  it('folds a short final group from the buckets it has', () => {
    const folded = foldBuckets(FOUR_F1_BUCKETS.slice(0, 3), 4);
    expect(folded).toHaveLength(1);
    expect(folded[0].sampleCount).toBe(1601 + 1602 + 1601);
    expect(folded[0].min).toBe(-2000);
  });

  it('rejects a bad group size', () => {
    expect(() => foldBuckets(FOUR_F1_BUCKETS, 0)).toThrow(WaveformError);
    expect(() => foldBuckets(FOUR_F1_BUCKETS, 2.5)).toThrow(WaveformError);
  });

  it('returns nothing for no buckets', () => {
    expect(foldBuckets([], 4)).toEqual([]);
  });
});

describe('all tiers', () => {
  // A deterministic pseudo-random f1 run on the real 1601/1602 length pattern.
  const f1: WaveformBucket[] = [];
  let seed = 20260613;
  // MINSTD: every intermediate stays below 2^53, so the sequence is exact and
  // reproducible rather than quietly rounded.
  const next = (): number => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  };
  for (let k = 0; k < 1000; k += 1) {
    const peak = Math.round(next() * 32767);
    f1.push({
      min: -peak,
      max: Math.round(peak * next()),
      rms: peak * 0.4,
      sampleCount: k % 5 === 0 ? 1602 : 1601
    });
  }

  it('gives the tiers the expected bucket counts', () => {
    const tiers = foldAllTiersFromF1(f1);
    expect(tiers.f1).toHaveLength(1000);
    expect(tiers.f4).toHaveLength(250);
    expect(tiers.f16).toHaveLength(63);
    expect(tiers.f64).toHaveLength(16);
    expect(tiers.f256).toHaveLength(4);
  });

  it('folds the cascade to the same values as folding each tier from f1', () => {
    const direct = foldAllTiersFromF1(f1);
    const cascade = foldChainFromF1(f1);
    for (const tier of ['f1', 'f4', 'f16', 'f64', 'f256'] as const) {
      expect(cascade[tier]).toHaveLength(direct[tier].length);
      for (let k = 0; k < direct[tier].length; k += 1) {
        expect(cascade[tier][k].min).toBe(direct[tier][k].min);
        expect(cascade[tier][k].max).toBe(direct[tier][k].max);
        expect(cascade[tier][k].sampleCount).toBe(direct[tier][k].sampleCount);
        expect(cascade[tier][k].rms).toBeCloseTo(direct[tier][k].rms, 9);
      }
    }
  });

  it('conserves the total sample count and the energy at every tier', () => {
    const totalSamples = f1.reduce((sum, bucket) => sum + bucket.sampleCount, 0);
    const totalEnergy = f1.reduce(
      (sum, bucket) => sum + bucket.rms * bucket.rms * bucket.sampleCount,
      0
    );
    const tiers = foldChainFromF1(f1);
    for (const tier of ['f1', 'f4', 'f16', 'f64', 'f256'] as const) {
      const buckets = tiers[tier];
      expect(buckets.reduce((sum, bucket) => sum + bucket.sampleCount, 0)).toBe(totalSamples);
      expect(
        buckets.reduce((sum, bucket) => sum + bucket.rms * bucket.rms * bucket.sampleCount, 0)
      ).toBeCloseTo(totalEnergy, 0);
      // A coarse tier can never be narrower than the finest one.
      expect(Math.min(...buckets.map((bucket) => bucket.min))).toBe(
        Math.min(...f1.map((bucket) => bucket.min))
      );
      expect(Math.max(...buckets.map((bucket) => bucket.max))).toBe(
        Math.max(...f1.map((bucket) => bucket.max))
      );
    }
  });

  it('folds channels independently', () => {
    const left = FOUR_F1_BUCKETS;
    const right = FOUR_F1_BUCKETS.map((bucket) => ({ ...bucket, max: bucket.max + 10 }));
    const tiers = foldChannelsAllTiers([left, right]);
    expect(tiers.f4).toHaveLength(2);
    expect(tiers.f4[0][0].max).toBe(1800);
    expect(tiers.f4[1][0].max).toBe(1810);
  });
});
