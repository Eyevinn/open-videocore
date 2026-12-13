// Decoded PCM (or pre-computed per-bucket stats) -> f1 buckets (issue #1386).
//
// THE SPEC, verbatim (see types.ts for the contract-source note):
//   "Also add a function that turns decoded PCM or per-bucket stats into f1
//    buckets."
//
// `toF1Buckets` is that function. It takes a discriminated union so that both
// producers share one entry point and one grid implementation:
//   - `{ kind: 'pcm', ... }`  — raw decoded samples, the normal ingest path
//     (an s16le / f32le dump from the decoder).
//   - `{ kind: 'stats', ... }` — per-bucket statistics somebody else already
//     measured (a finer-grained analysis pass, or a per-chunk summary from a
//     streaming producer) that must be RE-bucketed onto the f1 grid.
//
// Both return `[channel][bucket]` f1 buckets on the grid of bucket-grid.ts, so
// the result can be folded (fold.ts) and encoded (codec.ts) without any further
// adaptation.
//
// CONVENTION (chosen here) — stats re-bucketing. A supplied stat SEGMENT need
// not align with the f1 grid. Where a segment straddles a boundary it is split
// by overlap: `min`/`max` apply to EVERY f1 bucket the segment touches (min and
// max are not divisible, and widening a bucket's extremes is the safe
// direction for a display), while its energy is apportioned by overlapping
// sample count — the segment contributes `rms^2 * overlap` to each bucket's
// weighted sum of squares, i.e. its energy is assumed uniform across the
// segment. For segments that already align with the f1 grid (the common case)
// this is EXACT; for straddling segments it is an approximation, deliberately
// documented rather than silently applied.

import {
  bucketCountForSamples,
  bucketIndexForSample,
  bucketRange,
  resolveBucketGrid,
  tierBucketGrid,
  type BucketGrid
} from './bucket-grid.js';
import {
  assertNonNegativeInteger,
  assertPositiveInteger,
  EMPTY_BUCKET,
  INT16_MAX,
  INT16_MIN,
  WaveformError,
  type FrameRate,
  type WaveformBucket
} from './types.js';

/** Interleaved is the layout a decoder emits by default; planar is per-channel blocks. */
export type PcmLayout = 'interleaved' | 'planar';

export interface PcmF1Input {
  readonly kind: 'pcm';
  /**
   * Decoded samples. An `Int16Array` (or plain number array) is taken as int16
   * sample units. A `Float32Array` is taken as NORMALISED PCM in [-1, 1] and
   * scaled by 32767 with clamping, so that full-scale maps to int16 full scale.
   */
  readonly samples: Int16Array | Float32Array | readonly number[];
  readonly channelCount: number;
  readonly sampleRate: number;
  /** Omit for an audio-only asset: the nominal 25/1 grid is used. */
  readonly rate?: FrameRate;
  /** Defaults to `'interleaved'`. */
  readonly layout?: PcmLayout;
}

/** A pre-measured statistic over a contiguous run of samples of one channel. */
export interface StatSegment {
  /** First sample index of the run, per channel. */
  readonly startSample: number;
  readonly sampleCount: number;
  readonly min: number;
  readonly max: number;
  readonly rms: number;
}

export interface StatsF1Input {
  readonly kind: 'stats';
  /** Segments per channel, indexed `[channel][segment]`, ascending by start. */
  readonly channels: readonly (readonly StatSegment[])[];
  readonly sampleRate: number;
  readonly rate?: FrameRate;
  /**
   * Per-channel sample count of the asset. Defaults to the end of the last
   * segment across all channels, which is what a complete set of segments
   * implies.
   */
  readonly totalSamples?: number;
}

export type F1BucketsInput = PcmF1Input | StatsF1Input;

export interface F1BucketsResult {
  /** The f1 grid these buckets sit on. */
  readonly grid: BucketGrid;
  /** Per-channel sample count the buckets were built from. */
  readonly totalSamples: number;
  /** f1 buckets, indexed `[channel][bucket]`. */
  readonly channels: WaveformBucket[][];
}

/** Turns decoded PCM or pre-computed per-bucket stats into f1 buckets. */
export function toF1Buckets(input: F1BucketsInput): F1BucketsResult {
  return input.kind === 'pcm' ? f1BucketsFromPcm(input) : f1BucketsFromStats(input);
}

function scaleFloatSample(value: number): number {
  // Normalised float PCM can legally exceed full scale after processing; clamp
  // rather than wrap, and round so that 1.0 maps exactly to INT16_MAX.
  const scaled = Math.round(value * INT16_MAX);
  return Math.min(INT16_MAX, Math.max(INT16_MIN, scaled));
}

/** Builds f1 buckets from decoded PCM. */
export function f1BucketsFromPcm(input: PcmF1Input): F1BucketsResult {
  assertPositiveInteger('channelCount', input.channelCount);
  const grid = tierBucketGrid('f1', input.sampleRate, input.rate);
  const layout: PcmLayout = input.layout ?? 'interleaved';
  const normalised = input.samples instanceof Float32Array;
  const samples = input.samples;
  const frameTotal = samples.length;
  if (frameTotal % input.channelCount !== 0) {
    throw new WaveformError(
      `PCM length ${frameTotal} is not a multiple of channelCount ${input.channelCount}`
    );
  }
  const totalSamples = frameTotal / input.channelCount;
  const bucketCount = bucketCountForSamples(grid, totalSamples);

  const channels: WaveformBucket[][] = [];
  for (let channel = 0; channel < input.channelCount; channel += 1) {
    const buckets: WaveformBucket[] = new Array<WaveformBucket>(bucketCount);
    for (let k = 0; k < bucketCount; k += 1) {
      const nominal = bucketRange(grid, k);
      const start = Math.min(nominal.start, totalSamples);
      const end = Math.min(nominal.end, totalSamples);
      if (end <= start) {
        buckets[k] = EMPTY_BUCKET;
        continue;
      }
      let min = Number.POSITIVE_INFINITY;
      let max = Number.NEGATIVE_INFINITY;
      let squares = 0;
      for (let s = start; s < end; s += 1) {
        const index =
          layout === 'interleaved' ? s * input.channelCount + channel : channel * totalSamples + s;
        const raw = samples[index] as number;
        const value = normalised ? scaleFloatSample(raw) : raw;
        if (value < min) {
          min = value;
        }
        if (value > max) {
          max = value;
        }
        squares += value * value;
      }
      const sampleCount = end - start;
      buckets[k] = { min, max, rms: Math.sqrt(squares / sampleCount), sampleCount };
    }
    channels.push(buckets);
  }
  return { grid, totalSamples, channels };
}

/** Builds f1 buckets by re-bucketing pre-measured stat segments. */
export function f1BucketsFromStats(input: StatsF1Input): F1BucketsResult {
  const grid = resolveBucketGrid({ framesPerBucket: 1, sampleRate: input.sampleRate, rate: input.rate });
  if (input.channels.length === 0) {
    throw new WaveformError('channels must contain at least one channel');
  }

  let impliedTotal = 0;
  for (const [channelIndex, segments] of input.channels.entries()) {
    let previousEnd = 0;
    for (const segment of segments) {
      assertNonNegativeInteger('segment.startSample', segment.startSample);
      assertNonNegativeInteger('segment.sampleCount', segment.sampleCount);
      if (segment.startSample < previousEnd) {
        throw new WaveformError(
          `channel ${channelIndex} segments must be ascending and non-overlapping: ` +
            `segment starting at ${segment.startSample} overlaps the previous one ending at ${previousEnd}`
        );
      }
      previousEnd = segment.startSample + segment.sampleCount;
      if (previousEnd > impliedTotal) {
        impliedTotal = previousEnd;
      }
    }
  }
  const totalSamples = input.totalSamples ?? impliedTotal;
  assertNonNegativeInteger('totalSamples', totalSamples);
  const bucketCount = bucketCountForSamples(grid, totalSamples);

  const channels: WaveformBucket[][] = [];
  for (const segments of input.channels) {
    const mins = new Float64Array(bucketCount).fill(Number.POSITIVE_INFINITY);
    const maxes = new Float64Array(bucketCount).fill(Number.NEGATIVE_INFINITY);
    const squares = new Float64Array(bucketCount);
    const counts = new Float64Array(bucketCount);

    for (const segment of segments) {
      if (segment.sampleCount === 0) {
        continue;
      }
      const segmentEnd = Math.min(segment.startSample + segment.sampleCount, totalSamples);
      let k = bucketIndexClamped(grid, segment.startSample, bucketCount);
      while (k < bucketCount) {
        const range = bucketRange(grid, k);
        if (range.start >= segmentEnd) {
          break;
        }
        const overlap = Math.min(range.end, segmentEnd) - Math.max(range.start, segment.startSample);
        if (overlap > 0) {
          if (segment.min < mins[k]) {
            mins[k] = segment.min;
          }
          if (segment.max > maxes[k]) {
            maxes[k] = segment.max;
          }
          squares[k] += segment.rms * segment.rms * overlap;
          counts[k] += overlap;
        }
        k += 1;
      }
    }

    const buckets: WaveformBucket[] = new Array<WaveformBucket>(bucketCount);
    for (let k = 0; k < bucketCount; k += 1) {
      const sampleCount = counts[k];
      buckets[k] =
        sampleCount > 0
          ? {
              min: mins[k],
              max: maxes[k],
              rms: Math.sqrt(squares[k] / sampleCount),
              sampleCount
            }
          : EMPTY_BUCKET;
    }
    channels.push(buckets);
  }
  return { grid, totalSamples, channels };
}

function bucketIndexClamped(grid: BucketGrid, sample: number, bucketCount: number): number {
  if (bucketCount === 0) {
    return 0;
  }
  return Math.min(bucketIndexForSample(grid, sample), bucketCount - 1);
}
