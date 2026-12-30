// Unit tests for the OMWF binary codec (issue #1386).
//
// Covers the acceptance bullet "a header round trip" and pins every byte-level
// convention the implementation had to choose (field widths inside the 28-byte
// header, little-endian order, channel-planar record order, int16/uint16
// quantisation) so that a future change to the format is a deliberate, visible
// edit rather than an accident. See the header of codec.ts for the layout
// table and the reasoning.

import { describe, expect, it } from 'vitest';

import {
  decodeOmwf,
  decodeOmwfHeader,
  encodeOmwf,
  encodeOmwfHeader,
  gridFromHeader,
  omwfByteLength,
  OMWF_HEADER_BYTES,
  OMWF_HEADER_OFFSETS,
  OMWF_RECORD_BYTES,
  OMWF_VERSION,
  type OmwfHeader
} from './codec.js';
import { bucketRange, tierBucketGrid } from './bucket-grid.js';
import { OmwfFormatError, type WaveformBucket } from './types.js';

const HEADER: OmwfHeader = {
  version: OMWF_VERSION,
  channelCount: 2,
  framesPerBucket: 4,
  bucketCount: 107892,
  sampleRate: 48000,
  rateNum: 30000,
  rateDen: 1001
};

describe('header round trip (acceptance)', () => {
  it('encodes to exactly 28 bytes starting with the magic OMWF', () => {
    const bytes = encodeOmwfHeader(HEADER);
    expect(bytes.byteLength).toBe(28);
    expect(OMWF_HEADER_BYTES).toBe(28);
    expect(String.fromCharCode(...bytes.subarray(0, 4))).toBe('OMWF');
  });

  it('decodes back to the identical field values', () => {
    expect(decodeOmwfHeader(encodeOmwfHeader(HEADER))).toEqual(HEADER);
  });

  it('round trips every header in a range of realistic and extreme shapes', () => {
    const headers: OmwfHeader[] = [
      { ...HEADER, channelCount: 1, framesPerBucket: 1, bucketCount: 0 },
      { ...HEADER, framesPerBucket: 256, bucketCount: 422 },
      { ...HEADER, channelCount: 16, sampleRate: 44100, rateNum: 24000, rateDen: 1001 },
      // Audio-only: the nominal 25/1 rate.
      { ...HEADER, sampleRate: 48000, rateNum: 25, rateDen: 1 },
      // Field maxima: uint16 channelCount, uint32 counts.
      { ...HEADER, channelCount: 65535, bucketCount: 4294967295, framesPerBucket: 4294967295 }
    ];
    for (const header of headers) {
      expect(decodeOmwfHeader(encodeOmwfHeader(header))).toEqual(header);
    }
  });

  it('pins the little-endian field offsets inside the 28 bytes', () => {
    expect(OMWF_HEADER_OFFSETS).toEqual({
      magic: 0,
      version: 4,
      channelCount: 6,
      framesPerBucket: 8,
      bucketCount: 12,
      sampleRate: 16,
      rateNum: 20,
      rateDen: 24
    });
    const bytes = encodeOmwfHeader({
      version: 1,
      channelCount: 2,
      framesPerBucket: 4,
      bucketCount: 3,
      sampleRate: 48000,
      rateNum: 30000,
      rateDen: 1001
    });
    expect([...bytes]).toEqual([
      0x4f, 0x4d, 0x57, 0x46, // 'OMWF'
      0x01, 0x00, //             version    = 1   (uint16 LE)
      0x02, 0x00, //             channels   = 2   (uint16 LE)
      0x04, 0x00, 0x00, 0x00, // framesPerBucket = 4 (uint32 LE)
      0x03, 0x00, 0x00, 0x00, // bucketCount     = 3
      0x80, 0xbb, 0x00, 0x00, // sampleRate      = 48000
      0x30, 0x75, 0x00, 0x00, // rateNum         = 30000
      0xe9, 0x03, 0x00, 0x00 //  rateDen         = 1001
    ]);
  });

  it('rebuilds the bucket grid from the header', () => {
    const grid = gridFromHeader(HEADER);
    expect(grid).toEqual({
      framesPerBucket: 4,
      sampleRate: 48000,
      rate: { num: 30000, den: 1001 }
    });
  });

  it('rejects a non-OMWF, short, or unknown-version header', () => {
    const good = encodeOmwfHeader(HEADER);
    const wrongMagic = Uint8Array.from(good);
    wrongMagic[0] = 0x58;
    expect(() => decodeOmwfHeader(wrongMagic)).toThrow(OmwfFormatError);
    expect(() => decodeOmwfHeader(good.subarray(0, 27))).toThrow(/truncated/);

    const futureVersion = Uint8Array.from(good);
    new DataView(futureVersion.buffer).setUint16(OMWF_HEADER_OFFSETS.version, 2, true);
    expect(() => decodeOmwfHeader(futureVersion)).toThrow(/unsupported OMWF version 2/);
  });

  it('refuses to write a value that does not fit its field', () => {
    expect(() => encodeOmwfHeader({ ...HEADER, channelCount: 65536 })).toThrow(OmwfFormatError);
    expect(() => encodeOmwfHeader({ ...HEADER, bucketCount: 4294967296 })).toThrow(OmwfFormatError);
    expect(() => encodeOmwfHeader({ ...HEADER, channelCount: 0 })).toThrow(/channelCount/);
    expect(() => encodeOmwfHeader({ ...HEADER, rateDen: 0 })).toThrow(/rate.den/);
  });
});

describe('record round trip', () => {
  const f4 = tierBucketGrid('f4', 48000, { num: 30000, den: 1001 });
  const left: WaveformBucket[] = [
    { min: -32768, max: 32767, rms: 12345, sampleCount: bucketRange(f4, 0).sampleCount },
    { min: -1, max: 1, rms: 0, sampleCount: bucketRange(f4, 1).sampleCount },
    { min: -500, max: 400, rms: 65535, sampleCount: bucketRange(f4, 2).sampleCount }
  ];
  const right: WaveformBucket[] = left.map((bucket) => ({ ...bucket, min: -7, max: 9 }));

  it('round trips int16 min/max exactly and recomputes the sample counts from the grid', () => {
    const bytes = encodeOmwf({
      channels: [left, right],
      framesPerBucket: 4,
      sampleRate: 48000,
      rate: { num: 30000, den: 1001 }
    });
    expect(bytes.byteLength).toBe(OMWF_HEADER_BYTES + 2 * 3 * OMWF_RECORD_BYTES);
    expect(bytes.byteLength).toBe(omwfByteLength({ channelCount: 2, bucketCount: 3 }));

    const decoded = decodeOmwf(bytes);
    expect(decoded.header.channelCount).toBe(2);
    expect(decoded.header.bucketCount).toBe(3);
    expect(decoded.channels).toEqual([left, right]);
    // Sample counts are NOT on the wire: they come back from the grid, which is
    // why the third f4 bucket is 6407 samples and not 6406 (4 * 1601.6 = 6406.4
    // samples per f4 bucket, so every fifth bucket is one sample longer).
    expect(decoded.channels[0].map((bucket) => bucket.sampleCount)).toEqual([6406, 6406, 6407]);
  });

  it('writes channel-planar records: all of channel 0, then all of channel 1', () => {
    const bytes = encodeOmwf({
      channels: [left, right],
      framesPerBucket: 4,
      sampleRate: 48000,
      rate: { num: 30000, den: 1001 }
    });
    const view = new DataView(bytes.buffer);
    // Channel 0 record 0.
    expect(view.getInt16(OMWF_HEADER_BYTES, true)).toBe(-32768);
    expect(view.getInt16(OMWF_HEADER_BYTES + 2, true)).toBe(32767);
    expect(view.getUint16(OMWF_HEADER_BYTES + 4, true)).toBe(12345);
    // Channel 1 starts after ALL of channel 0's records.
    const channel1 = OMWF_HEADER_BYTES + 3 * OMWF_RECORD_BYTES;
    expect(view.getInt16(channel1, true)).toBe(-7);
    expect(view.getInt16(channel1 + 2, true)).toBe(9);
  });

  it('quantises RMS to the nearest integer and clamps out-of-range values', () => {
    const buckets: WaveformBucket[] = [
      { min: -40000, max: 40000, rms: 70000, sampleCount: 1601 },
      { min: -0.4, max: 0.6, rms: 1.5, sampleCount: 1601 },
      { min: -1000.5, max: 1000.5, rms: 2.4, sampleCount: 1601 }
    ];
    const decoded = decodeOmwf(
      encodeOmwf({ channels: [buckets], framesPerBucket: 1, sampleRate: 48000 })
    );
    expect(decoded.channels[0].map((bucket) => [bucket.min, bucket.max, bucket.rms])).toEqual([
      [-32768, 32767, 65535], // clamped into int16 / uint16
      [0, 1, 2], //             rounded: -0.4 -> 0, 0.6 -> 1, 1.5 -> 2
      [-1000, 1001, 2] //       Math.round is half-up: -1000.5 -> -1000
    ]);
  });

  it('defaults to the nominal 25/1 rate for an audio-only asset', () => {
    const decoded = decodeOmwf(
      encodeOmwf({ channels: [left], framesPerBucket: 1, sampleRate: 48000 })
    );
    expect(decoded.header.rateNum).toBe(25);
    expect(decoded.header.rateDen).toBe(1);
    expect(decoded.channels[0][0].sampleCount).toBe(1920);
  });

  it('clips the final bucket when the caller knows the stream length', () => {
    const decoded = decodeOmwf(
      encodeOmwf({
        channels: [left],
        framesPerBucket: 4,
        sampleRate: 48000,
        rate: { num: 30000, den: 1001 }
      }),
      { totalSamples: 13000 }
    );
    expect(decoded.channels[0].map((bucket) => bucket.sampleCount)).toEqual([6406, 6406, 188]);
  });

  it('decodes from a view that does not start at offset 0', () => {
    const bytes = encodeOmwf({ channels: [left], framesPerBucket: 1, sampleRate: 48000 });
    const padded = new Uint8Array(bytes.byteLength + 8);
    padded.set(bytes, 8);
    const view = padded.subarray(8);
    expect(decodeOmwf(view).channels[0]).toEqual(
      decodeOmwf(bytes).channels[0]
    );
  });

  it('rejects a truncated body, trailing bytes, and ragged channels', () => {
    const bytes = encodeOmwf({ channels: [left, right], framesPerBucket: 1, sampleRate: 48000 });
    expect(() => decodeOmwf(bytes.subarray(0, bytes.byteLength - 2))).toThrow(/length mismatch/);

    const padded = new Uint8Array(bytes.byteLength + 1);
    padded.set(bytes, 0);
    expect(() => decodeOmwf(padded)).toThrow(/length mismatch/);

    expect(() =>
      encodeOmwf({ channels: [left, right.slice(0, 2)], framesPerBucket: 1, sampleRate: 48000 })
    ).toThrow(/same bucket count/);
    expect(() => encodeOmwf({ channels: [], framesPerBucket: 1, sampleRate: 48000 })).toThrow(
      /at least one channel/
    );
    expect(() =>
      encodeOmwf({
        channels: [[{ min: Number.NaN, max: 0, rms: 0, sampleCount: 1 }]],
        framesPerBucket: 1,
        sampleRate: 48000
      })
    ).toThrow(/finite/);
    expect(() =>
      encodeOmwf({
        channels: [[{ min: 0, max: 0, rms: -1, sampleCount: 1 }]],
        framesPerBucket: 1,
        sampleRate: 48000
      })
    ).toThrow(/non-negative/);
  });

  it('round trips an empty waveform (header only)', () => {
    const bytes = encodeOmwf({ channels: [[]], framesPerBucket: 1, sampleRate: 48000 });
    expect(bytes.byteLength).toBe(OMWF_HEADER_BYTES);
    const decoded = decodeOmwf(bytes);
    expect(decoded.header.bucketCount).toBe(0);
    expect(decoded.channels).toEqual([[]]);
  });
});
