// ADR-005 asset document model (issues #52 + #53).
//
// This is the PERSISTED CouchDB shape of an asset, distinct from the flat
// `Asset` domain/API type in asset-repo.ts. A single asset document is the
// aggregate root, partitioned into four provenance namespaces so writers of
// different provenance never share a field (ADR-005):
//
//   descriptive    — user / editorial (title, description, tags, language, custom)
//   technical      — machine (ffprobe): container, duration, tracks, checksum
//   administrative — system: timestamps, source method, storage refs, provenance
//   structural     — pipeline: renditions, manifests, thumbnails, collections
//
// Document key design (ADR-005 / issue #53):
//   _id           — a ULID (time-sortable, URL-safe) minted in the repo layer
//   schemaVersion — explicit integer for forward migration (1 at v1)
//   type          — discriminator over asset | rendition | job | webhook | schema
//
// There is intentionally NO `workspaceId` field in this contract (ADR-003): the
// workspace partition lives on the CouchDB storage envelope, not the model.
//
// `toAssetDocument` / `fromAssetDocument` map between the flat domain `Asset`
// and this namespaced document so the existing routes and pipeline keep working
// against the flat type while persistence conforms to ADR-005.

import { z } from 'zod';
import {
  ASSET_REVIEW_STATES,
  ASSET_SOURCE_METHODS,
  PROVENANCE_ACTORS,
  STORAGE_BYTE_CLASSES,
  STORAGE_TIERS,
  SUBTITLE_FORMATS,
  defaultStorageTiering,
  type Asset,
  type AssetDrm,
  type AssetReviewState,
  type AssetSourceMethod,
  type AssetStatus,
  type ExternalIdentifier,
  type ProvenanceEntry,
  type StorageByteClass,
  type StorageTier,
  type StorageTiering
} from './asset-repo.js';
import {
  DRM_ERROR_CODES,
  DRM_STATUSES,
  DRM_SYSTEM_ID_PATTERN,
  PRESERVED_DRM,
  PROTECTION_SCHEMES,
  TRACK_TYPE_GROUPS,
  drmEnabled
} from '../types/drm.js';

export const ASSET_SCHEMA_VERSION = 1;

// ---------------------------------------------------------------------------
// Sub-schemas
// ---------------------------------------------------------------------------

export const VideoTrackSchema = z.object({
  index: z.number().optional(),
  codec: z.string(),
  width: z.number(),
  height: z.number(),
  bitrateBps: z.number().optional(),
  frameRate: z.number().optional(),
  // Start timecode of the source, e.g. "01:00:00:00" (issue #1066). Optional
  // like `frameRate`: absent on documents written before the probe reported it
  // and on sources that carry no timecode.
  startTimecode: z.string().optional()
});
// Named `DocVideoTrack` (not `VideoTrack`) for the same reason as
// `DocAudioTrack` below: the flat domain model in asset-repo.ts exports a
// `VideoTrack` of its own (issue #978), and the two names must not clash.
export type DocVideoTrack = z.infer<typeof VideoTrackSchema>;

export const AudioTrackSchema = z.object({
  index: z.number(),
  codec: z.string(),
  channels: z.number(),
  sampleRateHz: z.number()
});
export type DocAudioTrack = z.infer<typeof AudioTrackSchema>;

export const RenditionSchema = z.object({
  // `id` was added in the #79 redesign; old documents lack it — default to a
  // deterministic placeholder so they can be read without error. The next write
  // (re-transcode) will replace these with real ULIDs.
  id: z.string().default('legacy'),
  label: z.string(),
  width: z.number(),
  height: z.number(),
  objectKey: z.string(),
  codec: z.string().optional(),
  bitrateBps: z.number().optional()
});
export type DocRendition = z.infer<typeof RenditionSchema>;

export const ThumbnailSchema = z.object({
  objectKey: z.string(),
  timecodeSeconds: z.number().optional()
});
export type DocThumbnail = z.infer<typeof ThumbnailSchema>;

// Scaled variant of a thumbnail (issue #1303), persisted beside — never inside
// — `thumbnails` so the full-size list and its index meaning are untouched.
// Only written when the extraction ran with `THUMBNAIL_MULTI_SIZE=true`; the
// whole array is optional, so documents written before #1303 (field absent)
// still deserialize unchanged and no schemaVersion bump is required.
export const ThumbnailSizeSchema = z.object({
  // The `thumbnails[].objectKey` this variant was derived from.
  fullObjectKey: z.string(),
  variant: z.enum(['small', 'medium']),
  width: z.number(),
  objectKey: z.string()
});
export type DocThumbnailSize = z.infer<typeof ThumbnailSizeSchema>;

export const ProvenanceEntrySchema = z.object({
  at: z.string(),
  by: z.enum(PROVENANCE_ACTORS),
  op: z.string(),
  detail: z.string().optional()
});

// Editorial audio/subtitle track descriptors (issue #18) kept under the
// structural namespace so the flat type round-trips.
const EditorialAudioTrackSchema = z.object({
  id: z.string(),
  language: z.string(),
  codec: z.string().optional(),
  channels: z.number().optional(),
  label: z.string().optional(),
  default: z.boolean().optional()
});

const EditorialSubtitleTrackSchema = z.object({
  id: z.string(),
  language: z.string(),
  format: z.enum(SUBTITLE_FORMATS),
  objectKey: z.string().optional(),
  label: z.string().optional(),
  default: z.boolean().optional()
});

// Scene/shot-detection boundary (issue #115), persisted under the structural
// namespace. All fields optional/permissive because the runtime wire shape of
// eyevinn-function-scenes is NOT contract-verified (see pipeline/scene-detector.ts).
const SceneBoundarySchema = z.object({
  startSeconds: z.number().optional(),
  endSeconds: z.number().optional(),
  keyframeSeconds: z.number().optional()
});

// Scene-detection metadata (issue #115). Held under the structural namespace and
// optional so documents written before #115 (field absent) still deserialize — no
// schemaVersion bump required. The failure of the LAST attempt is carried in a
// separate structural `sceneDetectionError` field (mirroring `packagingError` /
// `subtitlesError`), so a failed detection records the error without a metadata
// object, exactly like the flat domain type.
const SceneDetectionSchema = z.object({
  boundaries: z.array(SceneBoundarySchema).default([]),
  sceneCount: z.number().default(0),
  detectedAt: z.string()
});

// ---------------------------------------------------------------------------
// DRM protection state (ADR-008 §8, issue #1259).
//
// Pipeline-derived, so it is held under the `structural` namespace next to
// `packagedOutput` / `packagingError` (ADR-008 D7) and surfaced flat on the
// domain `Asset` as `drm`. The whole block is OPTIONAL on the document, so every
// asset document written before #1259 (field absent) still deserializes — no
// schemaVersion bump is required and all v1 documents remain valid (the
// reviewState / packagedOutput optional-field precedent).
//
// NO KEY MATERIAL (ADR-008 D4): `keyIds` carries key IDENTIFIERS only. There is
// deliberately no `key`, no `iv` and no byte array anywhere in this schema, so a
// content key cannot reach CouchDB even if a caller tries to hand one over —
// Zod strips the unknown member on parse.
//
// Validation is tight where the ADR fixes a vocabulary (status, scheme, track
// groups and errorCode are enums, and a system id must match the CPIX
// `cpix:UUIDType` pattern, so a document carrying an out-of-vocabulary value is
// REJECTED rather than silently read back) and permissive only where the value
// is provider-supplied free text (`error`).
// A DRM system id: the registered common-encryption UUID CPIX carries in
// `DRMSystem@systemId`, validated against the `cpix:UUIDType` pattern from the
// CPIX 2.3 schema (see `DRM_SYSTEM_ID_PATTERN`, src/types/drm.ts, which cites
// cpix.xsd:6-10 / :114). Never a product name — CLAUDE.md rule 1, ADR-008 §5.3.
const DrmSystemIdSchema = z
  .string()
  .regex(DRM_SYSTEM_ID_PATTERN, 'must be a common-encryption system id (UUID)');

// A provider-supplied service URL (licence endpoint, application certificate).
// Shape-validated as an absolute URL so a relative path or a stray free-text
// value cannot be persisted and later handed to a player, but NOT restricted to
// https: the `clearkey-dev` adapter (ADR-008 D1) is a local development key
// source and legitimately serves over http on localhost. Transport security for
// the real path is enforced where the call is made (ADR-008 G2: CPIX/SPEKE over
// HTTPS), not by the persistence schema.
const DrmServiceUrlSchema = z.string().url();

const AssetDrmKeyIdSchema = z.object({
  trackGroup: z.enum(TRACK_TYPE_GROUPS),
  // The key IDENTIFIER (a UUID from the key provider). Never the key itself.
  keyId: z.string()
});

export const AssetDrmSchema = z.object({
  status: z.enum(DRM_STATUSES),
  providerId: z.string(),
  scheme: z.enum(PROTECTION_SCHEMES),
  systems: z.array(DrmSystemIdSchema),
  keyIds: z.array(AssetDrmKeyIdSchema),
  // Per-system licence service URL, partial: a provider may supply URLs for a
  // subset of the requested systems.
  licenceUrls: z.record(DrmSystemIdSchema, DrmServiceUrlSchema).optional(),
  certificateUrl: DrmServiceUrlSchema.optional(),
  requestedAt: z.string(),
  protectedAt: z.string().optional(),
  // Already redacted/truncated upstream (ADR-008 §10) — provider error bodies
  // are never echoed verbatim.
  error: z.string().optional(),
  errorCode: z.enum(DRM_ERROR_CODES).optional(),
  // The `package` Job id the protection run was enqueued under (issue #1265
  // review): the correlation that lets the packager callbacks settle ONLY the
  // run that carried encryption. An identifier of ours, not provider data, and
  // optional like every other member added after #1259 — a block persisted
  // before it stays valid.
  packageJobId: z.string().optional()
});
export type DocAssetDrm = z.infer<typeof AssetDrmSchema>;

const StatusTransitionSchema = z.object({
  at: z.string(),
  from: z.string().nullable(),
  to: z.string(),
  // Why a BACKGROUND settle moved the asset (issue #1085) — e.g. an abandoned
  // client upload vs an interrupted URL pull, which share the same
  // `uploading -> failed` pair. Optional/additive: every document written before
  // #1085 simply lacks it and stays a valid v1 document, so no schemaVersion
  // bump is required (the reviewState / packagedOutput precedent).
  reason: z.string().optional()
});

// Explicit delete-lock (ADR-020 decision 3, issue #568). An operator-set flag
// that hard-blocks archive/purge until cleared. Lives in the system-owned
// `administrative` namespace (see the namespace table above) so a user cannot
// clear their own protection through the editorial update path. Optional/
// additive: absent = unlocked, so no schemaVersion bump is required and every
// pre-#568 document remains a valid v1 document (mirroring the reviewState /
// packagedOutput optional-field precedent).
export const DeleteLockSchema = z.object({
  locked: z.boolean(),
  reason: z.string().optional(),
  lockedAt: z.string(),
  lockedBy: z.string().optional()
});

// ---------------------------------------------------------------------------
// External identifiers (issue #575, ADR-019).
//
// A namespaced correlation to an UPSTREAM system of record: `{ namespace, id }`.
// Modelled as a SET (array) — not a single scalar — so one asset can be
// correlated with more than one system simultaneously (e.g. an ingest MAM plus
// a rights registry). These are system-owned FOREIGN KEYS, not editorial
// content, so ADR-019 places the collection under the `administrative`
// namespace (system-provenance) rather than user-writable `descriptive`,
// consistent with the ADR-005 writer-provenance rules described in this file's
// header (lines 5-11) and grounded in ADR-009 lines 95-101.
//
// This is scope-limited to the DATA MODEL only: no lookup (#576) or uniqueness
// (#577) logic lives here. The field is OPTIONAL and additive, so documents
// written before #575 (field absent) still deserialize — no schemaVersion bump
// is required, and all v1 documents remain valid.
export const ExternalIdentifierSchema: z.ZodType<ExternalIdentifier> = z.object({
  // Upstream system identifier, e.g. `ingest-mam`, `rights-registry`. A short,
  // opaque namespace label distinguishing which system of record `id` belongs
  // to. Non-empty so an entry always names its owning system.
  namespace: z.string().min(1),
  // The foreign key value in that system. Kept as an opaque string (systems
  // vary: UUIDs, numeric ids, slugs), non-empty so an entry always carries a
  // value.
  id: z.string().min(1)
});

// ---------------------------------------------------------------------------
// TAMS addressing (issue #165, sub-task of the #116 TAMS bridge epic).
//
// flowId + timerange are the pipeline/machine-derived addressing of an asset's
// media into a Time-addressable Media Store (TAMS). They are NOT editorial, so
// they live under the machine-owned `structural` namespace (next to renditions,
// manifests, derivedFrom, versionOf) — never under user-writable `descriptive`.
// Both are optional and additive: documents written before #165 (fields absent)
// still deserialize, so no schemaVersion bump is required.
//
// Grammar is pinned 1:1 to ADR-008 "Time-addressing model"
// (docs/architecture/ADR-008-tams-gateway-contract.md, lines 100-114): a TAMS
// timerange is `[<seconds>:<nanoseconds>_<seconds>:<nanoseconds>)` on the TAI
// timescale (e.g. `[0:0_10:0)`), where `[`/`]` are inclusive and `(`/`)` are
// exclusive bounds, and open-ended ranges are permitted. flowId is a TAMS flow
// UUID; a source can carry many flows (ADR-008 line 114), so the field is
// modelled as an OPTIONAL ARRAY of UUIDs (many-per-source cardinality).

// A single TAI point: `<seconds>:<nanoseconds>` (both non-negative integers).
const TAI_POINT = String.raw`\d+:\d+`;

// TAMS timerange grammar (ADR-008). Accepted forms; bracketing must be BALANCED
// (both an inclusive `[`/`]` or exclusive `(`/`)` bound, or neither):
//   - bounded closed range:   `[start_end)`  e.g. `[0:0_10:0)`
//   - open-start range:       `[_end)`       (all time up to `end`)
//   - open-end range:         `[start_)`     (from `start` onwards)
//   - fully open range:       `[_)` / `_`    (all time)
//   - single instant:         `[start]`      (a single TAI point)
// Bare (unbracketed) `start_end` / `start` are also accepted; the gateway
// echoes the canonical bracketed form back. This is a syntactic guard, not a
// semantic one (it does not assert start <= end).
export const TAMS_TIMERANGE_REGEX = new RegExp(
  '^' +
    '(?:' +
    // bracketed forms: an open bound `[`/`(`, the body, then a close `]`/`)`.
    `[\\[(](?:(?:${TAI_POINT})?_(?:${TAI_POINT})?|${TAI_POINT})[\\])]` +
    // bare (unbracketed) forms: a range body or a lone point.
    `|(?:${TAI_POINT})?_(?:${TAI_POINT})?` +
    `|${TAI_POINT}` +
    ')' +
    '$'
);

export const TamsTimerangeSchema = z
  .string()
  .regex(TAMS_TIMERANGE_REGEX, 'must be a TAMS TAI timerange, e.g. [0:0_10:0) (ADR-008)');
export type TamsTimerange = z.infer<typeof TamsTimerangeSchema>;

// TAMS flow ids are UUIDs. A source can carry many flows, so this is an array.
export const TamsFlowIdSchema = z.string().uuid();

// The structural TAMS addressing block. Both fields optional/additive.
export const TamsAddressingSchema = z.object({
  // Many-per-source: an asset's media may be represented by multiple TAMS flows
  // (ADR-008 line 114). Optional array of flow UUIDs.
  flowIds: z.array(TamsFlowIdSchema).optional(),
  // Canonical timerange of the asset's media in TAMS (validated grammar).
  timerange: TamsTimerangeSchema.optional()
});
export type TamsAddressing = z.infer<typeof TamsAddressingSchema>;

// ---------------------------------------------------------------------------
// Storage tiering (ADR-019, issue #556)
//
// The physical byte-location axis of an asset's bytes (`hot` | `archive`) tracked
// PER BYTE CLASS (ADR-019 D3), plus any in-flight rehydrate (ADR-019 D4). It is
// machine/pipeline-derived (a property of WHERE bytes live, next to renditions,
// manifests, packagedOutput), so it lives under the `structural` namespace —
// NEVER under user-writable `descriptive`, and NEVER on the lifecycle `state`
// (ADR-019 D6 firewall). Both fields optional/additive: documents written before
// #556 (block absent) still deserialize as the all-`hot`, nothing-rehydrating
// default (fromAssetDocument), so no schemaVersion bump is required.
// ---------------------------------------------------------------------------

const RehydrateStateSchema = z.object({
  byteClass: z.enum(STORAGE_BYTE_CLASSES),
  startedAt: z.string()
});

export const StorageTieringSchema = z.object({
  // Tier per byte class. Absent classes are treated as `hot` by the mapper.
  tiers: z.record(z.enum(STORAGE_BYTE_CLASSES), z.enum(STORAGE_TIERS)).default({}),
  // Byte classes with a restore in flight (ADR-019 D4). Empty means none.
  rehydrating: z.array(RehydrateStateSchema).default([])
});
export type DocStorageTiering = z.infer<typeof StorageTieringSchema>;

// ---------------------------------------------------------------------------
// Asset document (the four-namespace aggregate root)
// ---------------------------------------------------------------------------

// Per-tag provenance entry (issue #1360). Mirrors the `TagProvenance` type in
// asset-repo.ts: `addedBy` is the acting principal (null when none was
// resolvable, including for tags that predate this field) and `addedAt` is an
// ISO-8601 instant (null when the attach time is unknown).
export const TagProvenanceSchema = z.object({
  addedBy: z.string().nullable(),
  addedAt: z.string().nullable()
});
export type DocTagProvenance = z.infer<typeof TagProvenanceSchema>;

// Who created the asset (issue #1369). Mirrors the `CreatedBy` type in
// asset-repo.ts: `id` is the acting principal recorded at creation time and is
// REQUIRED whenever the block exists at all; `name` is an OPTIONAL display label
// that is simply absent when none was supplied. "No creator recorded" is
// expressed by the WHOLE BLOCK being absent (see administrative.createdBy
// below), never by a present block with an empty id — so there is exactly one
// representation of the unknown case and it is the one every pre-#1369 document
// already has.
export const CreatedBySchema = z.object({
  id: z.string().min(1),
  name: z.string().optional()
});
export type DocCreatedBy = z.infer<typeof CreatedBySchema>;

export const AssetDocumentSchema = z.object({
  _id: z.string(), // ULID
  _rev: z.string().optional(), // CouchDB MVCC token
  type: z.literal('asset'),
  schemaVersion: z.literal(ASSET_SCHEMA_VERSION),
  state: z.string(), // AssetState; #54 will tighten this to an enum

  descriptive: z.object({
    title: z.string(),
    // Human-readable URL-safe handle (issue #131). Optional so documents written
    // before slugs existed still deserialize (field simply absent).
    slug: z.string().optional(),
    description: z.string().optional(),
    tags: z.array(z.string()).default([]),
    // Per-tag provenance (issue #1360), keyed by tag value. `tags` above stays
    // the source of truth for membership; this map only annotates it.
    //
    // BACKWARD COMPATIBILITY (no data migration): the field is OPTIONAL, so
    // every document written before #1360 still parses — it simply has no map,
    // and `fromAssetDocument` maps that to `tagProvenance: undefined`, which
    // reads as `{ addedBy: null, addedAt: null }` per tag. Both members are
    // nullable for the same reason, so a tag attached by an unidentifiable
    // actor is storable without fabricating one. `schemaVersion` is therefore
    // NOT bumped: this is a purely additive, optional field.
    tagProvenance: z.record(TagProvenanceSchema).optional(),
    language: z.string().optional(),
    custom: z.record(z.unknown()).default({})
  }),

  technical: z
    .object({
      container: z.string().optional(),
      durationMs: z.number().optional(),
      video: z.array(VideoTrackSchema).optional(),
      audio: z.array(AudioTrackSchema).optional(),
      checksum: z.object({ algo: z.string(), value: z.string() }).optional(),
      probe: z.object({ source: z.string(), probedAt: z.string() }).optional(),
      error: z.string().optional()
    })
    .default({}),

  administrative: z.object({
    createdAt: z.string(),
    updatedAt: z.string(),
    // WHO created the asset (issue #1369), recorded once at creation time and
    // immutable afterwards. It sits here beside `createdAt` — the WHEN of the
    // same event — because it is system-owned provenance (ADR-005
    // `administrative`), NOT editorial content a caller may patch under
    // `descriptive`.
    //
    // BACKWARD COMPATIBILITY (no data migration, no schemaVersion bump): the
    // field is OPTIONAL, so every document written before #1369 still parses —
    // it simply carries no block, and `fromAssetDocument` maps that to
    // `createdBy: null`, which is what the read contract publishes. The same
    // absence is written for an asset created on a path with no resolvable
    // principal, so "legacy" and "unattributable" are one byte-identical shape.
    createdBy: CreatedBySchema.optional(),
    source: z.object({
      method: z.enum(ASSET_SOURCE_METHODS),
      originUri: z.string().optional()
    }),
    storage: z.object({ bucket: z.string(), key: z.string(), sizeBytes: z.number() }).optional(),
    rights: z
      .object({ license: z.string().optional(), expiresAt: z.string().nullable().optional() })
      .optional(),
    provenance: z.array(ProvenanceEntrySchema).default([]),
    statusHistory: z.array(StatusTransitionSchema).default([]),
    // Editorial review state (issue #134), DISTINCT from lifecycle `state`.
    // `.default('draft')` means documents written before reviewState existed
    // (the field simply absent) deserialize as `draft` — no schemaVersion bump
    // is required, so all v1 documents remain valid.
    reviewState: z.enum(ASSET_REVIEW_STATES).default('draft'),
    // Namespaced external identifiers (issue #575, ADR-019): a set of
    // { namespace, id } foreign keys to upstream systems of record. System-owned
    // mapping data, so it lives here under `administrative` — NOT under
    // user-writable `descriptive`. Optional so documents written before #575
    // (field absent) still deserialize; no schemaVersion bump required. Lookup
    // (#576) and uniqueness (#577) are intentionally out of scope here.
    externalIdentifiers: z.array(ExternalIdentifierSchema).optional(),
    // Explicit delete-lock (ADR-020 decision 3, issue #568). Optional so
    // documents written before #568 (field absent) still deserialize as
    // unlocked — no schemaVersion bump required, all v1 documents remain valid.
    deleteLock: DeleteLockSchema.optional(),
    // The provisioned stack this asset was created against (issue #1097).
    // System-owned provenance of WHERE the asset lives — not editorial — so it
    // belongs here under `administrative`, beside `source` and `storage`, and
    // NOT under user-writable `descriptive`. Optional so documents written
    // before #1097 (field absent) still deserialize; no schemaVersion bump is
    // required, all v1 documents remain valid, and an absent value keeps the
    // previous first-listed-stack resolution.
    stackName: z.string().optional(),
    // Media ID (ADR-028 D7, issue #1366): the short, human-quotable permanent
    // identifier `<CODE>-<NUMBER>`, minted by the repository on create. SYSTEM-OWNED
    // provenance, so it sits here beside `externalIdentifiers` and `stackName` and
    // NOT under user-writable `descriptive` where `slug` lives — a caller must not
    // be able to change it through the editorial patch path. Optional so documents
    // written before #1366 (field absent) still deserialize; no schemaVersion bump
    // is required and all v1 documents remain valid.
    mediaId: z.string().optional()
  }),

  structural: z
    .object({
      renditions: z.array(RenditionSchema).default([]),
      manifests: z.object({ hls: z.string().optional(), dash: z.string().optional() }).optional(),
      // Durable packaged-output location (issue #502): the packaged bucket, the
      // full job-nested prefix (`<assetId>/<packagerJobId>/`) the packager wrote
      // under, and the master HLS/DASH manifest object keys. Persisted so
      // stream/delivery resolves the REAL manifest objects rather than a derived
      // flat path. Optional so documents written before #502 (field absent) still
      // deserialize — no schemaVersion bump required.
      packagedOutput: z
        .object({
          bucket: z.string().optional(),
          prefix: z.string().optional(),
          masterHlsKey: z.string().optional(),
          masterDashKey: z.string().optional()
        })
        .optional(),
      // The packaged output no longer describes the asset's current renditions
      // (issue #1290): a re-encode succeeded, `renditions` was rewritten, and no
      // new package followed — so `manifests` / `packagedOutput` above still
      // describe the PREVIOUS encode. Pipeline-derived, so it belongs here under
      // `structural` beside the two fields it qualifies, NOT under editorial
      // `descriptive` (ADR-005 writer provenance). Optional, only ever persisted
      // as `true`, so documents written before #1290 (field absent) still
      // deserialize as not-stale — no schemaVersion bump required.
      packagedOutputStale: z.boolean().optional(),
      thumbnails: z.array(ThumbnailSchema).optional(),
      // Scaled thumbnail variants (issue #1303). Optional and only ever written
      // non-empty, so pre-#1303 documents and every flag-off extraction leave
      // the field absent.
      thumbnailSizes: z.array(ThumbnailSizeSchema).optional(),
      collections: z.array(z.string()).default([]),
      derivedFrom: z.string().nullable().optional(),
      // Version-chain linkage (issue #118), DISTINCT from `derivedFrom` (which
      // persists the parentId hierarchy). Both optional so documents written
      // before #118 (field simply absent) still deserialize — no schemaVersion
      // bump is required, all v1 documents remain valid.
      versionOf: z.string().nullable().optional(),
      versionGroupId: z.string().nullable().optional(),
      packagingError: z.string().optional(),
      // DRM protection state of the packaged output (ADR-008 §8/D7, issue
      // #1259). Lives here beside `packagedOutput` / `packagingError` because it
      // is pipeline-derived — NOT under user-writable `descriptive`. Optional so
      // documents written before #1259 (field absent) still deserialize, and
      // never written at all while `DRM_ENABLED` is off (ADR-008 D9) — so no
      // schemaVersion bump is required. Key identifiers only, never keys (D4).
      drm: AssetDrmSchema.optional(),
      // Last auto-subtitles generation failure (issue #114). Optional so
      // documents written before #114 (field absent) still deserialize — no
      // schemaVersion bump required.
      subtitlesError: z.string().optional(),
      // Scene/shot-detection metadata (issue #115) and the last detection
      // failure. Both optional so documents written before #115 (fields absent)
      // still deserialize — no schemaVersion bump required.
      sceneDetection: SceneDetectionSchema.optional(),
      sceneDetectionError: z.string().optional(),
      editorialAudio: z.array(EditorialAudioTrackSchema).optional(),
      editorialSubtitles: z.array(EditorialSubtitleTrackSchema).optional(),
      // TAMS time-addressable bridge addressing (issue #165). Machine/pipeline
      // -derived (flow UUIDs + validated TAI timerange grammar, ADR-008), so it
      // lives here under `structural` — NOT under user-writable `descriptive`.
      // Optional so documents written before #165 (field absent) still parse.
      tams: TamsAddressingSchema.optional(),
      // Storage-tier state (ADR-019, issue #556): per-byte-class `hot`/`archive`
      // location + in-flight rehydrate. Machine/pipeline-derived, so it lives
      // here under `structural` — NOT under `descriptive`, and NOT on `state`
      // (the tier/status firewall, ADR-019 D6). Optional so documents written
      // before #556 (field absent) still deserialize as the all-`hot` default.
      storageTiering: StorageTieringSchema.optional()
    })
    .default({ renditions: [], collections: [] })
});

export type AssetDocument = z.infer<typeof AssetDocumentSchema>;

// ---------------------------------------------------------------------------
// Mappers: flat domain Asset  <->  four-namespace document
// ---------------------------------------------------------------------------

function technicalFromAsset(asset: Asset): AssetDocument['technical'] {
  const tm = asset.technicalMetadata;
  const technical: AssetDocument['technical'] = {};
  // Per-track video, read back onto the flat Asset by `technicalToAsset` below
  // (issue #978). `technicalMetadata` stays AUTHORITATIVE for the four
  // attributes it carries — a re-probe writes them through unchanged — while
  // the stored track's `index` / `frameRate` and any second-and-later track
  // survive the round-trip instead of being dropped. With no stored tracks this
  // produces exactly the single-entry array it always did.
  const storedVideo = asset.videoTracks ?? [];
  if (tm) {
    technical.container = tm.containerFormat;
    technical.durationMs = Math.round(tm.durationSeconds * 1000);
    // `frameRate` / `startTimecode` are written only when the probe reported them
    // (issue #1066) so an audio-only or timecode-less source stores no key at all
    // rather than a misleading 0 / empty string.
    technical.video = [
      {
        ...storedVideo[0],
        codec: tm.codec,
        width: tm.width,
        height: tm.height,
        bitrateBps: tm.bitrateBps,
        ...(tm.frameRate !== undefined ? { frameRate: tm.frameRate } : {}),
        ...(tm.startTimecode !== undefined ? { startTimecode: tm.startTimecode } : {})
      },
      ...storedVideo.slice(1)
    ];
    technical.audio = tm.audioTracks?.map((a) => ({
      index: a.index,
      codec: a.codec,
      channels: a.channels,
      sampleRateHz: a.sampleRateHz
    }));
    technical.probe = { source: 'eyevinn-ffmpeg-s3', probedAt: tm.extractedAt };
  } else if (storedVideo.length > 0) {
    // Probed tracks with no probe block (so no flattened `technicalMetadata`)
    // still round-trip rather than being erased by the next write.
    technical.video = storedVideo;
  }
  if (asset.technicalMetadataError) {
    technical.error = asset.technicalMetadataError;
  }
  return technical;
}

function technicalToAsset(
  technical: AssetDocument['technical']
): Pick<Asset, 'technicalMetadata' | 'technicalMetadataError' | 'videoTracks'> {
  const v = technical.video?.[0];
  let technicalMetadata: Asset['technicalMetadata'] = null;
  if (v && technical.probe) {
    technicalMetadata = {
      codec: v.codec,
      width: v.width,
      height: v.height,
      durationSeconds: technical.durationMs !== undefined ? technical.durationMs / 1000 : 0,
      bitrateBps: v.bitrateBps ?? 0,
      containerFormat: technical.container ?? '',
      audioTracks: (technical.audio ?? []).map((a) => ({
        index: a.index,
        codec: a.codec,
        channels: a.channels,
        sampleRateHz: a.sampleRateHz
      })),
      extractedAt: technical.probe.probedAt,
      // Both optional on the document (issue #1066): a document written before
      // the fields existed reads back with them absent, not zeroed.
      ...(v.frameRate !== undefined ? { frameRate: v.frameRate } : {}),
      ...(v.startTimecode !== undefined ? { startTimecode: v.startTimecode } : {})
    };
  }
  // Every stored video track, projected onto the flat Asset (issue #978).
  // Undefined (not []) when the document has no `technical.video` block, so an
  // unprobed asset stays clean and a later write does not invent an array.
  const videoTracks = technical.video?.map((t) => ({ ...t }));
  return { technicalMetadata, technicalMetadataError: technical.error, videoTracks };
}

// Map a flat domain Asset to its persisted four-namespace document body.
export function toAssetDocument(
  asset: Asset,
  opts: { rev?: string; storageBucket?: string; storageSizeBytes?: number } = {}
): AssetDocument {
  const doc: AssetDocument = {
    _id: asset.id,
    type: 'asset',
    schemaVersion: ASSET_SCHEMA_VERSION,
    state: asset.status,
    descriptive: {
      title: asset.name,
      slug: asset.slug,
      description: asset.description,
      tags: asset.tags ?? [],
      // Per-tag provenance (issue #1360). Written only when there is something
      // to write, so an asset with no provenance round-trips with the field
      // ABSENT — byte-identical to a pre-#1360 document.
      tagProvenance:
        asset.tagProvenance && Object.keys(asset.tagProvenance).length > 0
          ? asset.tagProvenance
          : undefined,
      custom: (asset.metadata as Record<string, unknown>) ?? {}
    },
    technical: technicalFromAsset(asset),
    administrative: {
      createdAt: asset.createdAt,
      updatedAt: asset.updatedAt,
      source: {
        method: (asset.sourceMethod ?? 'upload') as AssetSourceMethod,
        originUri: asset.originUri
      },
      provenance: asset.provenance ?? [],
      statusHistory: asset.statusHistory,
      // Editorial review state (issue #134). Absent on the flat asset means the
      // asset has never been moved out of draft; persist the default explicitly.
      reviewState: asset.reviewState ?? 'draft'
    },
    // externalIdentifiers (issue #575) is attached below, only when present, so
    // pre-#575 assets round-trip with the field absent (back-compat).
    structural: {
      renditions: asset.renditions ?? [],
      collections: asset.collections ?? [],
      derivedFrom: asset.parentId ?? null,
      // Version-chain linkage (issue #118). Persisted next to derivedFrom but
      // semantically independent of the parentId hierarchy.
      versionOf: asset.versionOfAssetId ?? null,
      versionGroupId: asset.versionGroupId ?? null
    }
  };
  // Explicit delete-lock (ADR-020 decision 3, issue #568). Only persisted when
  // the asset actually carries a lock object, so pre-#568 assets round-trip with
  // the field absent (back-compat).
  if (asset.deleteLock) {
    doc.administrative.deleteLock = {
      locked: asset.deleteLock.locked,
      reason: asset.deleteLock.reason,
      lockedAt: asset.deleteLock.lockedAt,
      lockedBy: asset.deleteLock.lockedBy
    };
  }
  if (opts.rev) {
    doc._rev = opts.rev;
  }
  // Namespaced external identifiers (issue #575). Only persisted when the asset
  // actually carries entries, so pre-#575 assets round-trip with the field
  // absent (back-compat), mirroring the TAMS/packagedOutput pattern.
  if (asset.externalIdentifiers && asset.externalIdentifiers.length > 0) {
    doc.administrative.externalIdentifiers = asset.externalIdentifiers;
  }
  // Durable stack identity (issue #1097). Only persisted when the asset actually
  // carries one, so pre-#1097 assets (and assets created outside a request)
  // round-trip with the field absent — the documented legacy case.
  if (asset.stackName) {
    doc.administrative.stackName = asset.stackName;
  }
  // Media ID (issue #1366). Only persisted when the asset actually carries one,
  // so pre-#1366 assets round-trip with the field absent (back-compat), mirroring
  // the externalIdentifiers / stackName pattern above.
  if (asset.mediaId) {
    doc.administrative.mediaId = asset.mediaId;
  }
  // Immutable creator (issue #1369). Written ONLY when a creator was actually
  // recorded, so an asset with none (`null`/`undefined`) round-trips with the
  // field ABSENT — byte-identical to a pre-#1369 document — and the two unknown
  // states cannot diverge in storage. `name` is likewise written only when
  // present, so "no display name" is absence rather than an empty string.
  if (asset.createdBy && asset.createdBy.id) {
    doc.administrative.createdBy =
      asset.createdBy.name !== undefined
        ? { id: asset.createdBy.id, name: asset.createdBy.name }
        : { id: asset.createdBy.id };
  }
  if (asset.objectKey) {
    doc.administrative.storage = {
      bucket: opts.storageBucket ?? '',
      key: asset.objectKey,
      // Issue #1059: the size recorded at ingest completion now actually lands
      // here (and is read back in fromAssetDocument). Before #1059 nothing ever
      // supplied a size and this slot was unconditionally 0; `?? 0` keeps that
      // exact behaviour for assets that carry no recorded size, so the document
      // shape is unchanged and no schemaVersion bump is required.
      sizeBytes: asset.sourceSizeBytes ?? opts.storageSizeBytes ?? 0
    };
  }
  if (asset.manifestUrls && (asset.manifestUrls.hls || asset.manifestUrls.dash)) {
    doc.structural.manifests = { hls: asset.manifestUrls.hls, dash: asset.manifestUrls.dash };
  }
  if (asset.packagingError) {
    doc.structural.packagingError = asset.packagingError;
  }
  // Durable packaged-output location (issue #502). Only persisted when the asset
  // carries at least one coordinate, so pre-#502 assets round-trip with the field
  // absent (back-compat).
  if (
    asset.packagedOutput &&
    (asset.packagedOutput.bucket ||
      asset.packagedOutput.prefix ||
      asset.packagedOutput.masterHlsKey ||
      asset.packagedOutput.masterDashKey)
  ) {
    doc.structural.packagedOutput = {
      bucket: asset.packagedOutput.bucket,
      prefix: asset.packagedOutput.prefix,
      masterHlsKey: asset.packagedOutput.masterHlsKey,
      masterDashKey: asset.packagedOutput.masterDashKey
    };
  }
  // Packaged-output staleness (issue #1290). Only persisted when the asset is
  // actually stale, so a not-stale asset round-trips with the field absent —
  // absence is the not-stale state, exactly as for pre-#1290 documents.
  if (asset.packagedOutputStale) {
    doc.structural.packagedOutputStale = true;
  }
  // DRM protection state (ADR-008 §8, issue #1259). TWO gates, both required:
  //   1. `drmEnabled()` — with `DRM_ENABLED` off (the default, ADR-008 D9) the
  //      slot is never written, whatever the in-memory asset happens to carry,
  //      so a flag-off document is byte-identical to a pre-#1259 one.
  //   2. the asset actually carries a block — so an asset that never requested
  //      protection round-trips with the field absent (back-compat), exactly as
  //      for `packagedOutput`.
  if (drmEnabled()) {
    if (asset.drm) {
      doc.structural.drm = drmToDoc(asset.drm);
    }
  } else if (asset[PRESERVED_DRM]) {
    // Flag OFF but the document we were built from already held a block: write
    // it back verbatim instead of dropping it. Every CouchDB write seam is
    // `toDoc(patch(fromDoc(current)))` with no merge of the prior body
    // (couch-asset-repo.ts), so without this an unrelated write — a rename, a
    // thumbnail, a status change — would permanently delete key identifiers,
    // licence URLs and `protectedAt`. The kill switch stops the feature; it
    // must not destroy state (ADR-008 D9). Nothing NEW is ever written with the
    // flag off: `asset.drm` is still ignored, and an asset that never had a
    // persisted block still round-trips with the field absent.
    doc.structural.drm = drmToDoc(asset[PRESERVED_DRM]);
  }
  if (asset.subtitlesError) {
    doc.structural.subtitlesError = asset.subtitlesError;
  }
  if (asset.sceneMetadata) {
    doc.structural.sceneDetection = {
      boundaries: asset.sceneMetadata.boundaries,
      sceneCount: asset.sceneMetadata.sceneCount,
      detectedAt: asset.sceneMetadata.detectedAt
    };
  }
  if (asset.sceneDetectionError) {
    doc.structural.sceneDetectionError = asset.sceneDetectionError;
  }
  if (asset.thumbnails && asset.thumbnails.length > 0) {
    doc.structural.thumbnails = asset.thumbnails.map((objectKey) => ({ objectKey }));
  }
  // Scaled variants (issue #1303). Only persisted when non-empty, so an asset
  // extracted with the flag off is byte-identical to a pre-#1303 document.
  if (asset.thumbnailSizes && asset.thumbnailSizes.length > 0) {
    doc.structural.thumbnailSizes = asset.thumbnailSizes;
  }
  if (asset.audioTracks && asset.audioTracks.length > 0) {
    doc.structural.editorialAudio = asset.audioTracks;
  }
  if (asset.subtitleTracks && asset.subtitleTracks.length > 0) {
    doc.structural.editorialSubtitles = asset.subtitleTracks;
  }
  // TAMS addressing (issue #165). Only persist the block when the asset actually
  // carries flow ids and/or a timerange, so pre-#165 assets round-trip with the
  // field absent (back-compat).
  const hasTamsFlowIds = asset.tamsFlowIds && asset.tamsFlowIds.length > 0;
  if (hasTamsFlowIds || asset.tamsTimerange) {
    doc.structural.tams = {};
    if (hasTamsFlowIds) {
      doc.structural.tams.flowIds = asset.tamsFlowIds;
    }
    if (asset.tamsTimerange) {
      doc.structural.tams.timerange = asset.tamsTimerange;
    }
  }
  // Storage tiering (ADR-019, issue #556). Only persist the block when the asset
  // actually carries non-default tier state (any class `archive`, or a rehydrate
  // in flight), so pre-#556 assets and all-`hot` assets round-trip with the field
  // absent (back-compat) — the mapper below fills the all-`hot` default on read.
  if (asset.storageTiering && isNonDefaultTiering(asset.storageTiering)) {
    const tiers: Partial<Record<StorageByteClass, StorageTier>> = {};
    for (const [cls, tier] of Object.entries(asset.storageTiering.tiers)) {
      // Persist only the archived classes; `hot` is the implicit default on read.
      if (tier === 'archive') {
        tiers[cls as StorageByteClass] = tier;
      }
    }
    doc.structural.storageTiering = {
      tiers,
      rehydrating: asset.storageTiering.rehydrating ?? []
    };
  }
  return doc;
}

// Map the flat domain `AssetDrm` onto its persisted `structural.drm` block
// (ADR-008 §8, issue #1259) and back. Both directions copy field by field —
// never a spread of the caller's object — so:
//   - only CONTRACTED members are persisted: any extra member a caller smuggled
//     onto the object (above all a content key, ADR-008 D4) is dropped here as
//     well as by the Zod parse, not relied on either one alone;
//   - the nested `keyIds` entries and the `licenceUrls` map are COPIED, so the
//     stored document and the returned asset never share a reference with the
//     caller (the `clone()` discipline in pipeline-repo.ts);
//   - optional members ABSENT on the input stay absent on the output (the
//     conditional-spread convention used for `statusHistory[].reason` above),
//     so a document carries no `"protectedAt": undefined`-style keys and the
//     round-trip is value-identical rather than merely toEqual-identical.
function drmToDoc(drm: AssetDrm): DocAssetDrm {
  return {
    status: drm.status,
    providerId: drm.providerId,
    scheme: drm.scheme,
    systems: [...drm.systems],
    keyIds: drm.keyIds.map((k) => ({ trackGroup: k.trackGroup, keyId: k.keyId })),
    requestedAt: drm.requestedAt,
    ...(drm.licenceUrls !== undefined ? { licenceUrls: { ...drm.licenceUrls } } : {}),
    ...(drm.certificateUrl !== undefined ? { certificateUrl: drm.certificateUrl } : {}),
    ...(drm.protectedAt !== undefined ? { protectedAt: drm.protectedAt } : {}),
    ...(drm.error !== undefined ? { error: drm.error } : {}),
    ...(drm.errorCode !== undefined ? { errorCode: drm.errorCode } : {}),
    ...(drm.packageJobId !== undefined ? { packageJobId: drm.packageJobId } : {})
  };
}

// Read a persisted `structural.drm` block back onto the flat domain type. An
// absent block maps to `undefined` (never a partial object), so an asset that
// never requested protection — and EVERY asset while `DRM_ENABLED` is off, which
// is enforced at the call site in `fromAssetDocument` — stays clean, mirroring
// how `packagedOutput` reads back.
function drmFromDoc(block: DocAssetDrm | undefined): AssetDrm | undefined {
  if (!block) {
    return undefined;
  }
  return {
    status: block.status,
    providerId: block.providerId,
    scheme: block.scheme,
    systems: [...block.systems],
    keyIds: block.keyIds.map((k) => ({ trackGroup: k.trackGroup, keyId: k.keyId })),
    requestedAt: block.requestedAt,
    ...(block.licenceUrls !== undefined ? { licenceUrls: { ...block.licenceUrls } } : {}),
    ...(block.certificateUrl !== undefined ? { certificateUrl: block.certificateUrl } : {}),
    ...(block.protectedAt !== undefined ? { protectedAt: block.protectedAt } : {}),
    ...(block.error !== undefined ? { error: block.error } : {}),
    ...(block.errorCode !== undefined ? { errorCode: block.errorCode } : {}),
    ...(block.packageJobId !== undefined ? { packageJobId: block.packageJobId } : {})
  };
}

// True when a tiering state carries anything other than the all-`hot`,
// nothing-rehydrating default: any byte class on `archive`, or a rehydrate in
// flight. Used to decide whether the block is worth persisting (back-compat).
function isNonDefaultTiering(tiering: StorageTiering): boolean {
  const anyArchived = Object.values(tiering.tiers).some((t) => t === 'archive');
  const anyRehydrating = (tiering.rehydrating?.length ?? 0) > 0;
  return anyArchived || anyRehydrating;
}

// Map a persisted storage-tiering block back to the flat domain `StorageTiering`
// (ADR-019, issue #556). Starts from the all-`hot`, nothing-rehydrating default
// and overlays any persisted archived classes / in-flight rehydrates, so an
// absent block reads as concretely all-`hot` (never undefined) and a partial
// block (only archived classes persisted) fills the remaining classes as `hot`.
function storageTieringFromDoc(block: DocStorageTiering | undefined): StorageTiering {
  const tiering = defaultStorageTiering();
  if (!block) {
    return tiering;
  }
  for (const [cls, tier] of Object.entries(block.tiers)) {
    tiering.tiers[cls as StorageByteClass] = tier;
  }
  tiering.rehydrating = block.rehydrating ?? [];
  return tiering;
}

// Map a persisted four-namespace document back to the flat domain Asset.
export function fromAssetDocument(doc: AssetDocument): Asset {
  const technical = technicalToAsset(doc.technical ?? {});
  const manifestUrls =
    doc.structural?.manifests && (doc.structural.manifests.hls || doc.structural.manifests.dash)
      ? { hls: doc.structural.manifests.hls, dash: doc.structural.manifests.dash }
      : undefined;
  const thumbnails = doc.structural?.thumbnails?.map((t) => t.objectKey);
  // issue #1303: absent / empty maps back to undefined so the flat type stays
  // clean for every asset that never ran multi-size extraction.
  const thumbnailSizes = doc.structural?.thumbnailSizes;
  const renditions = doc.structural?.renditions;
  const collections = doc.structural?.collections;
  const derivedFrom = doc.structural?.derivedFrom ?? undefined;
  const versionOfAssetId = doc.structural?.versionOf ?? undefined;
  const versionGroupId = doc.structural?.versionGroupId ?? undefined;

  return {
    id: doc._id,
    name: doc.descriptive.title,
    slug: doc.descriptive.slug,
    description: doc.descriptive.description,
    status: doc.state as AssetStatus,
    // Editorial review state (issue #134). The schema defaults absent values to
    // `draft`, so legacy documents round-trip to `draft` rather than undefined.
    reviewState: doc.administrative.reviewState as AssetReviewState,
    // Explicit delete-lock (ADR-020 decision 3, issue #568). Absent maps to
    // undefined so pre-#568 assets stay clean (treated as unlocked everywhere).
    deleteLock: doc.administrative.deleteLock
      ? {
          locked: doc.administrative.deleteLock.locked,
          reason: doc.administrative.deleteLock.reason,
          lockedAt: doc.administrative.deleteLock.lockedAt,
          lockedBy: doc.administrative.deleteLock.lockedBy
        }
      : undefined,
    parentId: derivedFrom ?? undefined,
    versionOfAssetId,
    versionGroupId,
    objectKey: doc.administrative.storage?.key,
    // Size recorded at ingest completion (issue #1059). `0` is the pre-#1059
    // "nothing was ever recorded" placeholder, not a real zero-length source, so
    // it maps back to undefined — a legacy document must not be read as "this
    // object should be 0 bytes".
    sourceSizeBytes:
      doc.administrative.storage?.sizeBytes && doc.administrative.storage.sizeBytes > 0
        ? doc.administrative.storage.sizeBytes
        : undefined,
    statusHistory: (doc.administrative.statusHistory ?? []).map((t) => ({
      at: t.at,
      from: t.from as AssetStatus | null,
      to: t.to as AssetStatus,
      // Carried through only when the stored entry has one (issue #1085), so a
      // pre-#1085 entry round-trips without an added `reason: undefined` key.
      ...(t.reason !== undefined ? { reason: t.reason } : {})
    })),
    technicalMetadata: technical.technicalMetadata,
    technicalMetadataError: technical.technicalMetadataError,
    // Per-track video from `technical.video[]` (issue #978).
    videoTracks: technical.videoTracks,
    manifestUrls,
    packagingError: doc.structural?.packagingError,
    // Durable packaged-output location (issue #502). Absent block maps back to
    // undefined so pre-#502 assets stay clean (lazy-resolved at delivery time).
    packagedOutput: doc.structural?.packagedOutput
      ? {
          bucket: doc.structural.packagedOutput.bucket,
          prefix: doc.structural.packagedOutput.prefix,
          masterHlsKey: doc.structural.packagedOutput.masterHlsKey,
          masterDashKey: doc.structural.packagedOutput.masterDashKey
        }
      : undefined,
    // Packaged-output staleness (issue #1290). Read back only when the stored
    // document says `true`; anything else (absent, or an explicit `false`
    // written by an older/foreign writer) maps to undefined so the flat type
    // carries one representation of not-stale.
    packagedOutputStale: doc.structural?.packagedOutputStale === true ? true : undefined,
    // DRM protection state (ADR-008 §8, issue #1259). Gated on `drmEnabled()`
    // as well as on the block's presence: with `DRM_ENABLED` off (ADR-008 D9) a
    // block left in the document by an earlier flag-on run is NOT read back, so
    // nothing DRM-related can reach a response while the feature is off.
    drm: drmEnabled() ? drmFromDoc(doc.structural?.drm) : undefined,
    // ...but it is not LOST either: with the flag off, a block already in the
    // document is parked on the symbol-keyed preservation carrier so the next
    // write puts it back unchanged (see `PRESERVED_DRM`, src/types/drm.ts, and
    // the write gate in `toAssetDocument`). Absent from the object entirely
    // when the flag is on or when there is nothing persisted to preserve.
    ...(!drmEnabled() && doc.structural?.drm
      ? { [PRESERVED_DRM]: drmFromDoc(doc.structural.drm) as AssetDrm }
      : {}),
    subtitlesError: doc.structural?.subtitlesError,
    // Scene-detection metadata (issue #115). Absent structural.sceneDetection
    // maps to `undefined` (never detected) rather than `null`; the flat type
    // treats both as "no metadata yet". The last failure round-trips separately.
    sceneMetadata: doc.structural?.sceneDetection
      ? {
          boundaries: doc.structural.sceneDetection.boundaries,
          sceneCount: doc.structural.sceneDetection.sceneCount,
          detectedAt: doc.structural.sceneDetection.detectedAt
        }
      : undefined,
    sceneDetectionError: doc.structural?.sceneDetectionError,
    renditions: renditions && renditions.length > 0 ? renditions : undefined,
    thumbnails: thumbnails && thumbnails.length > 0 ? thumbnails : undefined,
    thumbnailSizes: thumbnailSizes && thumbnailSizes.length > 0 ? thumbnailSizes : undefined,
    metadata:
      doc.descriptive.custom && Object.keys(doc.descriptive.custom).length > 0
        ? doc.descriptive.custom
        : undefined,
    tags: doc.descriptive.tags && doc.descriptive.tags.length > 0 ? doc.descriptive.tags : undefined,
    // Per-tag provenance (issue #1360). Absent (pre-#1360 document) or empty
    // both map to undefined, which `tagProvenanceFor()` reads as
    // `{ addedBy: null, addedAt: null }` for each tag — no migration needed.
    tagProvenance:
      doc.descriptive.tagProvenance && Object.keys(doc.descriptive.tagProvenance).length > 0
        ? doc.descriptive.tagProvenance
        : undefined,
    audioTracks: doc.structural?.editorialAudio,
    subtitleTracks: doc.structural?.editorialSubtitles,
    // TAMS addressing (issue #165). Absent block / empty arrays map back to
    // undefined so the flat type stays clean for pre-#165 assets.
    tamsFlowIds:
      doc.structural?.tams?.flowIds && doc.structural.tams.flowIds.length > 0
        ? doc.structural.tams.flowIds
        : undefined,
    tamsTimerange: doc.structural?.tams?.timerange,
    // Storage tiering (ADR-019, issue #556). An absent block maps back to the
    // all-`hot`, nothing-rehydrating default so pre-#556 assets and all-`hot`
    // assets read as concretely `hot`, never undefined. Persisted archived
    // classes and in-flight rehydrates are merged over that default.
    storageTiering: storageTieringFromDoc(doc.structural?.storageTiering),
    sourceMethod: doc.administrative.source.method,
    originUri: doc.administrative.source.originUri,
    provenance: doc.administrative.provenance ?? [],
    // Namespaced external identifiers (issue #575). Absent / empty maps back to
    // undefined so the flat type stays clean for pre-#575 assets.
    externalIdentifiers:
      doc.administrative.externalIdentifiers && doc.administrative.externalIdentifiers.length > 0
        ? doc.administrative.externalIdentifiers
        : undefined,
    collections: collections && collections.length > 0 ? collections : undefined,
    // Durable stack identity (issue #1097). Absent on pre-#1097 documents, which
    // read back as undefined and keep the first-listed-stack behaviour.
    stackName: doc.administrative.stackName,
    // Media ID (issue #1366). Absent on pre-#1366 documents, which read back as
    // undefined — the documented legacy case until the backfill runs.
    mediaId: doc.administrative.mediaId,
    // Immutable creator (issue #1369). An absent block — every pre-#1369
    // document, and every asset created with no resolvable principal — reads
    // back as the CONCRETE `null` the API publishes, rather than `undefined`,
    // so no read path has to distinguish "legacy" from "none" and nothing fails
    // on a legacy asset.
    createdBy: doc.administrative.createdBy
      ? doc.administrative.createdBy.name !== undefined
        ? { id: doc.administrative.createdBy.id, name: doc.administrative.createdBy.name }
        : { id: doc.administrative.createdBy.id }
      : null,
    createdAt: doc.administrative.createdAt,
    updatedAt: doc.administrative.updatedAt
  };
}

export type { ExternalIdentifier, ProvenanceEntry };
