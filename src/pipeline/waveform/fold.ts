// Waveform fold arithmetic — f4/f16/f64/f256 from f1 (issue #1386).
//
// THE SPEC, verbatim (see types.ts for the contract-source note):
//   "Coarser tiers f4, f16, f64 and f256 are folded from f1: min of mins, max
//    of maxes, and RMS as the root of the sample-count-weighted mean of
//    squares."
//
// So for a group of f1 buckets `b_1..b_m`:
//     min  = min(b_i.min)
//     max  = max(b_i.max)
//     rms  = sqrt( SUM(b_i.rms^2 * b_i.sampleCount) / SUM(b_i.sampleCount) )
// The weight is the SAMPLE COUNT, not the bucket count, which matters precisely
// because the grid's buckets are not all the same length: at 48 kHz and
// 30000/1001 an f1 bucket is 1601 or 1602 samples, so an unweighted mean of
// squares would be wrong by the amount the lengths differ.
//
// WHY THE GROUPING IS SOUND. The grid nests exactly: the start of f(N*g) bucket
// `k` is `floor(k*N*g*sr*den/num)`, which is the start of fN bucket `k*g`. So
// folding `g` consecutive fN buckets lands on an f(N*g) boundary with no
// remainder, and folding is associative under sample-count weights — f16 folded
// from f4 is bit-for-bit the same min/max and the same weighted mean of squares
// as f16 folded directly from f1. `foldChainFromF1` relies on that; the
// equivalence is pinned by a test.

import {
  EMPTY_BUCKET,
  framesPerBucketForTier,
  FOLDED_WAVEFORM_TIERS,
  WaveformError,
  WAVEFORM_TIERS,
  type FoldedWaveformTier,
  type WaveformBucket,
  type WaveformTier
} from './types.js';

/**
 * Folds one group of buckets into a single bucket.
 *
 * Buckets with `sampleCount === 0` contribute NOTHING — they are gaps, and
 * their `{ min: 0, max: 0 }` would otherwise pull a group's min up or its max
 * down toward silence. A group with no samples at all folds to `EMPTY_BUCKET`.
 */
export function foldBucketGroup(group: readonly WaveformBucket[]): WaveformBucket {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  let weightedSquares = 0;
  let sampleCount = 0;

  for (const bucket of group) {
    if (bucket.sampleCount <= 0) {
      continue;
    }
    if (bucket.min < min) {
      min = bucket.min;
    }
    if (bucket.max > max) {
      max = bucket.max;
    }
    weightedSquares += bucket.rms * bucket.rms * bucket.sampleCount;
    sampleCount += bucket.sampleCount;
  }

  if (sampleCount === 0) {
    return EMPTY_BUCKET;
  }
  return {
    min,
    max,
    rms: Math.sqrt(weightedSquares / sampleCount),
    sampleCount
  };
}

/**
 * Folds `buckets` in consecutive groups of `groupSize`. The final group may be
 * short (a stream rarely ends on a f256 boundary); it is folded from whatever
 * buckets it has, so the coarse tier still covers the whole stream.
 */
export function foldBuckets(
  buckets: readonly WaveformBucket[],
  groupSize: number
): WaveformBucket[] {
  if (!Number.isSafeInteger(groupSize) || groupSize <= 0) {
    throw new WaveformError(`groupSize must be a positive safe integer, got ${String(groupSize)}`);
  }
  const folded: WaveformBucket[] = [];
  for (let start = 0; start < buckets.length; start += groupSize) {
    folded.push(foldBucketGroup(buckets.slice(start, start + groupSize)));
  }
  return folded;
}

/** Folds f1 buckets straight into the named tier (f1 returns a copy). */
export function foldF1ToTier(
  f1Buckets: readonly WaveformBucket[],
  tier: WaveformTier
): WaveformBucket[] {
  const groupSize = framesPerBucketForTier(tier);
  if (groupSize === 1) {
    return [...f1Buckets];
  }
  return foldBuckets(f1Buckets, groupSize);
}

/**
 * Every tier for one channel, folded from f1. Each coarse tier is folded
 * DIRECTLY from f1 (the literal reading of the spec); `foldChainFromF1`
 * produces the same values via the cheaper cascade.
 */
export function foldAllTiersFromF1(
  f1Buckets: readonly WaveformBucket[]
): Record<WaveformTier, WaveformBucket[]> {
  const result = {} as Record<WaveformTier, WaveformBucket[]>;
  for (const tier of WAVEFORM_TIERS) {
    result[tier] = foldF1ToTier(f1Buckets, tier);
  }
  return result;
}

/**
 * Every tier for one channel, folded as a CASCADE: f4 from f1, f16 from f4,
 * f64 from f16, f256 from f64 — each step a fold of 4. Mathematically identical
 * to `foldAllTiersFromF1` (see the associativity note at the top of this file)
 * but it touches O(n * 4/3) buckets instead of O(n * 4).
 */
export function foldChainFromF1(
  f1Buckets: readonly WaveformBucket[]
): Record<WaveformTier, WaveformBucket[]> {
  const result = {} as Record<WaveformTier, WaveformBucket[]>;
  result.f1 = [...f1Buckets];
  let previousTier: WaveformTier = 'f1';
  for (const tier of FOLDED_WAVEFORM_TIERS) {
    const step = framesPerBucketForTier(tier) / framesPerBucketForTier(previousTier);
    result[tier] = foldBuckets(result[previousTier], step);
    previousTier = tier;
  }
  return result;
}

/** `foldF1ToTier` applied per channel, preserving channel order. */
export function foldChannelsF1ToTier(
  channels: readonly (readonly WaveformBucket[])[],
  tier: WaveformTier
): WaveformBucket[][] {
  return channels.map((channel) => foldF1ToTier(channel, tier));
}

/** `foldChainFromF1` applied per channel: `[tier][channel][bucket]`. */
export function foldChannelsAllTiers(
  channels: readonly (readonly WaveformBucket[])[]
): Record<WaveformTier, WaveformBucket[][]> {
  const perChannel = channels.map((channel) => foldChainFromF1(channel));
  const result = {} as Record<WaveformTier, WaveformBucket[][]>;
  for (const tier of WAVEFORM_TIERS) {
    result[tier] = perChannel.map((tiers) => tiers[tier]);
  }
  return result;
}

export type { FoldedWaveformTier };
