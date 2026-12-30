// OMWF binary waveform codec — 28-byte header + channel-planar records
// (issue #1386).
//
// THE SPEC, verbatim (see types.ts for the contract-source note):
//   "Encode and decode the 28-byte header (magic OMWF, version, channelCount,
//    framesPerBucket, bucketCount, sampleRate, rateNum, rateDen) followed by
//    channel-planar records of int16 min, int16 max and uint16 rms."
//
// The referenced ADR-023 D5 lives in a repository this surface cannot read, so
// the spec text above is the whole contract and the field WIDTHS are inferred
// from the stated 28-byte total, as the issue instructs. Those inferences and
// the remaining free choices are listed here in full; each is also asserted by
// a test, so this file plus codec.test.ts is the normative description of the
// format as implemented.
//
// HEADER LAYOUT (28 bytes, little-endian):
//   off  size  field             type      notes
//     0     4  magic             char[4]   'O','M','W','F' (0x4F4D5746 as bytes)
//     4     2  version           uint16    1
//     6     2  channelCount      uint16    >= 1
//     8     4  framesPerBucket   uint32    N of tier fN (1, 4, 16, 64, 256)
//    12     4  bucketCount       uint32    buckets PER CHANNEL
//    16     4  sampleRate        uint32    Hz, e.g. 48000
//    20     4  rateNum           uint32    e.g. 30000 (25 for audio-only)
//    24     4  rateDen           uint32    e.g. 1001  (1  for audio-only)
//
// INFERENCE 1 (field widths). The listed order is the spec's own order and the
// widths are the only natural assignment that totals exactly 28 bytes with no
// padding and no reserved field: 4 (magic) + 2 + 2 + 4 + 4 + 4 + 4 + 4 = 28.
// `version` and `channelCount` take the 16-bit slots (a format version and a
// channel count have no plausible need for 32 bits); the four grid quantities
// plus `bucketCount` need 32 bits (an hour of f1 at 29.97 fps is already
// 107,892 buckets, and `sampleRate`/`rateNum` do not fit in 16 bits).
//
// CONVENTION 2 (byte order). LITTLE-ENDIAN throughout, header and records. The
// decoded output is consumed by browser waveform drawing where the natural
// reader is a `DataView`/`Int16Array` over the same bytes, and every platform
// this API runs on is little-endian. The magic is written as 4 separate ASCII
// BYTES, so it reads as "OMWF" in a hex dump regardless of this choice.
//
// CONVENTION 3 (record layout). "Channel-planar" is read as: all `bucketCount`
// records of channel 0, then all records of channel 1, and so on — not
// interleaved per bucket. Each record is 6 bytes: int16 min, int16 max,
// uint16 rms, in that order. Total file size is therefore
// `28 + channelCount * bucketCount * 6`.
//
// CONVENTION 4 (sample domain and quantisation). Stored values are in int16
// PCM sample units (see `WaveformBucket` in types.ts): `min`/`max` are written
// as-is (rounded to the nearest integer, clamped into [-32768, 32767]), so the
// min/max of int16 PCM survive a round trip EXACTLY. `rms` is non-negative, so
// it uses the full unsigned range: `round(rms)` clamped into [0, 65535]. That
// quantises the RMS to one int16 LSB — about -90 dBFS, far below anything a
// waveform display resolves — and the unsigned slot still covers the largest
// possible RMS (32768) with headroom rather than clipping it.
//
// CONVENTION 5 (`sampleCount` is not on the wire). A record carries no sample
// count, so a decoder recomputes each bucket's sample count from the grid in
// the header (`framesPerBucket`, `sampleRate`, `rateNum`, `rateDen`) — which is
// exactly why those fields are in the header. The LAST bucket is reported with
// its NOMINAL grid length: a stream that ends mid-bucket is not distinguishable
// from the header alone. Callers that need the true tail length must carry the
// asset's sample count separately; `decodeOmwf` accepts an optional
// `totalSamples` to clip the last bucket when it is known.
//
// CONVENTION 6 (strict decoding). `decodeOmwf` rejects a wrong magic, an
// unknown version, a short buffer AND a buffer with trailing bytes. A waveform
// file is machine-written and fixed-size; a length that does not match the
// header exactly means the file is truncated or not what the header claims, and
// silently drawing it would be worse than failing.

import {
  assertFrameRate,
  assertNonNegativeInteger,
  assertPositiveInteger,
  INT16_MAX,
  INT16_MIN,
  OmwfFormatError,
  UINT16_MAX,
  type ChannelBuckets,
  type FrameRate,
  type WaveformBucket
} from './types.js';
import { clippedBucketRange, bucketRange, resolveBucketGrid, type BucketGrid } from './bucket-grid.js';

/** ASCII 'OMWF' — the first four bytes of every waveform file. */
export const OMWF_MAGIC = 'OMWF';
const OMWF_MAGIC_BYTES = Object.freeze([0x4f, 0x4d, 0x57, 0x46]);

/** Format version this module writes, and the only one it reads. */
export const OMWF_VERSION = 1;

export const OMWF_HEADER_BYTES = 28;
export const OMWF_RECORD_BYTES = 6;

/** Field offsets within the header, exported so tests can pin the layout. */
export const OMWF_HEADER_OFFSETS = Object.freeze({
  magic: 0,
  version: 4,
  channelCount: 6,
  framesPerBucket: 8,
  bucketCount: 12,
  sampleRate: 16,
  rateNum: 20,
  rateDen: 24
});

/** The 28-byte header as fields. */
export interface OmwfHeader {
  readonly version: number;
  readonly channelCount: number;
  readonly framesPerBucket: number;
  readonly bucketCount: number;
  readonly sampleRate: number;
  readonly rateNum: number;
  readonly rateDen: number;
}

/** Total byte length of a file with this header. */
export function omwfByteLength(header: Pick<OmwfHeader, 'channelCount' | 'bucketCount'>): number {
  return OMWF_HEADER_BYTES + header.channelCount * header.bucketCount * OMWF_RECORD_BYTES;
}

/** The bucket grid a header describes. */
export function gridFromHeader(header: OmwfHeader): BucketGrid {
  return resolveBucketGrid({
    framesPerBucket: header.framesPerBucket,
    sampleRate: header.sampleRate,
    rate: { num: header.rateNum, den: header.rateDen }
  });
}

function assertUint(name: string, value: number, max: number): void {
  assertNonNegativeInteger(name, value);
  if (value > max) {
    throw new OmwfFormatError(`${name} (${value}) does not fit the OMWF field (max ${max})`);
  }
}

function validateHeader(header: OmwfHeader): void {
  assertUint('version', header.version, UINT16_MAX);
  assertPositiveInteger('channelCount', header.channelCount);
  assertUint('channelCount', header.channelCount, UINT16_MAX);
  assertPositiveInteger('framesPerBucket', header.framesPerBucket);
  assertUint('framesPerBucket', header.framesPerBucket, 0xffffffff);
  assertUint('bucketCount', header.bucketCount, 0xffffffff);
  assertPositiveInteger('sampleRate', header.sampleRate);
  assertUint('sampleRate', header.sampleRate, 0xffffffff);
  assertFrameRate({ num: header.rateNum, den: header.rateDen });
  assertUint('rateNum', header.rateNum, 0xffffffff);
  assertUint('rateDen', header.rateDen, 0xffffffff);
}

/** Encodes the 28-byte header. */
export function encodeOmwfHeader(header: OmwfHeader): Uint8Array {
  validateHeader(header);
  const bytes = new Uint8Array(OMWF_HEADER_BYTES);
  const view = new DataView(bytes.buffer);
  bytes.set(OMWF_MAGIC_BYTES, OMWF_HEADER_OFFSETS.magic);
  view.setUint16(OMWF_HEADER_OFFSETS.version, header.version, true);
  view.setUint16(OMWF_HEADER_OFFSETS.channelCount, header.channelCount, true);
  view.setUint32(OMWF_HEADER_OFFSETS.framesPerBucket, header.framesPerBucket, true);
  view.setUint32(OMWF_HEADER_OFFSETS.bucketCount, header.bucketCount, true);
  view.setUint32(OMWF_HEADER_OFFSETS.sampleRate, header.sampleRate, true);
  view.setUint32(OMWF_HEADER_OFFSETS.rateNum, header.rateNum, true);
  view.setUint32(OMWF_HEADER_OFFSETS.rateDen, header.rateDen, true);
  return bytes;
}

function asUint8Array(input: Uint8Array | ArrayBuffer | ArrayBufferView): Uint8Array {
  if (input instanceof Uint8Array) {
    return input;
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
}

/** Decodes (and validates) the 28-byte header at the start of `input`. */
export function decodeOmwfHeader(input: Uint8Array | ArrayBuffer | ArrayBufferView): OmwfHeader {
  const bytes = asUint8Array(input);
  if (bytes.byteLength < OMWF_HEADER_BYTES) {
    throw new OmwfFormatError(
      `OMWF header truncated: need ${OMWF_HEADER_BYTES} bytes, got ${bytes.byteLength}`
    );
  }
  for (let i = 0; i < OMWF_MAGIC_BYTES.length; i += 1) {
    if (bytes[OMWF_HEADER_OFFSETS.magic + i] !== OMWF_MAGIC_BYTES[i]) {
      throw new OmwfFormatError(
        `not an OMWF stream: expected magic ${OMWF_MAGIC}, got ` +
          `${JSON.stringify(String.fromCharCode(...bytes.subarray(0, 4)))}`
      );
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header: OmwfHeader = {
    version: view.getUint16(OMWF_HEADER_OFFSETS.version, true),
    channelCount: view.getUint16(OMWF_HEADER_OFFSETS.channelCount, true),
    framesPerBucket: view.getUint32(OMWF_HEADER_OFFSETS.framesPerBucket, true),
    bucketCount: view.getUint32(OMWF_HEADER_OFFSETS.bucketCount, true),
    sampleRate: view.getUint32(OMWF_HEADER_OFFSETS.sampleRate, true),
    rateNum: view.getUint32(OMWF_HEADER_OFFSETS.rateNum, true),
    rateDen: view.getUint32(OMWF_HEADER_OFFSETS.rateDen, true)
  };
  if (header.version !== OMWF_VERSION) {
    throw new OmwfFormatError(
      `unsupported OMWF version ${header.version} (this build reads version ${OMWF_VERSION})`
    );
  }
  validateHeader(header);
  return header;
}

function quantiseSample(name: string, value: number): number {
  if (!Number.isFinite(value)) {
    throw new OmwfFormatError(`${name} must be finite, got ${String(value)}`);
  }
  return Math.min(INT16_MAX, Math.max(INT16_MIN, Math.round(value)));
}

function quantiseRms(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new OmwfFormatError(`rms must be a finite non-negative number, got ${String(value)}`);
  }
  return Math.min(UINT16_MAX, Math.round(value));
}

export interface EncodeOmwfInput {
  /** Per-channel buckets of ONE tier, indexed `[channel][bucket]`. */
  readonly channels: ChannelBuckets;
  /** N of the tier these buckets belong to. */
  readonly framesPerBucket: number;
  readonly sampleRate: number;
  /** Omit for an audio-only asset: the nominal 25/1 is written. */
  readonly rate?: FrameRate;
  /** Defaults to `OMWF_VERSION`. */
  readonly version?: number;
}

/** Encodes a complete OMWF byte stream: header followed by the records. */
export function encodeOmwf(input: EncodeOmwfInput): Uint8Array {
  if (input.channels.length === 0) {
    throw new OmwfFormatError('channels must contain at least one channel');
  }
  const bucketCount = input.channels[0].length;
  for (const [index, channel] of input.channels.entries()) {
    if (channel.length !== bucketCount) {
      throw new OmwfFormatError(
        `every channel must have the same bucket count: channel 0 has ${bucketCount}, ` +
          `channel ${index} has ${channel.length}`
      );
    }
  }
  const grid = resolveBucketGrid({
    framesPerBucket: input.framesPerBucket,
    sampleRate: input.sampleRate,
    rate: input.rate
  });
  const header: OmwfHeader = {
    version: input.version ?? OMWF_VERSION,
    channelCount: input.channels.length,
    framesPerBucket: grid.framesPerBucket,
    bucketCount,
    sampleRate: grid.sampleRate,
    rateNum: grid.rate.num,
    rateDen: grid.rate.den
  };

  const bytes = new Uint8Array(omwfByteLength(header));
  bytes.set(encodeOmwfHeader(header), 0);
  const view = new DataView(bytes.buffer);
  let offset = OMWF_HEADER_BYTES;
  for (const channel of input.channels) {
    for (const bucket of channel) {
      view.setInt16(offset, quantiseSample('min', bucket.min), true);
      view.setInt16(offset + 2, quantiseSample('max', bucket.max), true);
      view.setUint16(offset + 4, quantiseRms(bucket.rms), true);
      offset += OMWF_RECORD_BYTES;
    }
  }
  return bytes;
}

export interface DecodedOmwf {
  readonly header: OmwfHeader;
  /** The grid the header describes, for mapping buckets back to samples. */
  readonly grid: BucketGrid;
  /** Per-channel buckets, indexed `[channel][bucket]`. */
  readonly channels: WaveformBucket[][];
}

export interface DecodeOmwfOptions {
  /**
   * The asset's true per-channel sample count, when the caller knows it. Used
   * only to clip the LAST bucket's `sampleCount` (see CONVENTION 5); omit it
   * and every bucket reports its nominal grid length.
   */
  readonly totalSamples?: number;
}

/** Decodes a complete OMWF byte stream. */
export function decodeOmwf(
  input: Uint8Array | ArrayBuffer | ArrayBufferView,
  options: DecodeOmwfOptions = {}
): DecodedOmwf {
  const bytes = asUint8Array(input);
  const header = decodeOmwfHeader(bytes);
  const expectedLength = omwfByteLength(header);
  if (bytes.byteLength !== expectedLength) {
    throw new OmwfFormatError(
      `OMWF length mismatch: header describes ${header.channelCount} channel(s) x ` +
        `${header.bucketCount} bucket(s) = ${expectedLength} bytes, got ${bytes.byteLength}`
    );
  }
  const grid = gridFromHeader(header);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sampleCounts = bucketSampleCounts(grid, header.bucketCount, options.totalSamples);

  const channels: WaveformBucket[][] = [];
  let offset = OMWF_HEADER_BYTES;
  for (let channel = 0; channel < header.channelCount; channel += 1) {
    const buckets: WaveformBucket[] = new Array<WaveformBucket>(header.bucketCount);
    for (let k = 0; k < header.bucketCount; k += 1) {
      buckets[k] = {
        min: view.getInt16(offset, true),
        max: view.getInt16(offset + 2, true),
        rms: view.getUint16(offset + 4, true),
        sampleCount: sampleCounts[k]
      };
      offset += OMWF_RECORD_BYTES;
    }
    channels.push(buckets);
  }
  return { header, grid, channels };
}

function bucketSampleCounts(
  grid: BucketGrid,
  bucketCount: number,
  totalSamples: number | undefined
): number[] {
  const counts: number[] = new Array<number>(bucketCount);
  for (let k = 0; k < bucketCount; k += 1) {
    counts[k] =
      totalSamples === undefined
        ? bucketRange(grid, k).sampleCount
        : clippedBucketRange(grid, k, totalSamples).sampleCount;
  }
  return counts;
}
