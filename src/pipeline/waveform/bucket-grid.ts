// Waveform bucket grid — which PCM samples belong to which bucket (issue #1386).
//
// THE SPEC, verbatim (see types.ts for the contract-source note):
//   "Bucket `k` of tier `fN` covers samples
//    `[floor(k*N*sr*den/num), floor((k+1)*N*sr*den/num))`. Use BigInt or safe
//    64-bit integer arithmetic, with no cumulative drift. Audio-only assets use
//    a nominal 25/1."
//
// WHY BIGINT AND NOT AN ACCUMULATOR. The bucket length is a RATIONAL number of
// samples: at 48 kHz and 30000/1001 it is 48000 * 1001 / 30000 = 1601.6 samples
// per frame. Two tempting implementations both drift:
//   - a fixed integer length (1601, or 1602) drifts linearly — 0.6 samples per
//     frame is 64,735 samples (~1.35 s) over a one-hour asset, so the waveform
//     slides visibly out of sync with the player's timeline;
//   - a float accumulator (`start += 1601.6`) drifts by accumulated binary
//     rounding error and, worse, can land on the wrong side of a `floor()` at
//     a boundary that is mathematically exact.
// Every boundary here is instead computed CLOSED-FORM from k, in exact integer
// arithmetic: `start(k) = (k * N * sr * den) / num` as a BigInt division, which
// truncates toward zero and so IS `floor` for the non-negative values involved.
// No state carries from one bucket to the next, so there is nothing to drift.
// Products can exceed 2^53 (an hour at 48 kHz is already 5.18e12 before the
// division), which is the other reason the intermediate type is BigInt; results
// are converted back to `number` only after a safe-integer check.

import {
  assertFrameRate,
  assertNonNegativeInteger,
  assertPositiveInteger,
  framesPerBucketForTier,
  NOMINAL_AUDIO_ONLY_FRAME_RATE,
  WaveformError,
  type FrameRate,
  type WaveformTier
} from './types.js';

/** A bucket grid as callers describe it; `rate` defaults to the nominal 25/1. */
export interface BucketGridSpec {
  /** N of tier fN: samples per bucket = N * sampleRate * den / num. */
  readonly framesPerBucket: number;
  /** Audio sample rate in Hz, e.g. 48000. */
  readonly sampleRate: number;
  /** Video frame rate; omit (or pass undefined) for an audio-only asset. */
  readonly rate?: FrameRate;
}

/** A validated grid with the rate resolved. */
export interface BucketGrid {
  readonly framesPerBucket: number;
  readonly sampleRate: number;
  readonly rate: FrameRate;
}

/** Validates a spec and resolves the audio-only default rate (25/1). */
export function resolveBucketGrid(spec: BucketGridSpec): BucketGrid {
  assertPositiveInteger('framesPerBucket', spec.framesPerBucket);
  assertPositiveInteger('sampleRate', spec.sampleRate);
  const rate = spec.rate ?? NOMINAL_AUDIO_ONLY_FRAME_RATE;
  assertFrameRate(rate);
  return { framesPerBucket: spec.framesPerBucket, sampleRate: spec.sampleRate, rate };
}

/** The grid of a named tier. */
export function tierBucketGrid(
  tier: WaveformTier,
  sampleRate: number,
  rate?: FrameRate
): BucketGrid {
  return resolveBucketGrid({ framesPerBucket: framesPerBucketForTier(tier), sampleRate, rate });
}

/**
 * Numerator/denominator of the exact bucket length in samples:
 * `length = N * sr * den / num`. Exposed so callers (and tests) can do their
 * own exact arithmetic without re-deriving the formula.
 */
export function bucketLengthRatio(grid: BucketGrid): { num: bigint; den: bigint } {
  return {
    num: BigInt(grid.framesPerBucket) * BigInt(grid.sampleRate) * BigInt(grid.rate.den),
    den: BigInt(grid.rate.num)
  };
}

function toSafeNumber(what: string, value: bigint): number {
  const asNumber = Number(value);
  if (!Number.isSafeInteger(asNumber)) {
    throw new WaveformError(`${what} (${value.toString()}) exceeds the safe integer range`);
  }
  return asNumber;
}

/**
 * First sample of bucket `k`, exact: `floor(k * N * sr * den / num)`.
 *
 * Closed form in BigInt — no accumulation, so no cumulative drift. `k` may be
 * a bigint for very long inputs.
 */
export function bucketStartSampleBig(grid: BucketGrid, k: number | bigint): bigint {
  const index = typeof k === 'bigint' ? k : BigInt(exactIndex('k', k));
  if (index < 0n) {
    throw new WaveformError(`k must be non-negative, got ${index.toString()}`);
  }
  const ratio = bucketLengthRatio(grid);
  return (index * ratio.num) / ratio.den;
}

function exactIndex(name: string, k: number): number {
  assertNonNegativeInteger(name, k);
  return k;
}

/** `bucketStartSampleBig` as a `number`, checked for safe-integer range. */
export function bucketStartSample(grid: BucketGrid, k: number | bigint): number {
  return toSafeNumber('bucket start sample', bucketStartSampleBig(grid, k));
}

/** Nominal sample range of bucket `k`: `[start, end)` with `end = start(k+1)`. */
export function bucketRange(
  grid: BucketGrid,
  k: number | bigint
): { start: number; end: number; sampleCount: number } {
  const index = typeof k === 'bigint' ? k : BigInt(exactIndex('k', k));
  const start = bucketStartSampleBig(grid, index);
  const end = bucketStartSampleBig(grid, index + 1n);
  return {
    start: toSafeNumber('bucket start sample', start),
    end: toSafeNumber('bucket end sample', end),
    sampleCount: toSafeNumber('bucket sample count', end - start)
  };
}

/**
 * Sample range of bucket `k` CLIPPED to a stream of `totalSamples` samples, so
 * the final (partial) bucket reports the samples it really summarises. Returns
 * a zero-length range for a bucket entirely past the end of the stream.
 */
export function clippedBucketRange(
  grid: BucketGrid,
  k: number | bigint,
  totalSamples: number
): { start: number; end: number; sampleCount: number } {
  assertNonNegativeInteger('totalSamples', totalSamples);
  const nominal = bucketRange(grid, k);
  const start = Math.min(nominal.start, totalSamples);
  const end = Math.min(nominal.end, totalSamples);
  return { start, end, sampleCount: end - start };
}

/**
 * Number of buckets needed to cover `totalSamples` samples: the smallest `c`
 * with `start(c) >= totalSamples`, i.e. `ceil(totalSamples * num / (N*sr*den))`.
 *
 * Because `start(c) = floor(c * A / B)` and `totalSamples` is an integer,
 * `start(c) >= totalSamples` is equivalent to `c * A / B >= totalSamples`, so
 * the ceiling division below is exact rather than an approximation.
 *
 * For a stream that is a whole number of FRAMES long, the last boundary
 * `start(c)` lands within one sample of the stream end (it is the floor of a
 * value the stream length is the rounding of). For a stream that ends mid-frame
 * the final bucket is simply partial — see `clippedBucketRange`.
 */
export function bucketCountForSamples(grid: BucketGrid, totalSamples: number): number {
  assertNonNegativeInteger('totalSamples', totalSamples);
  if (totalSamples === 0) {
    return 0;
  }
  const ratio = bucketLengthRatio(grid);
  const scaled = BigInt(totalSamples) * ratio.den;
  const count = scaled / ratio.num + (scaled % ratio.num === 0n ? 0n : 1n);
  return toSafeNumber('bucket count', count);
}

/**
 * Index of the bucket containing sample `s`, the inverse of
 * `bucketStartSample`: the largest `k` with `start(k) <= s`, which solves to
 * `floor(((s + 1) * num - 1) / (N * sr * den))`.
 */
export function bucketIndexForSample(grid: BucketGrid, sample: number): number {
  assertNonNegativeInteger('sample', sample);
  const ratio = bucketLengthRatio(grid);
  const index = ((BigInt(sample) + 1n) * ratio.den - 1n) / ratio.num;
  return toSafeNumber('bucket index', index);
}

/**
 * All `bucketCount + 1` boundaries of a grid as plain numbers, for callers that
 * want to iterate buckets without calling into BigInt per bucket. Each entry is
 * still computed closed-form, so the array is drift-free by construction.
 */
export function bucketBoundaries(grid: BucketGrid, bucketCount: number): number[] {
  assertNonNegativeInteger('bucketCount', bucketCount);
  const boundaries: number[] = new Array<number>(bucketCount + 1);
  for (let k = 0; k <= bucketCount; k += 1) {
    boundaries[k] = bucketStartSample(grid, k);
  }
  return boundaries;
}
