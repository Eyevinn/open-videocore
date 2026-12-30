// Public surface of the waveform library (issue #1386).
//
// Pure and dependency-free: nothing in this directory imports anything outside
// it, so it can be used from the API routes, a worker, or a script without
// dragging in config, storage or OSC clients. See types.ts for the contract
// source and codec.ts for the OMWF byte layout.

export {
  assertFrameRate,
  assertNonNegativeInteger,
  assertPositiveInteger,
  EMPTY_BUCKET,
  FOLDED_WAVEFORM_TIERS,
  framesPerBucketForTier,
  INT16_MAX,
  INT16_MIN,
  NOMINAL_AUDIO_ONLY_FRAME_RATE,
  OmwfFormatError,
  UINT16_MAX,
  WAVEFORM_TIER_FRAMES_PER_BUCKET,
  WAVEFORM_TIERS,
  WaveformError,
  type ChannelBuckets,
  type FoldedWaveformTier,
  type FrameRate,
  type WaveformBucket,
  type WaveformTier
} from './types.js';

export {
  bucketBoundaries,
  bucketCountForSamples,
  bucketIndexForSample,
  bucketLengthRatio,
  bucketRange,
  bucketStartSample,
  bucketStartSampleBig,
  clippedBucketRange,
  resolveBucketGrid,
  tierBucketGrid,
  type BucketGrid,
  type BucketGridSpec
} from './bucket-grid.js';

export {
  foldAllTiersFromF1,
  foldBucketGroup,
  foldBuckets,
  foldChainFromF1,
  foldChannelsAllTiers,
  foldChannelsF1ToTier,
  foldF1ToTier
} from './fold.js';

export {
  decodeOmwf,
  decodeOmwfHeader,
  encodeOmwf,
  encodeOmwfHeader,
  gridFromHeader,
  omwfByteLength,
  OMWF_HEADER_BYTES,
  OMWF_HEADER_OFFSETS,
  OMWF_MAGIC,
  OMWF_RECORD_BYTES,
  OMWF_VERSION,
  type DecodedOmwf,
  type DecodeOmwfOptions,
  type EncodeOmwfInput,
  type OmwfHeader
} from './codec.js';

export {
  f1BucketsFromPcm,
  f1BucketsFromStats,
  toF1Buckets,
  type F1BucketsInput,
  type F1BucketsResult,
  type PcmF1Input,
  type PcmLayout,
  type StatSegment,
  type StatsF1Input
} from './f1-buckets.js';
