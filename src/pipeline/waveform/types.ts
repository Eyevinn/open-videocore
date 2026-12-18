// Shared vocabulary for the waveform bucket library (issue #1386).
//
// This directory is a PURE, DEPENDENCY-FREE library: no I/O, no OSC calls, no
// imports outside this directory and the TypeScript standard library. It owns
// three things and nothing else:
//   1. the bucket GRID — which samples belong to bucket `k` of tier `fN`
//      (bucket-grid.ts),
//   2. the FOLD arithmetic — how the coarse tiers f4/f16/f64/f256 are derived
//      from f1 (fold.ts),
//   3. the OMWF binary CODEC — the 28-byte header plus channel-planar
//      min/max/rms records (codec.ts),
// plus one adapter that turns decoded PCM or per-bucket statistics into f1
// buckets (f1-buckets.ts).
//
// CONTRACT SOURCE (CLAUDE.md rule 7). The contract for this module is the
// written specification in Eyevinn/open-videocore issue #1386, quoted here
// verbatim for the parts this file encodes, because the referenced ADR-023 D5
// lives in a repository this surface cannot read:
//   - "Bucket `k` of tier `fN` covers samples
//      `[floor(k*N*sr*den/num), floor((k+1)*N*sr*den/num))`. Use BigInt or safe
//      64-bit integer arithmetic, with no cumulative drift. Audio-only assets
//      use a nominal 25/1."
//   - "Coarser tiers f4, f16, f64 and f256 are folded from f1: min of mins,
//      max of maxes, and RMS as the root of the sample-count-weighted mean of
//      squares."
//   - "Encode and decode the 28-byte header (magic OMWF, version,
//      channelCount, framesPerBucket, bucketCount, sampleRate, rateNum,
//      rateDen) followed by channel-planar records of int16 min, int16 max and
//      uint16 rms."
// Every convention this library had to choose beyond that text is marked
// `CONVENTION (chosen here)` at the place it is made, and the full list is
// repeated in the header of codec.ts (the only place where a choice becomes a
// byte on the wire).

/** A video frame rate as an exact rational, e.g. 30000/1001 for 29.97 fps. */
export interface FrameRate {
  readonly num: number;
  readonly den: number;
}

/**
 * The nominal rate used for an audio-only asset, per the spec: "Audio-only
 * assets use a nominal 25/1". An audio-only asset has no real frame rate, so
 * the grid still needs a frame duration to tile samples with; 25/1 makes one
 * f1 bucket exactly 40 ms.
 */
export const NOMINAL_AUDIO_ONLY_FRAME_RATE: FrameRate = Object.freeze({ num: 25, den: 1 });

/** Frames per bucket for each named tier. f1 is one bucket per video frame. */
export const WAVEFORM_TIER_FRAMES_PER_BUCKET = {
  f1: 1,
  f4: 4,
  f16: 16,
  f64: 64,
  f256: 256
} as const;

export type WaveformTier = keyof typeof WAVEFORM_TIER_FRAMES_PER_BUCKET;

/** All tiers, finest first. */
export const WAVEFORM_TIERS = ['f1', 'f4', 'f16', 'f64', 'f256'] as const;

/** The tiers that are FOLDED from f1 rather than measured from PCM. */
export const FOLDED_WAVEFORM_TIERS = ['f4', 'f16', 'f64', 'f256'] as const;

export type FoldedWaveformTier = (typeof FOLDED_WAVEFORM_TIERS)[number];

export function framesPerBucketForTier(tier: WaveformTier): number {
  return WAVEFORM_TIER_FRAMES_PER_BUCKET[tier];
}

/**
 * One bucket's summary for one channel.
 *
 * CONVENTION (chosen here) — the in-memory DOMAIN is int16 sample units, the
 * same units the wire format stores, so that `min`/`max` of int16 PCM survive
 * an encode/decode round trip EXACTLY. `min` and `max` are therefore integers
 * in [-32768, 32767]; `rms` is a non-negative float in [0, 32768] (kept as a
 * float in memory so that folding stays accurate, and quantised to an integer
 * only when encoded). Callers holding normalised float PCM in [-1, 1] get the
 * scaling for free from `f1BucketsFromPcm`, which accepts a Float32Array.
 *
 * `sampleCount` is the number of PCM samples (per channel) that were summarised
 * into this bucket. It is the weight used by the fold and it is NOT stored on
 * the wire — a decoder recomputes it from the grid in the header.
 *
 * An empty bucket (`sampleCount === 0`) is `{ min: 0, max: 0, rms: 0 }`.
 */
export interface WaveformBucket {
  readonly min: number;
  readonly max: number;
  readonly rms: number;
  readonly sampleCount: number;
}

/** Per-channel buckets of a single tier, indexed `[channel][bucket]`. */
export type ChannelBuckets = readonly (readonly WaveformBucket[])[];

export const INT16_MIN = -32768;
export const INT16_MAX = 32767;
export const UINT16_MAX = 65535;

/** Base class for every error this library throws. */
export class WaveformError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WaveformError';
  }
}

/** A malformed OMWF byte stream, or a value that cannot be represented in one. */
export class OmwfFormatError extends WaveformError {
  constructor(message: string) {
    super(message);
    this.name = 'OmwfFormatError';
  }
}

/** Throws unless `value` is a safe positive integer. */
export function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new WaveformError(`${name} must be a positive safe integer, got ${String(value)}`);
  }
}

/** Throws unless `value` is a safe non-negative integer. */
export function assertNonNegativeInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new WaveformError(`${name} must be a non-negative safe integer, got ${String(value)}`);
  }
}

export function assertFrameRate(rate: FrameRate): void {
  assertPositiveInteger('rate.num', rate.num);
  assertPositiveInteger('rate.den', rate.den);
}

/** The zero bucket, used for gaps and for groups that fold no samples at all. */
export const EMPTY_BUCKET: WaveformBucket = Object.freeze({
  min: 0,
  max: 0,
  rms: 0,
  sampleCount: 0
});
