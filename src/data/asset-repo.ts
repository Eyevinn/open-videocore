// Asset repository.
//
// Abstracts asset persistence behind a workspace-scoped interface. Two
// implementations are provided:
//   - InMemoryAssetRepository: local dev / tests. Applies the SAME workspace
//     namespacing, ownership guards, state machine, and parent/child rules as
//     the CouchDB layer so behaviour is identical regardless of backend.
//   - CouchAssetRepository (see couch-asset-repo.ts): production, backed by
//     WorkspaceCouch (partitioned, ownership-aware) per ADR-001.
//
// This module also owns the asset lifecycle state machine and the audit trail
// so both backends share one definition (issue #3).

// ADR-003/#59: workspace guard removed (structural OSC isolation).
import { ulid } from 'ulid';
import { withinCreatedRange } from './created-range.js';
import { currentDocumentStackName } from '../services/request-stack-context.js';
import { InMemoryMediaIdMinter, normaliseMediaId } from './media-id.js';
// Shared DRM vocabulary (ADR-008 §5.1/§8), in its own module so the asset model
// and the per-execution request (pipeline-repo.ts) import the same enums
// without importing each other.
import type {
  DrmErrorCode,
  DrmStatus,
  DrmSystemId,
  ProtectionScheme,
  TrackTypeGroup
} from '../types/drm.js';
import { PRESERVED_DRM } from '../types/drm.js';

// ---------------------------------------------------------------------------
// Asset model + lifecycle
// ---------------------------------------------------------------------------

// Lifecycle states. An asset is created in `uploading` (payload not yet in
// MinIO), advances to `processing` once a transcode/analysis job is running,
// `ready` when it can be served, and `archived` as a terminal soft-deleted /
// retired state.
// `failed` is a non-terminal error state for an asset whose ingest could not
// complete (issue #5 URL-pull). From `failed` a caller may retry (back to
// `uploading`/`processing`) or archive it.
export const ASSET_STATUSES = ['uploading', 'processing', 'ready', 'failed', 'archived'] as const;
export type AssetStatus = (typeof ASSET_STATUSES)[number];

// Allowed forward transitions. Anything not listed is rejected with 422.
// `archived` is terminal. We allow `ready -> processing` so a ready asset can
// be re-processed (e.g. a new rendition pass) before going back to ready.
const ALLOWED_TRANSITIONS: Record<AssetStatus, readonly AssetStatus[]> = {
  uploading: ['processing', 'failed', 'archived'],
  processing: ['ready', 'failed', 'archived'],
  ready: ['processing', 'archived'],
  failed: ['uploading', 'processing', 'archived'],
  archived: []
};

export function isValidTransition(from: AssetStatus, to: AssetStatus): boolean {
  if (from === to) {
    return true; // idempotent no-op transitions are allowed
  }
  return ALLOWED_TRANSITIONS[from].includes(to);
}

// ---------------------------------------------------------------------------
// Review state (issue #134, sub-task of #117)
// ---------------------------------------------------------------------------

// Editorial review state, DISTINCT from the lifecycle `status` above. Where
// `status` tracks the technical/ingest lifecycle (uploading -> ... -> archived),
// `reviewState` tracks a human approval workflow layered on top of it. The two
// are INDEPENDENT: a `ready` asset can be `draft`, `in-review`, `approved`, or
// `rejected`, and moving one never moves the other.
//
// An asset starts in `draft`. Absent/legacy assets and documents are treated as
// `draft` (see asset-document.ts) so backward compatibility is preserved.
export const ASSET_REVIEW_STATES = ['draft', 'in-review', 'approved', 'rejected'] as const;
export type AssetReviewState = (typeof ASSET_REVIEW_STATES)[number];

// Allowed forward transitions for the review workflow. Anything not listed is
// rejected with 422 (same mapping as the lifecycle machine).
//   draft      -> in-review                submit for review
//   in-review  -> approved | rejected      reviewer decision
//   rejected   -> in-review                resubmit after changes (re-review)
//   approved   -> in-review                re-open an approved asset for
//                                          re-review (e.g. a later edit needs
//                                          fresh sign-off). `approved` is NOT
//                                          terminal so content can always be
//                                          pulled back into review — a common
//                                          editorial need — while still barring
//                                          direct approved -> rejected without a
//                                          re-review step.
//
// RE-REVIEW PATHS, EXPLICITLY (issue #897): BOTH `approved` and `rejected`
// return to `in-review`, and to NOTHING ELSE. Neither returns to `draft`:
// `draft` is an ENTRY state only — once an asset has been submitted it can
// never go back to `draft`, and no edge anywhere in the table targets `draft`.
// There is also no direct `approved -> rejected` or `rejected -> approved`; a
// verdict can only be changed by passing through `in-review` again. This table
// is the single source of truth for the graph — `isValidReviewTransition()`
// (the 422 gate) and `allowedReviewTransitions()` (what the API advertises)
// both read it, so the enforced and the advertised graph cannot drift apart.
const ALLOWED_REVIEW_TRANSITIONS: Record<AssetReviewState, readonly AssetReviewState[]> = {
  draft: ['in-review'],
  'in-review': ['approved', 'rejected'],
  approved: ['in-review'],
  rejected: ['in-review']
};

export function isValidReviewTransition(from: AssetReviewState, to: AssetReviewState): boolean {
  if (from === to) {
    return true; // idempotent no-op transitions are allowed
  }
  return ALLOWED_REVIEW_TRANSITIONS[from].includes(to);
}

// The legal next review states from `from` (issue #897), read from the same
// ALLOWED_REVIEW_TRANSITIONS table `isValidReviewTransition()` validates
// against. Exposed so a client can offer only the moves the machine permits
// instead of offering all four states and discovering the illegal ones as 422s
// — and so that gating is never a client-side copy of this graph.
//
// `from` defaults to `draft` for assets that have no reviewState yet, matching
// applyReviewState(). Returns a fresh array (the table itself is readonly and
// must not escape) and deliberately EXCLUDES `from` itself: re-sending the
// current state is accepted as an idempotent no-op (see above), but it is not a
// move, so advertising it as a transition would put a button on the screen that
// changes nothing.
export function allowedReviewTransitions(from: AssetReviewState | undefined): AssetReviewState[] {
  return [...ALLOWED_REVIEW_TRANSITIONS[from ?? 'draft']];
}

export type StatusTransition = {
  at: string; // ISO timestamp
  from: AssetStatus | null; // null for the initial creation entry
  to: AssetStatus;
  // Why this transition happened, when the writer is a BACKGROUND settle rather
  // than a user action (issue #1085). Two different failures both land an asset
  // on `uploading -> failed` — a client upload abandoned past the 24h threshold
  // (abandoned-upload-sweep.ts) and a URL pull whose worker process died
  // (interrupted-ingest-reconciler.ts) — and the from/to pair alone cannot tell
  // them apart, so an operator reading the history cannot tell whether to chase
  // the client or the server. Optional and additive: user-driven transitions and
  // every entry written before #1085 simply omit it.
  reason?: string;
};

// ---------------------------------------------------------------------------
// Storage tier (ADR-019, issue #556)
// ---------------------------------------------------------------------------

// The physical byte-location axis of an asset's stored bytes, ORTHOGONAL to the
// lifecycle `status` above and to `reviewState`. Where `status` tracks the
// ingest lifecycle and `reviewState` a human approval workflow, `storageTier`
// tracks WHERE the bytes physically live — not what the asset is. The two are
// INDEPENDENT: a `ready` (or any) asset may have its bytes on either tier, and
// moving one axis never moves another (ADR-019 D1, mirroring the
// `reviewState`-beside-`status` house pattern at src/data/asset-repo.ts:53-57).
//
// Vocabulary is deliberately small (ADR-019 D1):
//   - `hot`     — bytes on a low-latency backend, immediately readable by
//                 delivery and processing jobs. The default and only tier a
//                 fresh asset has.
//   - `archive` — bytes moved to a cheaper, higher-latency archive-class
//                 backend; not directly readable at playback latency until
//                 rehydrated (see rehydrate state below).
//
// NAMING RULE (normative, ADR-019 D1/D6): the value is `archive`, NEVER
// `archived`. The `-d` form is the terminal lifecycle `status` (V1) that drives
// the destructive retention purge; using it here would reintroduce the exact
// collision the tier/status firewall (ADR-019 D6) exists to prevent. This axis
// is NEVER written to `status` and never reuses the `-> archived`
// statusHistory transition (the purge clock).
export const STORAGE_TIERS = ['hot', 'archive'] as const;
export type StorageTier = (typeof STORAGE_TIERS)[number];

// The byte classes an asset references, each tracked with its own tier
// (ADR-019 D3 — tiering is PER BYTE CLASS, not one asset-wide flag, because the
// classes have different delivery obligations). The names mirror the asset's
// existing byte-class fields:
//   - source      — the mezzanine/original (`objectKey`); primary archive
//                   candidate (not on the playback path).
//   - renditions  — ABR variants (`renditions[].objectKey`); may be archived
//                   alongside source once packaged output exists.
//   - packaged    — CMAF HLS/DASH manifests + segments (`packagedOutput`); on
//                   the live `/stream/*` playback read path, so it MUST stay
//                   `hot` for a deliverable asset (ADR-019 D3). Modelled here so
//                   the record can HONESTLY express "source archived, packaged
//                   hot"; this slice is representation-only and does NOT enforce
//                   the pin.
//   - subtitles   — subtitle track objects (`subtitleTracks[].objectKey`);
//                   default `hot` (D3).
//   - thumbnails  — thumbnail object keys (`thumbnails[]`); default `hot` (D3).
export const STORAGE_BYTE_CLASSES = [
  'source',
  'renditions',
  'packaged',
  'subtitles',
  'thumbnails'
] as const;
export type StorageByteClass = (typeof STORAGE_BYTE_CLASSES)[number];

// In-flight rehydrate indicator (ADR-019 D4). Rehydrate is the explicit-restore
// concept that moves a byte class `archive -> hot`; this type models ONLY its
// in-flight REPRESENTATION so callers can reason about current availability. It
// carries the byte class being restored and when the restore started. This
// slice adds NO rehydrate execution, trigger, or relocation — it is a state
// field the (future, out-of-scope) restore operation would set and clear.
export type RehydrateState = {
  // The byte class currently being restored from `archive` back to `hot`.
  byteClass: StorageByteClass;
  // ISO timestamp the restore was requested/started (mirrors the asset's
  // existing ISO timestamp conventions, e.g. `createdAt`/`updatedAt`).
  startedAt: string;
};

// The two observable steps of a restore on the tier axis (ADR-019 D4, issue
// #558). `begin` marks a class in-flight (bytes still `archive`); `complete`
// flips it to `hot` and clears the in-flight marker. Modelled as a dedicated
// enum (not a free string) so the single repo write path is type-checked.
export const REHYDRATE_PHASES = ['begin', 'complete'] as const;
export type RehydratePhase = (typeof REHYDRATE_PHASES)[number];

// The per-asset storage-tiering state (ADR-019 D1/D3/D4). Holds the tier of
// each byte class plus any in-flight rehydrates. A fresh/existing asset defaults
// to every class `hot` with no rehydrate in flight (see `defaultStorageTiering`);
// the field is optional on the flat `Asset` so pre-existing assets/documents
// without it remain valid and are treated as the all-`hot` default throughout
// (get/list/document round-trip), exactly like `reviewState` -> `draft`.
export type StorageTiering = {
  // Tier per byte class. Absent classes default to `hot`.
  tiers: Partial<Record<StorageByteClass, StorageTier>>;
  // Byte classes with a restore currently in flight (ADR-019 D4). Always an
  // array; empty means no rehydrate is in progress.
  rehydrating: RehydrateState[];
};

// Apply a storage-tier write (ADR-019 D1/D3, issue #557): merge the given
// per-byte-class tier overrides onto the asset's existing tiering, preserving any
// in-flight rehydrate state. PURE (no side effects) so both repos reuse it and
// the couch repo can safely re-run it inside updateWithRetry. This is the
// relocation engine's ONLY mutation of the asset — it writes the byte-location
// axis and NOTHING else (never `status`/`statusHistory` — the ADR-019 D6
// tier/status firewall). Absent classes in `overrides` keep their prior tier.
export function applyStorageTier(
  existing: StorageTiering | undefined,
  overrides: Partial<Record<StorageByteClass, StorageTier>>
): StorageTiering {
  const base = existing ?? defaultStorageTiering();
  return {
    tiers: { ...base.tiers, ...overrides },
    rehydrating: base.rehydrating ?? []
  };
}

// Mark a byte class as having a restore IN FLIGHT (ADR-019 D4, issue #558):
// record it in the `rehydrating[]` list WITHOUT touching the `tiers` axis. The
// byte class stays on `archive` (its bytes are still cold) while the restore
// runs; only when the copy completes does the tier flip to `hot` (see
// `completeRehydrate`). PURE so both repos reuse it and the couch repo can
// re-run it inside updateWithRetry. Idempotent: re-marking a class already in
// flight refreshes nothing (keeps the original `startedAt`) so a retried
// request does not reset the operator-facing latency clock. Never touches
// `status`/`statusHistory` (the ADR-019 D6 tier/status firewall).
export function beginRehydrate(
  existing: StorageTiering | undefined,
  byteClass: StorageByteClass,
  startedAt: string
): StorageTiering {
  const base = existing ?? defaultStorageTiering();
  const already = (base.rehydrating ?? []).some((r) => r.byteClass === byteClass);
  return {
    tiers: { ...base.tiers },
    rehydrating: already
      ? [...base.rehydrating]
      : [...(base.rehydrating ?? []), { byteClass, startedAt }]
  };
}

// Complete a restore for a byte class (ADR-019 D4, issue #558): flip its tier
// `archive -> hot` AND drop it from `rehydrating[]`, atomically, so the asset is
// never observed as both `hot` and still-rehydrating. PURE and idempotent: a
// class not currently rehydrating (already hot, or never started) is simply set
// `hot` and the list is left consistent. Never touches `status`/`statusHistory`
// (the ADR-019 D6 tier/status firewall) — a rehydrate flips ONLY the byte tier
// and can never move an asset out of the `archived` lifecycle status.
export function completeRehydrate(
  existing: StorageTiering | undefined,
  byteClass: StorageByteClass
): StorageTiering {
  const base = existing ?? defaultStorageTiering();
  return {
    tiers: { ...base.tiers, [byteClass]: 'hot' },
    rehydrating: (base.rehydrating ?? []).filter((r) => r.byteClass !== byteClass)
  };
}

// The canonical "nothing tiered, nothing rehydrating" default: every byte class
// `hot`, no rehydrate in flight (ADR-019 — new/existing assets default to `hot`).
// Returned wherever an asset carries no explicit tiering state so the axis is
// always concretely present on the API without back-filling persistence.
export function defaultStorageTiering(): StorageTiering {
  return {
    tiers: {
      source: 'hot',
      renditions: 'hot',
      packaged: 'hot',
      subtitles: 'hot',
      thumbnails: 'hot'
    },
    rehydrating: []
  };
}

// Provenance log entry (ADR-005, issue #53). Append-only audit of who/what
// mutated which namespace.
export const PROVENANCE_ACTORS = ['user', 'system', 'ai'] as const;
export type ProvenanceActor = (typeof PROVENANCE_ACTORS)[number];

export type ProvenanceEntry = {
  at: string;
  by: ProvenanceActor;
  op: string;
  detail?: string;
};

// A namespaced correlation to an upstream system of record (issue #575,
// ADR-019). `{ namespace, id }` foreign key. Modelled as a SET on the asset
// (array), not a scalar, so an asset can be correlated with more than one
// system at once. System-owned mapping data (ADR-005 administrative namespace).
// The runtime Zod validation lives in asset-document.ts (ExternalIdentifierSchema).
export type ExternalIdentifier = {
  // Upstream system label, e.g. `ingest-mam` or `rights-registry`.
  namespace: string;
  // Foreign key value in that system (opaque string).
  id: string;
};

// How an asset entered the system (ADR-005 administrative.source.method).
export const ASSET_SOURCE_METHODS = ['upload', 'url-pull', 'watch-folder'] as const;
export type AssetSourceMethod = (typeof ASSET_SOURCE_METHODS)[number];

// One audio track within a container, as reported by ffprobe (issue #6). A
// container can carry multiple audio tracks (e.g. multi-language), so this is
// surfaced as an array on TechnicalMetadata.
export type AudioTrack = {
  index: number;
  codec: string;
  channels: number;
  sampleRateHz: number;
};

// One video track within a container, as reported by ffprobe. The flat mirror
// of the persisted `technical.video[]` entries (VideoTrackSchema,
// asset-document.ts) — field names and optionality match that schema exactly:
// `index`, `bitrateBps` and `frameRate` are optional because a probe may not
// report them. Distinct from `TechnicalMetadata` below, which flattens only the
// FIRST video track's four always-probed attributes alongside container-level
// data; this array is the per-track view (issue #978).
export type VideoTrack = {
  index?: number;
  codec: string;
  width: number;
  height: number;
  bitrateBps?: number;
  frameRate?: number;
};

// Technical metadata extracted from the stored object by an ephemeral ffprobe
// job (issue #6). Populated asynchronously after ingest; null until the first
// successful extraction (or after a failed extraction — see
// `technicalMetadataError`).
export type TechnicalMetadata = {
  codec: string;
  width: number;
  height: number;
  durationSeconds: number;
  bitrateBps: number;
  containerFormat: string;
  audioTracks: AudioTrack[];
  extractedAt: string; // ISO timestamp of when extraction completed
  // Frames per second of the primary video stream (issue #1066), needed by
  // frame-by-frame stepping. OPTIONAL: absent for a source with no video stream
  // and for documents written before the probe reported it, so a legacy document
  // still reads back.
  frameRate?: number;
  // The source's start timecode as reported by the probe, e.g. "01:00:00:00"
  // (issue #1066). OPTIONAL: most sources carry none.
  startTimecode?: string;
};

// One scene/shot boundary produced by the scene-detection pipeline (issue #115,
// eyevinn-function-scenes). A scene-detection tool reports the natural cut points
// of a video; each boundary describes one detected shot for use in the clip/trim
// workflows. Fields are ALL optional/permissive because the runtime wire shape of
// eyevinn-function-scenes is NOT contract-verified (see pipeline/scene-detector.ts):
//   - startSeconds / endSeconds: the [start, end) window of the shot in seconds.
//     `endSeconds` may be absent for the final shot (no following cut).
//   - keyframeSeconds: a representative keyframe timecode for the shot, typically
//     the cut point at the shot's start.
export type SceneBoundary = {
  startSeconds?: number;
  endSeconds?: number;
  keyframeSeconds?: number;
};

// Scene/shot-detection metadata extracted from the stored object by the OSC
// eyevinn-function-scenes media function (issue #115). Populated asynchronously
// after ingest by the OPTIONAL, fire-and-forget scene-detect step; null until the
// first successful detection (or after a failed one — see `sceneDetectionError`).
// It is METADATA (mirrors TechnicalMetadata), not an asset-producing output, and
// surfaces on the asset for clip/trim workflows to consume the cut points.
export type SceneMetadata = {
  // Detected scene/shot boundaries, in ascending time order.
  boundaries: SceneBoundary[];
  // Number of detected boundaries (convenience mirror of boundaries.length).
  sceneCount: number;
  detectedAt: string; // ISO timestamp of when detection completed
};

// Streaming manifest URLs produced by the HLS/DASH packaging pipeline (issue
// #9). Populated asynchronously after transcoding completes and the
// eyevinn-encore-packager finishes packaging. Both are MinIO-hosted manifest
// URLs (CMAF: HLS and DASH share the same underlying media segments). Either
// field may be absent if only one format was produced; `packagingError`
// carries the reason when the last packaging attempt failed.
export type ManifestUrls = {
  hls?: string;
  dash?: string;
};

// The durable packaged-output location on the packaged object store (issue
// #502). The packager writes each package under a job-specific prefix
// (`<assetId>/<packagerJobId>/`, per the packager's instance `OutputFolder` +
// `OutputSubfolderTemplate` default `$INPUTNAME$/$JOBID$` — verified in ADR-011
// and docs/osc-feedback/incoming-per-job-packager-output.md). Delivery/stream
// previously assumed a FLAT per-asset prefix (`packaged/<assetId>/index.m3u8`)
// and 404ed against the real, job-nested objects. This block persists the exact
// location so stream/delivery can resolve the real manifest objects without
// re-deriving a (wrong) flat path:
//   - bucket:        the packaged bucket name the objects live in.
//   - prefix:        the full packaged prefix the packager wrote under
//                    (`<assetId>/<packagerJobId>/`), captured from the callback's
//                    `outputPath`. Includes a trailing slash.
//   - masterHlsKey:  object key of the master HLS manifest (prefix + filename),
//                    e.g. `<assetId>/<packagerJobId>/index.m3u8`.
//   - masterDashKey: object key of the master DASH manifest (prefix + filename),
//                    e.g. `<assetId>/<packagerJobId>/manifest.mpd`.
// Every field is optional/additive so assets packaged before #502 (block absent)
// round-trip unchanged; the delivery layer lazily resolves the prefix for those
// by listing the packaged bucket under `<assetId>/` (see packaging.ts).
export type PackagedOutput = {
  bucket?: string;
  prefix?: string;
  masterHlsKey?: string;
  masterDashKey?: string;
};

// DRM protection state of the asset's packaged output (ADR-008 §8, issue
// #1259). Pipeline-derived like `packagedOutput` / `packagingError`, so it is
// persisted under the ADR-005 `structural` namespace (`structural.drm`, see
// asset-document.ts) and surfaced FLAT here — the packagedOutput precedent,
// stated as ADR-008 decision D7.
//
// Field-for-field the ADR-008 §8 shape:
//   - status:         protection lifecycle (`pending` while keys/packaging are
//                     in flight, `protected` once the encrypted package landed,
//                     `failed` on a recoverable failure, `unsupported` when the
//                     packaging runner cannot encrypt at all — D8).
//   - providerId:     the operator-chosen key-provider config id (e.g.
//                     `primary`). v1 allows ONE provider per stack; the field
//                     exists so per-asset provider selection stays additive
//                     (ADR-008 §5.2).
//   - scheme:         the common-encryption scheme the package was built with.
//   - systems:        the DRM systems the package is signalled for, each given
//                     as its registered common-encryption system id (the CPIX
//                     `DRMSystem@systemId` UUID — see `DrmSystemId`,
//                     src/types/drm.ts). Never a product name (rule 1/§5.3).
//   - keyIds:         IDENTIFIERS ONLY, one entry per track type group. ADR-008
//                     D4: content keys are never persisted, never logged and
//                     never returned by any API, so this type carries no `key`
//                     member and no raw bytes anywhere.
//   - licenceUrls:    licence service URL per system id, when the provider
//                     supplied one. Licence requests never pass through this
//                     API — the player talks to the provider directly (§9 N4).
//   - certificateUrl: application certificate URL, where the system needs one.
//   - requestedAt:    when protection was first requested for this asset.
//   - protectedAt:    when the encrypted package landed; absent until then.
//   - error:          human-readable, already redacted/truncated — provider
//                     error bodies are never echoed verbatim (§10).
//   - errorCode:      machine-readable companion to `error`, absent for a
//                     failure we cannot classify (the `StepExecution.errorDetail`
//                     convention, pipeline-repo.ts).
//
// DRM never changes `Asset.status` (ADR-008 §8): an asset whose DRM step failed
// is still `ready` with `drm.status = 'failed'`, exactly as for `packagingError`.
export type AssetDrm = {
  status: DrmStatus;
  providerId: string;
  scheme: ProtectionScheme;
  systems: DrmSystemId[];
  // Key identifiers per track type group — no key material (ADR-008 D4).
  keyIds: { trackGroup: TrackTypeGroup; keyId: string }[];
  // Keyed by system id. A PARTIAL set by nature: a provider may return a
  // licence URL for only some of the requested systems, and the key space is
  // the open registry of system ids rather than a closed enum, so absence of a
  // key is simply "none supplied for that system".
  licenceUrls?: Record<DrmSystemId, string>;
  certificateUrl?: string;
  requestedAt: string;
  protectedAt?: string;
  error?: string;
  errorCode?: DrmErrorCode;
  // The `package` Job id (issue #976) this protection run was ENQUEUED under —
  // the run that carried `EncryptionParams` to the packager. Written at
  // `enqueuePackagingStep` STEP 4 (src/pipeline/packaging.ts) and read by the
  // callback settlement to prove the completing package run is the ENCRYPTED
  // one: without it, a clear re-package of an asset left `pending` by an
  // earlier protected run would settle `status: 'protected'` for unencrypted
  // output (issue #1265 review). NOT a new correlation id (ADR-008 §12 closing
  // note): it is the existing package Job id, recorded here so the two ends of
  // one run can be matched. Absent on a deployment with no job repository
  // wired, where no run identity exists on either end.
  packageJobId?: string;
};

// One ABR rendition produced by a transcode job (issue #8, redesigned #79).
// Renditions are EMBEDDED variants of a single asset, not separate child
// assets. An asset represents a piece of content; all of its transcoded
// variants live on the one asset record so a client discovers them in a single
// read. Each entry is self-contained (no child asset id).
// A scaled variant of one of the asset's thumbnails (issue #1303). Produced
// only when the extraction pipeline runs with `THUMBNAIL_MULTI_SIZE=true`;
// absent on every asset extracted before that flag existed or with it off.
// `fullObjectKey` is the `thumbnails[]` entry this variant was derived from, so
// the meaning of a thumbnail INDEX is unchanged — the sizes hang off the
// full-size key rather than renumbering anything. Only variants whose object was
// confirmed in storage are ever recorded (see src/pipeline/thumbnail.ts).
export type ThumbnailSize = {
  fullObjectKey: string;
  variant: 'small' | 'medium';
  // Target width in pixels (the height follows the source aspect ratio).
  width: number;
  // MinIO object key (workspace-local) of the scaled JPEG.
  objectKey: string;
};

export type Rendition = {
  // ULID — stable identifier for this variant.
  id: string;
  // Rung label from the encode profile (e.g. "1080p", "720p").
  label: string;
  width: number;
  height: number;
  // MinIO object key (workspace-local) of the produced file.
  objectKey: string;
  codec?: string;
  bitrateBps?: number;
};

// Multi-language audio and subtitle tracks (issue #18). These are EDITORIAL /
// metadata-level track descriptors managed directly via the API — distinct from
// the machine-extracted `TechnicalMetadata.audioTracks` (ffprobe-derived stream
// info on the container). An asset carries zero or more of each as structured
// arrays; track ids are generated server-side and used to address single tracks
// for removal. `language` is a free-form BCP-47 string (e.g. "en", "sv",
// "pt-BR"); no strict enum is enforced.
//
// NOTE on naming: the ffprobe stream type above is also called `AudioTrack`, so
// the editorial descriptor is named `AssetAudioTrack` to avoid a clash while the
// asset field is `audioTracks` per the issue spec.
export type AssetAudioTrack = {
  id: string;
  language: string;
  codec?: string;
  channels?: number;
  label?: string;
  default?: boolean;
};

export const SUBTITLE_FORMATS = ['vtt', 'srt', 'ttml'] as const;
export type SubtitleFormat = (typeof SUBTITLE_FORMATS)[number];

export type SubtitleTrack = {
  id: string;
  language: string;
  format: SubtitleFormat;
  // Workspace-local MinIO object key of the subtitle file. Undefined until the
  // file is uploaded (the add route mints a presigned PUT URL the client uses).
  objectKey?: string;
  label?: string;
  default?: boolean;
};

// Explicit delete-lock (ADR-020 decision 3, issue #568). Persisted in the
// system-owned `administrative` namespace (asset-document.ts). Absent on the
// flat Asset means unlocked. Field names/types match ADR-020 decision 3 exactly:
//   locked, reason?, lockedAt, lockedBy?.
export type DeleteLock = {
  locked: boolean;
  reason?: string;
  lockedAt: string;
  lockedBy?: string;
};

export type Asset = {
  id: string;
  name: string;
  // URL-safe, human-readable handle (issue #131). Generated at create time,
  // lowercase words joined by hyphens plus a numeric suffix (e.g.
  // `brave-river-042`), unique within the (structurally isolated) workspace.
  // The ULID `id` remains the internal primary key; `slug` is a friendly alias.
  // Optional so pre-existing slug-less assets remain valid on read/validation.
  slug?: string;
  description?: string;
  status: AssetStatus;
  // Editorial review state (issue #134), INDEPENDENT of `status`. Optional so
  // pre-existing assets/documents without it remain valid; absent is treated as
  // the initial state `draft` throughout (get/list/document round-trip).
  reviewState?: AssetReviewState;
  // Explicit delete-lock (ADR-020 decision 3, issue #568). When present and
  // `locked === true` the asset is delete-protected: DELETE /:id (archive) is
  // hard-blocked with 409 `delete_protected` until the lock is cleared, and
  // `?force=true` does NOT override it. Set/cleared ONLY via the dedicated
  // system path (PUT/DELETE /:id/lock) — never the editorial update path —
  // because it lives in the system-owned `administrative` namespace. Optional:
  // absent = unlocked, so pre-#568 assets remain valid on read/round-trip.
  deleteLock?: DeleteLock;
  // Storage-tier state (ADR-019, issue #556): the physical byte-location axis
  // (`hot` | `archive`) per byte class, plus any in-flight rehydrate. INDEPENDENT
  // of `status` and `reviewState` (mirrors the `reviewState`-beside-`status`
  // pattern above). Optional so pre-existing assets/documents without it remain
  // valid; absent is treated as the all-`hot`, nothing-rehydrating default
  // (`defaultStorageTiering`) throughout (get/list/document round-trip). This is
  // REPRESENTATION ONLY — no relocation, rehydrate execution, tiering trigger, or
  // enforcement lives here (ADR-019 D1/D3/D4/D6).
  storageTiering?: StorageTiering;
  // Source asset id for renditions/children; undefined for top-level sources.
  parentId?: string;
  // Version-chain linkage (issue #118), DISTINCT from `parentId`. Where
  // `parentId` models the rendition/child HIERARCHY (drives countChildren /
  // HasChildrenError / ?parentId= listing), the version chain records that this
  // asset is an EDIT VERSION of another asset produced by a clip/export/rewrap
  // operation run with `asVersion`. The two are independent: a version output is
  // NOT a parentId child, so it never blocks the source's deletion and does not
  // appear under ?parentId=<source>.
  //   - versionOfAssetId: the immediate source asset this output is a version
  //     of. Undefined for originals (assets that are not a version of anything).
  //   - versionGroupId: stable id shared by every asset in one lineage so
  //     "show all versions of this asset" is a single indexed lookup. An
  //     original that has never been versioned has no group; the first version
  //     operation seeds the group to the source's own id (see the clip/export/
  //     rewrap handlers). Both fields are optional so pre-existing assets and
  //     documents without them remain valid (backward compatible).
  versionOfAssetId?: string;
  versionGroupId?: string;
  // Object key (workspace-local) for the asset payload, if any.
  objectKey?: string;
  // Byte length of the object at `objectKey` AS RECORDED WHEN INGEST COMPLETED
  // (issue #1059) — the pull worker's `bytesTransferred` on a URL pull, the
  // upload route's `bytesTransferred` on a direct upload. Persisted in the
  // document's existing `administrative.storage.sizeBytes` slot
  // (asset-document.ts), which until now was always written as 0 and never read
  // back.
  //
  // It exists so the pre-dispatch source readiness check can compare the size
  // the object store reports NOW against the size we know we stored, and refuse
  // a transcode whose source has been truncated or replaced — not just one whose
  // source is missing (checkTranscodeSourceReadable, pipeline/source-readiness.ts).
  //
  // INVARIANT: the recorded size belongs to the recorded key. Any patch that
  // changes `objectKey` without supplying a new size CLEARS this field (see
  // update()/applyPatch()), so a relocated or replaced object can never be
  // compared against a stale length. Optional: absent on assets ingested before
  // #1059 and on paths that do not learn the size (e.g. a presigned-PUT
  // completion), where the size comparison is simply skipped.
  sourceSizeBytes?: number;
  // Append-only audit trail of every status change (issue #3 deliverable 5).
  statusHistory: StatusTransition[];
  // Technical metadata from the ffprobe extraction pipeline (issue #6).
  // `null` means extraction has not yet succeeded; an accompanying
  // `technicalMetadataError` carries the reason when the last attempt failed.
  // Extraction never blocks the asset record, so both fields are optional.
  technicalMetadata?: TechnicalMetadata | null;
  technicalMetadataError?: string;
  // Per-track video streams as probed, mirroring the persisted
  // `technical.video[]` array (issue #978). Where `technicalMetadata` flattens
  // the FIRST video track's four always-probed attributes, this carries every
  // track with the optional `index` / `frameRate` the stored schema allows.
  // Undefined until the first successful extraction; populated on read from the
  // document (asset-document.ts `fromAssetDocument`), so it is a projection of
  // persisted state rather than an independently writable field.
  videoTracks?: VideoTrack[];
  // Streaming manifest URLs from the packaging pipeline (issue #9). Undefined
  // until packaging completes successfully; `packagingError` is set instead
  // when the last packaging attempt failed. Packaging never changes the
  // asset's lifecycle status — it only annotates the record.
  manifestUrls?: ManifestUrls;
  packagingError?: string;
  // Durable packaged-output location (issue #502). Set from the packager success
  // callback's `outputPath` alongside `manifestUrls`, so stream/delivery can
  // resolve the REAL, job-nested manifest objects instead of a derived flat path.
  // Optional/additive: absent on assets packaged before #502 (lazy-resolved).
  packagedOutput?: PackagedOutput;
  // The asset's packaged output no longer describes its current renditions
  // (issue #1290). Set by the transcode completion handler when an encode
  // succeeds on an asset that ALREADY carries `manifestUrls`: the new output
  // lands under `transcode/<assetId>/<jobId>` and only `renditions` is
  // rewritten, so the packaged manifests keep pointing at the PREVIOUS encode.
  // Nothing in the record used to say the two disagreed.
  //
  // Deliberately a MARKER, not a clear (issue #1290 decision): `manifestUrls`
  // stays put so playback keeps working over the previous package, and
  // GET /:id/delivery resolution is unchanged. A caller that needs the two to
  // agree reads this flag and re-packages.
  //
  // Cleared the moment a package completes and repoints `manifestUrls` (see
  // `UpdateAssetInput.manifestUrls` below and applyPatch in both repositories),
  // so "stale" can never outlive the package that resolved it.
  //
  // Optional/additive, and absent means NOT stale: documents written before
  // #1290 lack it and stay valid v1 documents (the reviewState / packagedOutput
  // precedent), so no schemaVersion bump is required. Only ever `true` — the
  // not-stale state is the field's absence, matching how `deleteLock` records
  // "unlocked" by removing itself (applyDeleteLock).
  //
  // #1244 (superseded-output deletion) only deletes the previous packaged
  // prefix AFTER a new package has confirmed `packagedOutput.prefix` +
  // `manifestUrls.hls` point at the new generation — which is exactly when this
  // marker clears. So the two agree: while the marker is set the old package is
  // still there and still playable; when the old package is gone the marker is
  // already cleared.
  packagedOutputStale?: boolean;
  // DRM protection state of the packaged output (ADR-008 §8/D7, issue #1259).
  // Persisted at `structural.drm` and read back by `fromAssetDocument`, right
  // beside `packagedOutput` — the same pipeline-derived treatment, so it is
  // surfaced flat here rather than under a second lifecycle field.
  //
  // Optional and additive in exactly the way `packagedOutput` is: absent on
  // every asset written before #1259, and absent on EVERY asset while
  // `DRM_ENABLED` is off (ADR-008 D9) — the mappers refuse to write or read the
  // slot with the flag off, so no schemaVersion bump is required and the clear
  // path is unchanged. Never carries key material (D4).
  drm?: AssetDrm;
  // Flag-off preservation carrier (ADR-008 D9). Populated by
  // `fromAssetDocument` ONLY when `DRM_ENABLED` is off and the document already
  // holds a `structural.drm` block, and read ONLY by `toAssetDocument`, which
  // writes it straight back — so an unrelated write with the flag off cannot
  // delete protection state that an earlier flag-on run persisted. Symbol-keyed
  // on purpose: invisible to `JSON.stringify` (so it can never reach a response
  // or a log), copied by object spread (so it survives every patch helper). See
  // the `PRESERVED_DRM` comment in src/types/drm.ts. Not domain state — no
  // route, service or projection reads it.
  [PRESERVED_DRM]?: AssetDrm;
  // ABR renditions produced by transcoding (issue #8). Populated on the SOURCE
  // asset when a transcode job completes; undefined until then.
  renditions?: Rendition[];
  // Thumbnail / poster-frame object keys produced by the extraction pipeline
  // (issue #7). Workspace-local MinIO keys; undefined until the first
  // successful extraction. A later extraction replaces the list wholesale.
  thumbnails?: string[];
  // Scaled variants of the above, when the extraction ran with
  // `THUMBNAIL_MULTI_SIZE=true` (issue #1303). Undefined when the flag was off
  // (the default) or when no scaled object landed; `thumbnails` and its index
  // meaning are unaffected either way. Replaced wholesale by a later
  // extraction, INCLUDING a flag-off one, which clears it — so every
  // `fullObjectKey` here always names a key in the current `thumbnails`.
  thumbnailSizes?: ThumbnailSize[];
  // Free-form, operator-defined key-value metadata (issue #12). A JSON object
  // stored alongside the fixed schema fields; values must be JSON-serializable.
  // Undefined until the operator sets any metadata. Distinct from
  // `technicalMetadata` (machine-extracted) — this is editorial/business data
  // such as genre, rightsHolder, or language.
  metadata?: Record<string, unknown>;
  // First-class, free-form string labels (issue #11). Deduplicated, order
  // preserved. Matched by SearchQuery.tags. Undefined until the first tag is set.
  tags?: string[];
  // Per-tag provenance (issue #1360), keyed by tag value. ANNOTATION ONLY:
  // `tags` above stays the source of truth for membership, and an entry here
  // for a non-member tag is ignored. Undefined on every asset written before
  // #1360 and on any asset whose tags all predate it; a member tag with no
  // entry reads as `{ addedBy: null, addedAt: null }` (tagProvenanceFor()).
  tagProvenance?: Record<string, TagProvenance>;
  // Multi-language audio tracks (issue #18). Editorial descriptors managed via
  // the dedicated /:id/audio-tracks routes. Undefined until the first track is
  // added.
  audioTracks?: AssetAudioTrack[];
  // Multi-language subtitle / caption tracks (issue #18). Managed via the
  // dedicated /:id/subtitle-tracks routes. Undefined until the first track is
  // added. Also the attach target for the auto-subtitles pipeline (issue #114),
  // which appends an auto-generated track.
  subtitleTracks?: SubtitleTrack[];
  // Set by the auto-subtitles pipeline (issue #114) when its last generation
  // attempt failed. Fire-and-forget like `technicalMetadataError`: it never
  // blocks the asset record or changes lifecycle status, so it is optional and
  // cleared (to undefined) on the next successful generation.
  subtitlesError?: string;
  // Scene/shot-detection metadata from the scene-detect pipeline (issue #115).
  // `null` means detection has not yet succeeded; an accompanying
  // `sceneDetectionError` carries the reason when the last attempt failed.
  // Detection never blocks the asset record or changes lifecycle status, so both
  // fields are optional. Surfaced on GET /:id for clip/trim workflows.
  sceneMetadata?: SceneMetadata | null;
  sceneDetectionError?: string;
  // How the asset entered the system (ADR-005 administrative.source.method).
  sourceMethod?: AssetSourceMethod;
  // Origin URI for url-pull / watch-folder ingest.
  originUri?: string;
  // Append-only provenance log (ADR-005 / issue #53).
  provenance?: ProvenanceEntry[];
  // Namespaced external identifiers (issue #575, ADR-019): a SET of
  // { namespace, id } foreign keys correlating this asset with one or more
  // UPSTREAM systems of record. System-owned mapping data, so it maps onto the
  // ADR-005 `administrative` namespace (see asset-document.ts), NOT the
  // editorial `descriptive` one. Optional/additive: absent on assets/documents
  // written before #575. Lookup (#576) and uniqueness (#577) are out of scope.
  externalIdentifiers?: ExternalIdentifier[];
  // Collection memberships projected onto the asset (ADR-005 structural).
  collections?: string[];
  // TAMS time-addressable bridge addressing (issue #165, epic #116). Machine/
  // pipeline-derived addressing of the asset's media into a Time-addressable
  // Media Store, so it maps onto the ADR-005 `structural` namespace (see
  // asset-document.ts), NOT the editorial `descriptive` one. Both optional and
  // additive: absent on assets/documents written before #165.
  //   - tamsFlowIds: TAMS flow UUIDs. A source can carry many flows (ADR-008),
  //     so this is a set (array) of ids, not a single id.
  //   - tamsTimerange: the asset's media timerange in the TAMS TAI grammar
  //     (validated string, e.g. `[0:0_10:0)`), per ADR-008.
  tamsFlowIds?: string[];
  tamsTimerange?: string;
  // The provisioned stack this asset was created against (issue #1097),
  // captured from the ambient request stack context at create time
  // (`currentDocumentStackName()`, src/services/request-stack-context.ts) and
  // persisted in the ADR-005 `administrative` namespace (system-owned
  // provenance, NOT editorial — see asset-document.ts).
  //
  // It matters most for an asset created OUTSIDE a job (direct upload,
  // watch-folder): there is no Job record to carry the identity, so without
  // this the fire-and-forget work that follows the upload (metadata
  // extraction, thumbnails) has nothing durable to re-enter when the ambient
  // context is gone — e.g. after a process restart.
  //
  // Optional and immutable: absent on every asset created before #1097 and on
  // assets created outside a request, where an absent value keeps TODAY's
  // behaviour (the first-listed stack). Not exposed on UpdateAssetInput — an
  // asset's stack never changes.
  stackName?: string;
  // Media ID (ADR-028, issue #1366): the short, human-quotable permanent
  // identifier `<CODE>-<NUMBER>` (e.g. `A7KD-000001`), where the code is
  // assigned once per workspace and the number comes from a monotonic
  // per-workspace counter. Minted by the repository on create and never
  // reissued — not after archive, not after purge.
  //
  // READ-ONLY on the API: it is deliberately absent from both CreateAssetInput
  // and UpdateAssetInput below, so a client-supplied value has nowhere to land
  // (the route body schemas strip unknown keys, and the published create body
  // is additionalProperties: false). Optional on the type because assets created
  // before #1366 carry none until the backfill runs.
  mediaId?: string;
  // Who created the asset (issue #1369), captured ONCE at creation time and
  // IMMUTABLE thereafter. Persisted in the ADR-005 `administrative` namespace
  // beside `createdAt` (system-owned provenance of WHO, next to WHEN), never
  // under editorial `descriptive`.
  //
  // Three-state on purpose, and `null` is a first-class value:
  //   - a `CreatedBy` — the acting principal resolved at create time.
  //   - `null`        — no creator was recorded: either the asset predates this
  //                     field (every asset written before #1369) or it was
  //                     created on a path with no resolvable principal. Reads
  //                     MUST surface this as `null`, never fail — the whole
  //                     point of the field being additive with no migration.
  //   - `undefined`   — in-memory "not loaded/not set"; `createdByFor()` folds
  //                     it onto the same `null` the read contract publishes, so
  //                     callers never have to tell the two apart.
  //
  // Absent from `UpdateAssetInput` so no patch path has anywhere to write it,
  // and re-asserted from the existing asset by both repository tiers' patch
  // application — immutability is enforced at the repository, not only by the
  // route body schema.
  createdBy?: CreatedBy | null;
  createdAt: string;
  updatedAt: string;
};

export type CreateAssetInput = {
  name: string;
  // Optional caller-supplied slug (issue #131). When omitted the repository
  // generates a unique, human-readable slug per workspace. When supplied it is
  // normalized and, on collision within the workspace, a numeric suffix is
  // appended to make it unique.
  slug?: string;
  description?: string;
  parentId?: string;
  // Version-chain linkage (issue #118). Supplied by the clip/export/rewrap
  // handlers when the caller opts in with `asVersion`; omitted otherwise so the
  // default (disconnected sibling) behavior is preserved. See the Asset type for
  // the distinction from `parentId`.
  versionOfAssetId?: string;
  versionGroupId?: string;
  objectKey?: string;
  // Optional free-form metadata supplied at creation time (issue #12).
  metadata?: Record<string, unknown>;
  // Optional first-class tags supplied at creation time (issue #11).
  tags?: string[];
  // Actor to record as `addedBy` for the tags supplied above (issue #1360).
  // Omitted (or null) by every system/internal caller that has no resolvable
  // principal, in which case the created tags carry `addedBy: null`.
  tagsAddedBy?: string | null;
  // How the asset is entering the system (ADR-005). Defaults to 'upload'.
  sourceMethod?: AssetSourceMethod;
  originUri?: string;
  // Explicit stack identity override (issue #1097). Normally omitted — the
  // repository stamps `currentDocumentStackName()` — and supplied only by a
  // caller that knows the stack while not running inside its context (tests).
  stackName?: string;
  // Who is creating the asset (issue #1369). Supplied by the request-bound
  // create paths from the acting principal (`getActingPrincipal`,
  // src/auth/principal.ts); omitted (or null) by every system/internal caller
  // with no resolvable principal, which stores NOTHING and therefore reads back
  // as `createdBy: null` — the same value a pre-#1369 asset reads as. Recorded
  // VERBATIM as given at creation time: the stored label is a snapshot, not a
  // live lookup, so a later rename upstream does not rewrite history.
  createdBy?: CreatedBy | null;
};

// Mutable fields accepted by PATCH. `status` is validated against the state
// machine; `parentId`/`id`/`workspaceId`/timestamps are immutable.
export type UpdateAssetInput = {
  name?: string;
  description?: string;
  objectKey?: string;
  // Byte length recorded at ingest completion (issue #1059). Written by the
  // ingest paths that actually know the transferred length — the URL-pull worker
  // and the streaming upload route — normally in the SAME patch that sets
  // `objectKey`. Patching `objectKey` without it clears any previously recorded
  // size, so the stored length always describes the stored key.
  sourceSizeBytes?: number;
  status?: AssetStatus;
  // Why this status change happened (issue #1085), recorded on the appended
  // `statusHistory` entry. Written by BACKGROUND settles that need to be told
  // apart in the history — the abandoned-upload sweep vs the interrupted-pull
  // reconciler, which both write `uploading -> failed`. Ignored unless `status`
  // is also present (there is no entry to annotate otherwise), and ignored on a
  // same-status no-op move, which appends no entry. NOT exposed on the PATCH
  // route: it names a system settle, not a user action.
  statusReason?: string;
  // Version-chain linkage backfill (issue #118). Set only when a clip/export/
  // rewrap run with `asVersion` seeds a lineage on a source asset that had no
  // group yet, so the source joins its own chain. Not exposed on the PATCH
  // route — the `versionGroupId` mirror is written on the source by the handler,
  // never overwriting an existing group. `versionOfAssetId` is intentionally
  // immutable after create (an asset's provenance parent does not change).
  versionGroupId?: string;
  // Set by the metadata extractor (issue #6). Writing `technicalMetadata` to a
  // value clears any prior error; writing `technicalMetadataError` records a
  // failure and leaves `technicalMetadata` null. `null` is an accepted value
  // for `technicalMetadata` (distinct from "not provided").
  technicalMetadata?: TechnicalMetadata | null;
  technicalMetadataError?: string;
  // Set by the packaging pipeline (issue #9). Writing `manifestUrls` clears any
  // prior `packagingError` — and, since #1290, any prior `packagedOutputStale`
  // marker: the write IS the repoint onto the new package, so the recorded
  // disagreement between manifests and renditions is resolved by definition.
  // Writing `packagingError` records a failure and leaves `manifestUrls`
  // untouched (a failed package leaves a stale marker standing, correctly).
  // Neither field changes `status`.
  manifestUrls?: ManifestUrls;
  packagingError?: string;
  // Set by the packaging pipeline (issue #502) alongside `manifestUrls`: the
  // durable packaged-output location (bucket + job-nested prefix + master
  // manifest keys) captured from the packager callback's `outputPath`. Does not
  // change `status`. Additive — omitted on legacy packaging callbacks.
  packagedOutput?: PackagedOutput;
  // Set by the transcode completion handler (issue #1290) when an encode
  // succeeds on an asset that already has packaged output: `true` records that
  // the packaged manifests describe an OLDER encode than `renditions`. `false`
  // clears the marker (stored as absence, so documents stay clean). Does not
  // change `status` and never touches `manifestUrls` — see the field comment on
  // `Asset.packagedOutputStale`. Writing `manifestUrls` clears it implicitly, so
  // the package-complete path does not have to remember to.
  packagedOutputStale?: boolean;
  // Set by the transcode pipeline (issue #8) on the source asset when a
  // transcode job completes. Does not change `status`.
  renditions?: Rendition[];
  // Set by the thumbnail pipeline (issue #7). Replaces the asset's thumbnail
  // key list wholesale. Does not change `status`.
  thumbnails?: string[];
  // Set by the thumbnail pipeline on EVERY extraction (issue #1303). Replaces
  // the asset's scaled-variant list wholesale; an empty list is stored as
  // absence, so "the flag is on but nothing scaled landed", "ran with the flag
  // off" and "never ran multi-size" are all the same document. The flag-off
  // path sends `[]` rather than omitting the field, so it CLEARS any list left
  // by an earlier flag-on run — `thumbnails` is replaced wholesale by every
  // run, so a size list keyed on `fullObjectKey` can never outlive it.
  thumbnailSizes?: ThumbnailSize[];
  // Free-form operator metadata (issue #12). On PATCH this is SHALLOW-MERGED
  // into any existing metadata: top-level keys present here override existing
  // keys, all other existing keys are preserved. To replace the whole object
  // wholesale use the dedicated PUT /:id/metadata route (see metadata field).
  metadata?: Record<string, unknown>;
  // When true, `metadata` replaces the existing object wholesale instead of
  // being shallow-merged. Used by PUT /:id/metadata; PATCH leaves it false.
  replaceMetadata?: boolean;
  // First-class tags (issue #11). On PATCH this REPLACES the asset's tag list
  // wholesale (deduplicated). Append/remove-one live behind POST/DELETE /:id/tags.
  tags?: string[];
  // Actor to record as `addedBy` for tags this patch introduces (issue #1360).
  // Read ONLY when `tags` is present; tags that survive the replacement keep
  // their existing provenance, and tags that disappear lose theirs. Omitted (or
  // null) on any write path with no resolvable principal, which records
  // `addedBy: null` rather than fabricating an actor.
  tagsAddedBy?: string | null;
  // Multi-language tracks (issue #18). On update these REPLACE the asset's
  // respective track list wholesale; the add/remove-one semantics live behind
  // the dedicated /:id/audio-tracks and /:id/subtitle-tracks routes.
  audioTracks?: AssetAudioTrack[];
  subtitleTracks?: SubtitleTrack[];
  // Set by the auto-subtitles pipeline (issue #114). Writing a string records a
  // failure; writing `null` clears any prior error after a successful attach.
  // Does not change `status`. Mirrors the technicalMetadataError semantics.
  subtitlesError?: string | null;
  // Set by the scene-detect pipeline (issue #115). Writing `sceneMetadata` to a
  // value clears any prior error; writing `sceneDetectionError` records a failure
  // and leaves `sceneMetadata` null. `null` is an accepted value for
  // `sceneMetadata` (distinct from "not provided"). Mirrors the
  // technicalMetadata/technicalMetadataError semantics. Does not change `status`.
  sceneMetadata?: SceneMetadata | null;
  sceneDetectionError?: string;
  // Set by the packaging pipeline's key-acquisition step (issue #1264, ADR-008
  // §6 steps 6/8) and by the packager callbacks that settle protection. Replaces
  // the asset's DRM block wholesale — the step always writes a COMPLETE
  // `AssetDrm` (it holds every field it needs: status, providerId, scheme,
  // systems, keyIds, requestedAt), so there is no partial-merge semantics to get
  // wrong. Does NOT change `status`: an asset whose DRM step failed is still
  // `ready` with `drm.status = 'failed'` (ADR-008 §8), exactly like
  // `packagingError`.
  //
  // NO KEY MATERIAL (ADR-008 D4): `AssetDrm` carries key IDENTIFIERS and has no
  // `key` member, so this write path cannot persist a content key.
  //
  // NOT reachable from `PATCH /api/v1/assets/:id`: that route validates its body
  // with its own Zod schema (src/routes/assets.ts) which has no `drm` member, so
  // protection state stays pipeline-derived and system-written. Persistence is
  // additionally gated by `DRM_ENABLED` at the document mapper
  // (`toAssetDocument`, src/data/asset-document.ts:719), which is what keeps the
  // flag-off deployment byte-for-byte unchanged (D9).
  drm?: AssetDrm;
};

// Input to the dedicated attach-external-id write path (issue #577). The
// `{ namespace, id }` pair is the same foreign key modelled by #575
// (ExternalIdentifierSchema in asset-document.ts). `enforceUniqueness` carries
// the operator-configured toggle (EXTERNAL_ID_UNIQUENESS, resolved at the route
// layer via external-id-uniqueness.ts) down to the repository so the
// canonical-store conflict check is gated by config, not hard-coded: advisory
// (default) allows a duplicate; enforced rejects it with ExternalIdConflictError.
export type AttachExternalIdInput = {
  namespace: string;
  id: string;
  // Whether a duplicate `{ namespace, id }` on a DIFFERENT asset is fatal (409)
  // vs advisory (allowed). Defaults to false (advisory) so omitting it preserves
  // the pre-#577 behaviour.
  enforceUniqueness?: boolean;
};

export type ListOptions = {
  limit?: number;
  offset?: number;
  status?: AssetStatus;
  parentId?: string;
  // Filter to a single version lineage (issue #118). Matches assets whose
  // `versionGroupId` equals this value — used by the versions listing surface to
  // enumerate every version in a chain. Independent of `parentId`.
  versionGroupId?: string;
  // Inclusive created-at range (issue #833), carried already normalised to
  // canonical UTC instants by the route (src/data/created-range.ts). The filter
  // is applied to the WHOLE result set before `limit`/`offset` are taken, so a
  // range narrows every page and `total`, not just the page returned.
  createdFrom?: string;
  createdTo?: string;
};

export type ListResult = {
  items: Asset[];
  limit: number;
  offset: number;
  total: number;
};

// Discriminated read result for a single asset id (issue #326). Where `get()`
// collapses "absent" and "purged tombstone" into a single `undefined`, this
// exposes the distinction so the `GET /:id` route can return 410 Gone for a
// tombstone (a document that WAS an asset and was purged) vs 404 for a genuinely
// unknown id. `getState()` is the read primitive the tombstone read-path
// semantics are built on; `get()` keeps its `Asset | undefined` contract so the
// dozens of other callers (delivery, files, pipeline) are unaffected — a
// tombstone reads as `undefined` (not-found) through `get()`, which is the safe
// default for every non-410 route.
export type AssetReadState =
  | { kind: 'asset'; asset: Asset }
  | { kind: 'tombstone' }
  | { kind: 'not-found' };

// ---------------------------------------------------------------------------
// Domain errors. Routes map these to HTTP status codes.
// ---------------------------------------------------------------------------

// Raised when a status change violates the lifecycle state machine -> 422.
export class InvalidStateTransitionError extends Error {
  readonly statusCode = 422;
  constructor(from: AssetStatus, to: AssetStatus) {
    super(`invalid status transition: ${from} -> ${to}`);
    this.name = 'InvalidStateTransitionError';
  }
}

// Raised when a review-state change violates the review state machine -> 422.
// Mirrors InvalidStateTransitionError so routes map both to the same 422.
export class InvalidReviewTransitionError extends Error {
  readonly statusCode = 422;
  constructor(from: AssetReviewState, to: AssetReviewState) {
    super(`invalid review-state transition: ${from} -> ${to}`);
    this.name = 'InvalidReviewTransitionError';
  }
}

// Raised when a referenced parent asset does not exist in the workspace -> 422.
export class ParentNotFoundError extends Error {
  readonly statusCode = 422;
  constructor(parentId: string) {
    super(`parent asset not found: ${parentId}`);
    this.name = 'ParentNotFoundError';
  }
}

// Raised when deleting a parent that still has children -> 409.
export class HasChildrenError extends Error {
  readonly statusCode = 409;
  constructor(id: string) {
    super(`asset ${id} has child assets and cannot be deleted`);
    this.name = 'HasChildrenError';
  }
}

// Raised when attaching/changing an external identifier would create a duplicate
// `{ namespace, id }` within the workspace while per-namespace uniqueness is
// ENFORCED (issue #577, ADR-019) -> 409. The route maps this to a machine-
// readable envelope with `reason: 'external_id_conflict'`, naming the
// `conflictingAssetId` (the asset that already carries the pair) so the caller
// can resolve the collision. Only raised in `enforced` mode; in the advisory
// default a duplicate is allowed and this is never thrown.
export class ExternalIdConflictError extends Error {
  readonly statusCode = 409;
  readonly namespace: string;
  readonly externalId: string;
  readonly conflictingAssetId: string;
  constructor(namespace: string, externalId: string, conflictingAssetId: string) {
    super(
      `external identifier {namespace: ${namespace}, id: ${externalId}} is ` +
        `already attached to asset ${conflictingAssetId} in this workspace`
    );
    this.name = 'ExternalIdConflictError';
    this.namespace = namespace;
    this.externalId = externalId;
    this.conflictingAssetId = conflictingAssetId;
  }
}

// Raised when a delete is blocked by an explicit delete-lock (ADR-020 issue
// #568) -> 409. The route maps this to the shared `delete_blocked` envelope with
// `reason: 'delete_protected'` and empty `blockedBy` arrays (the block is
// intrinsic to the document, not a foreign reference). `?force=true` does NOT
// override it (ADR-020 decision 2: explicit lock is ALWAYS a hard block).
export class DeleteProtectedError extends Error {
  readonly statusCode = 409;
  constructor(id: string) {
    super(`asset ${id} is protected from deletion by an explicit lock`);
    this.name = 'DeleteProtectedError';
  }
}

// Raised when a delete is blocked because an IN-FLIGHT (running/pending/queued)
// job still references the asset (issue #569, ADR-020 decision 1) -> 409. The
// route maps this to the shared `delete_blocked` envelope with
// `reason: 'referenced_by_job'` and the referencing job ids in
// `blockedBy.jobIds`. An active reference is a HARD block: `?force=true` does
// NOT override it (ADR-020 decision 2 — force is only honoured for settled jobs,
// which are never detected here).
export class ReferencedByJobError extends Error {
  readonly statusCode = 409;
  readonly jobIds: string[];
  constructor(id: string, jobIds: string[]) {
    super(`asset ${id} is referenced by ${jobIds.length} in-flight job(s)`);
    this.name = 'ReferencedByJobError';
    this.jobIds = jobIds;
  }
}

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;

// ---------------------------------------------------------------------------
// Repository interface
// ---------------------------------------------------------------------------

// A ULID is exactly 26 chars of Crockford base32 (issue #131/#132): the digits
// 0-9 and the uppercase letters A-Z excluding I, L, O, and U. Asset ids are
// minted with `ulid()` (uppercase), while slugs are lowercase hyphen-joined
// handles, so the two character sets never overlap — a string matching this
// pattern is treated as an id, anything else as a slug. Used by the `/:id`
// route to decide whether to resolve by id or by slug (no new regex is minted
// elsewhere).
const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export function isUlid(value: string): boolean {
  return ULID_PATTERN.test(value);
}

// Result of `AssetRepository.assignMediaIdIfMissing` (ADR-028, issue #1367).
//
// Three outcomes, deliberately distinct so a backfill run can report what it
// did without re-reading anything:
//   * `assigned`    — this call allocated a number and persisted the Media ID.
//   * `already-set`  — the asset already had one; nothing written, no number
//                      allocated (so the counter did not move).
//   * `not-found`    — unknown id (or a purged tombstone): nothing to assign.
export type MediaIdAssignment =
  | { outcome: 'assigned'; mediaId: string }
  | { outcome: 'already-set'; mediaId: string }
  | { outcome: 'not-found' };

export interface AssetRepository {
  create(input: CreateAssetInput): Promise<Asset>;
  get(id: string): Promise<Asset | undefined>;
  // Read a single id with the tombstone distinction (issue #326). Returns
  // `{ kind: 'asset' }` for a live asset, `{ kind: 'tombstone' }` for a purged
  // asset whose document was replaced by a tombstone, and `{ kind: 'not-found' }`
  // for an unknown id. Used ONLY by `GET /:id` to map a tombstone to 410 Gone.
  getState(id: string): Promise<AssetReadState>;
  // Resolve an asset by its human-readable slug (issue #131/#132), scoped to the
  // repository's (structurally isolated) workspace. Returns undefined when no
  // asset in this workspace carries the slug. Used by the `/:id` route to accept
  // a slug in place of the ULID id.
  getBySlug(slug: string): Promise<Asset | undefined>;
  // Resolve an asset by an upstream external identifier (issue #576, ADR-019),
  // scoped to the repository's (structurally isolated) workspace. Matches the
  // `{ namespace, id }` entry in `administrative.externalIdentifiers` (the set
  // modelled by #575). Returns undefined when no asset in this workspace carries
  // the pair. Used by the `/by-external-id/:namespace/:id` resolver route.
  //
  // Index-backed, NOT a linear scan: the CouchDB implementation pushes the pair
  // down as a Mango `$elemMatch` selector over the persisted array (mirroring the
  // TAMS flow-id push-down in couch-search-repo.ts), so CouchDB filters within
  // the tenant database rather than the caller paging the whole asset set.
  getByExternalId(namespace: string, id: string): Promise<Asset | undefined>;
  // Resolve an asset by its Media ID (ADR-028 §6.6, issue #1368), scoped to the
  // repository's (structurally isolated) workspace — one CouchDB database is one
  // workspace here, so a Media ID minted in another workspace is invisible and
  // reads as undefined (the route maps that to 404, never a cross-workspace
  // leak). Used by the `/by-media-id/:mediaId` resolver route.
  //
  // The argument MUST already be canonical (upper case, single hyphen): the
  // stored value and the top-level `mediaId` mirror are always canonical and the
  // CouchDB push-down is an exact `$eq`, which is case-sensitive. Callers run
  // `normaliseMediaId` (data/media-id.ts) first; both implementations normalise
  // defensively so a direct caller cannot get a false miss.
  //
  // Index-backed, NOT a linear scan: the CouchDB implementation queries the
  // top-level `mediaId` mirror written by `toDoc` (couch-asset-repo.ts),
  // exactly as getBySlug queries the `slug` mirror.
  getByMediaId(mediaId: string): Promise<Asset | undefined>;
  // Mint and persist a Media ID for ONE asset that does not have one yet
  // (ADR-028, issue #1367 — the backfill of assets created before #1366).
  //
  // This is the DEDICATED system write seam for `administrative.mediaId` on an
  // EXISTING asset, mirroring setDeleteLock / setStorageTier / attachExternalId:
  // `mediaId` is read-only on the API and absent from `UpdateAssetInput`, so the
  // editorial patch path cannot and must not carry it.
  //
  // It uses the SAME registry and counter as live minting (`mintMediaId`,
  // data/media-id.ts) — the per-workspace code claim and the monotonic number
  // counter — so a backfilled identifier is indistinguishable from a minted one
  // and can never collide with one.
  //
  // CONTRACT, which is what makes the backfill idempotent and re-runnable:
  //   * `already-set` — the asset ALREADY carries a Media ID. Nothing is
  //     written, and NO number is allocated, so the counter does not move. This
  //     is the branch every asset takes on a second run.
  //   * `assigned` — the asset had none, a number was allocated, and the value
  //     was persisted. Returns the value written.
  //   * `not-found` — no such asset (unknown id, or a purged tombstone), so
  //     there is nothing to assign.
  // An existing Media ID is NEVER overwritten or reissued, including when a
  // concurrent writer (a live create, or a second backfill worker) assigns one
  // between this call's read and its write: the loser keeps the winner's value
  // and reports `already-set`.
  assignMediaIdIfMissing(id: string): Promise<MediaIdAssignment>;
  // Attach or change an upstream external identifier on an asset (issue #577,
  // ADR-019). This is the DEDICATED system write path for the
  // `administrative.externalIdentifiers` set — distinct from `update()` (the
  // editorial patch path, which does not touch external ids), mirroring the
  // dedicated setDeleteLock / setStorageTier write seams. It adds the
  // `{ namespace, id }` pair to the asset's set (idempotent: attaching a pair the
  // asset already carries is a no-op, not a duplicate entry).
  //
  // PER-NAMESPACE UNIQUENESS (issue #577): when `input.enforceUniqueness` is true
  // and the `{ namespace, id }` pair already resolves to a DIFFERENT asset in
  // this workspace, the write is REJECTED with ExternalIdConflictError (mapped to
  // 409 `external_id_conflict`). The conflict is detected against the CANONICAL
  // store via getByExternalId (ADR-005: CouchDB is canonical; the PostgreSQL
  // projection is disposable and MUST NOT be the uniqueness authority) — the
  // CouchDB backend routes the read-modify-write through updateWithRetry so the
  // check-then-write is conflict-safe. When `enforceUniqueness` is false
  // (advisory default) a duplicate is allowed and this behaves exactly as
  // pre-#577. Returns the updated asset, or undefined when the id is unknown.
  attachExternalId(
    id: string,
    input: AttachExternalIdInput
  ): Promise<Asset | undefined>;
  // Detach an upstream external identifier from an asset (issue #867, ADR-019).
  // The inverse of attachExternalId and the same kind of DEDICATED system write
  // seam for `administrative.externalIdentifiers` — distinct from `update()`,
  // whose UpdateAssetInput deliberately carries no `externalIdentifiers` field
  // (asset-repo.ts:613-674), so the editorial patch path cannot reach this set.
  // Without this seam a mistyped identifier attached via POST /:id/external-ids
  // is permanent.
  //
  // IDEMPOTENT: removes every `{ namespace, id }` entry equal to `ref` and
  // returns the updated asset. Detaching a pair the asset does NOT carry is a
  // no-op that still returns the asset — the caller maps that to the same
  // success status as a real removal, so retries are safe. Returns undefined
  // ONLY when the asset id is unknown (mapped to 404 by the route).
  //
  // `(namespace, id)` uniqueness across the array is out of scope here (deferred
  // to #577's enforcement work): the filter removes ALL equal entries, so an
  // asset that accumulated a duplicate pair in advisory mode is left clean.
  detachExternalId(id: string, ref: ExternalIdentifier): Promise<Asset | undefined>;
  list(opts?: ListOptions): Promise<ListResult>;
  search(query: string): Promise<Asset[]>;
  update(id: string, patch: UpdateAssetInput): Promise<Asset | undefined>;
  // Upload-liveness heartbeat (issue #731, unblocks #726). Refreshes the
  // `updatedAt` clock on an asset that is STILL `uploading`, so a legitimately
  // slow-but-progressing upload (a multi-hour proxied stream, or a long series
  // of multipart part transfers) is distinguishable from an abandoned one. This
  // is the capability #726's stuck-upload sweep keys off to honour its "an
  // upload still in progress is never settled, however long it takes" criterion:
  // without it, `createdAt`/`updatedAt`/the `null -> uploading` transition are
  // all frozen at creation and a live slow upload is indistinguishable from a
  // dead one.
  //
  // DEDICATED write seam (mirrors setStorageTier/setRehydrateState): it bypasses
  // update() so no editorial provenance is appended, and it NEVER touches
  // lifecycle `status`/`statusHistory` — it only moves the `updatedAt` clock.
  // Idempotent and side-effect-light: a NO-OP (returns the asset unchanged, no
  // write) when the asset is not `uploading`, so it can never resurrect the
  // liveness/purge clock of an already-settled record. Returns the asset
  // (refreshed or unchanged), or undefined when the id is unknown.
  touchUploadProgress(id: string): Promise<Asset | undefined>;
  // Transition the asset's editorial review state (issue #134). Validates the
  // move against the review state machine (throws InvalidReviewTransitionError
  // on an illegal move) and persists the new state. Returns the updated asset,
  // or undefined if the asset does not exist. INDEPENDENT of `status`.
  transitionReviewState(id: string, to: AssetReviewState): Promise<Asset | undefined>;
  // Set or clear the explicit delete-lock (ADR-020 decision 3, issue #568). This
  // is the DEDICATED system write path for the `administrative.deleteLock` flag —
  // distinct from `update()` (the editorial path), which never touches the lock,
  // so a user cannot clear their own protection editorially. `input.locked`
  // true = protect, false = clear. Appends a `lock`/`unlock` provenance entry so
  // the change is traceable (ADR-005 append-only administrative provenance).
  // Returns the updated asset, or undefined when the id is unknown.
  setDeleteLock(id: string, input: SetDeleteLockInput): Promise<Asset | undefined>;
  // Dedicated storage-tier write path (ADR-019 D1/D3, issue #557). Merges the
  // given per-byte-class tier overrides onto the asset's `storageTiering` axis
  // and persists them. DISTINCT from `update()` (the editorial/pipeline patch
  // path) so a tier flip never rides on an editorial write and — critically —
  // NEVER touches lifecycle `status`/`statusHistory` (the ADR-019 D6 tier/status
  // firewall: a byte-location change must be structurally incapable of enqueuing
  // an asset for the retention purge). Metadata is otherwise left untouched and
  // searchable. Returns the updated asset, or undefined when the id is unknown.
  setStorageTier(
    id: string,
    overrides: Partial<Record<StorageByteClass, StorageTier>>
  ): Promise<Asset | undefined>;
  // Dedicated rehydrate-state write path (ADR-019 D4, issue #558). Drives ONE
  // byte class through the restore lifecycle on the `storageTiering` axis:
  //   - phase 'begin'    — record the class in `rehydrating[]` (in-flight),
  //                        leaving its tier on `archive` while the cold->hot copy
  //                        runs, so callers see the restore is underway and can
  //                        wait on it.
  //   - phase 'complete' — flip the class `archive -> hot` AND drop it from
  //                        `rehydrating[]` atomically, once the bytes are hot.
  // DISTINCT from `update()` and from `setStorageTier()` so the rehydrate
  // lifecycle never rides on an editorial or relocation write, and — like every
  // tier-axis write — NEVER touches lifecycle `status`/`statusHistory` (the
  // ADR-019 D6 tier/status firewall; D6 rule #4: rehydrate flips only the byte
  // tier and can never revive an `archived`-status asset). Returns the updated
  // asset, or undefined when the id is unknown.
  setRehydrateState(
    id: string,
    byteClass: StorageByteClass,
    phase: RehydratePhase
  ): Promise<Asset | undefined>;
  // Returns the count of direct children of an asset (for delete-blocking).
  countChildren(id: string): Promise<number>;
  // Enumerate every asset in the version lineage of `id` (issue #118), oldest
  // first. Resolves `id`'s `versionGroupId` and returns all assets sharing it.
  // An asset that has never participated in a version chain (no group) returns
  // just itself. Returns undefined when `id` does not exist.
  listVersions(id: string): Promise<Asset[] | undefined>;
  // Soft-delete: transitions the asset to `archived`. Returns the archived
  // asset, or undefined if it does not exist.
  remove(id: string): Promise<Asset | undefined>;
  // Undo an archive while the asset is still within its retention window
  // (issue #328, part of the purge epic #323). Sibling to `remove(id)`: where
  // `remove` archives, `restore` un-archives an already-`archived` asset back to
  // a live status. The target is the pre-archive status from statusHistory when
  // it was `ready`, otherwise `failed` (see `restoreTargetStatus`). This is the
  // ONE audited path that leaves `archived` — it BYPASSES isValidTransition (the
  // state machine keeps `ALLOWED_TRANSITIONS.archived === []` so no ordinary
  // PATCH can revive an archived asset) and appends an `archived -> <target>`
  // statusHistory entry consistent with ADR-005 (append, never rewrite).
  // Returns the restored asset, or undefined when the id is unknown or the asset
  // is not currently `archived` (nothing to restore).
  restore(id: string): Promise<Asset | undefined>;
}

// Resolve the target status a `restore` (issue #328) moves an archived asset to.
// The rule: the pre-archive status is the `from` of the most recent transition
// INTO `archived`; if that pre-archive status was `ready` the asset returns to
// `ready`, otherwise it returns to `failed`. Restoring to `failed` (rather than
// e.g. `processing`/`uploading`) gives the operator a single, well-defined live
// state to re-drive from for every non-ready pre-archive history. Defaults to
// `failed` when no `-> archived` transition is recorded (defensive).
export function restoreTargetStatus(history: readonly StatusTransition[]): AssetStatus {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i].to === 'archived') {
      return history[i].from === 'ready' ? 'ready' : 'failed';
    }
  }
  return 'failed';
}

// Apply a restore (issue #328): move an already-`archived` asset to its resolved
// target status and append an audited `archived -> <target>` statusHistory entry.
// Deliberately does NOT consult isValidTransition — restore is the sanctioned
// exception to the terminal `archived` state (ALLOWED_TRANSITIONS.archived stays
// `[]`). The history is appended to, never rewritten (ADR-005). The caller is
// responsible for having verified `current === 'archived'`.
export function applyRestore(
  history: StatusTransition[],
  now: string
): { status: AssetStatus; statusHistory: StatusTransition[] } {
  const target = restoreTargetStatus(history);
  return {
    status: target,
    statusHistory: [...history, { at: now, from: 'archived', to: target }]
  };
}

// Build the initial status history entry for a freshly created asset.
export function initialHistory(now: string): StatusTransition[] {
  return [{ at: now, from: null, to: 'uploading' }];
}

// Build the initial provenance log for a freshly created asset (issue #53).
export function initialProvenance(now: string, method: AssetSourceMethod): ProvenanceEntry[] {
  return [{ at: now, by: 'user', op: 'create', detail: `source=${method}` }];
}

// Input to the dedicated delete-lock write path (ADR-020, issue #568).
//   locked  — true to protect, false to clear.
//   reason  — optional operator note (stored only when locking).
//   lockedBy — optional provenance actor id (stored only when locking).
export type SetDeleteLockInput = {
  locked: boolean;
  reason?: string;
  lockedBy?: string;
};

// Pure computation of the delete-lock write (ADR-020 decision 3, issue #568):
// given the current asset and the lock input, produce the next `deleteLock`
// value and the provenance entry to append. NO side effects, so both repos can
// reuse it and the couch repo can safely re-run it inside updateWithRetry.
//   - locked=true  -> a fresh lock object { locked, reason?, lockedAt: now,
//     lockedBy? } and a `lock` provenance entry.
//   - locked=false -> deleteLock cleared (undefined) and an `unlock` entry.
// The provenance actor is `user` (an explicit operator action, cf. the `restore`
// entry which is also `by: 'user'`). ADR-005 append-only: history is never
// rewritten.
export function applyDeleteLock(
  existing: Asset,
  input: SetDeleteLockInput,
  now: string
): { deleteLock: DeleteLock | undefined; provenance: ProvenanceEntry[] } {
  const provenance = existing.provenance ?? [];
  if (input.locked) {
    const lock: DeleteLock = {
      locked: true,
      reason: input.reason,
      lockedAt: now,
      lockedBy: input.lockedBy
    };
    return {
      deleteLock: lock,
      provenance: [
        ...provenance,
        { at: now, by: 'user', op: 'lock', detail: input.reason }
      ]
    };
  }
  return {
    deleteLock: undefined,
    provenance: [...provenance, { at: now, by: 'user', op: 'unlock' }]
  };
}

// Derive the provenance entries a given patch produces (issue #53).
export function provenanceForPatch(patch: UpdateAssetInput, now: string): ProvenanceEntry[] {
  const entries: ProvenanceEntry[] = [];
  if (patch.status !== undefined) {
    entries.push({ at: now, by: 'system', op: 'state', detail: patch.status });
  }
  if (patch.technicalMetadata !== undefined || patch.technicalMetadataError !== undefined) {
    entries.push({ at: now, by: 'system', op: 'technical' });
  }
  if (patch.sceneMetadata !== undefined || patch.sceneDetectionError !== undefined) {
    entries.push({ at: now, by: 'system', op: 'scenes' });
  }
  if (patch.renditions !== undefined) {
    entries.push({ at: now, by: 'system', op: 'rendition' });
  }
  if (patch.manifestUrls !== undefined || patch.packagingError !== undefined) {
    entries.push({ at: now, by: 'system', op: 'manifest' });
  }
  if (patch.thumbnails !== undefined) {
    entries.push({ at: now, by: 'system', op: 'thumbnail' });
  }
  if (
    patch.name !== undefined ||
    patch.description !== undefined ||
    patch.metadata !== undefined ||
    patch.tags !== undefined ||
    patch.audioTracks !== undefined ||
    patch.subtitleTracks !== undefined
  ) {
    entries.push({ at: now, by: 'user', op: 'descriptive' });
  }
  return entries;
}

// Apply a status change, validating the transition and appending to history.
// Mutates and returns the passed-in arrays/values via a new object the caller
// can persist. Throws InvalidStateTransitionError on an illegal move.
// `reason` (issue #1085) is recorded on the appended entry when supplied and
// omitted entirely when not, so a transition written without one is byte-
// identical to pre-#1085 history.
export function applyStatus(
  current: AssetStatus,
  next: AssetStatus,
  history: StatusTransition[],
  now: string,
  reason?: string
): { status: AssetStatus; statusHistory: StatusTransition[] } {
  if (!isValidTransition(current, next)) {
    throw new InvalidStateTransitionError(current, next);
  }
  if (current === next) {
    // An idempotent no-op move appends nothing, so there is no entry to carry a
    // reason either.
    return { status: current, statusHistory: history };
  }
  const entry: StatusTransition = { at: now, from: current, to: next };
  if (reason !== undefined && reason !== '') {
    entry.reason = reason;
  }
  return {
    status: next,
    statusHistory: [...history, entry]
  };
}

// Apply a review-state change (issue #134), validating the transition against
// the review state machine. `current` defaults to `draft` for assets that have
// no reviewState yet (backward compat). Throws InvalidReviewTransitionError on
// an illegal move. Returns the resolved next state.
export function applyReviewState(
  current: AssetReviewState | undefined,
  next: AssetReviewState
): { reviewState: AssetReviewState } {
  const from = current ?? 'draft';
  if (!isValidReviewTransition(from, next)) {
    throw new InvalidReviewTransitionError(from, next);
  }
  return { reviewState: next };
}

// Apply a metadata patch to an asset's existing metadata (issue #12). When
// `replace` is set the patch becomes the new metadata wholesale (PUT semantics);
// otherwise the patch is shallow-merged into the existing object — top-level
// keys in the patch override existing keys, all other existing keys are kept.
export function applyMetadata(
  existing: Record<string, unknown> | undefined,
  patch: Record<string, unknown>,
  replace: boolean
): Record<string, unknown> {
  if (replace) {
    return { ...patch };
  }
  return { ...(existing ?? {}), ...patch };
}

// Resolve version-chain linkage for an output derived from `source` (issue
// #118). Called by the clip/export/rewrap handlers when the caller opts in with
// `asVersion`. Returns:
//   - versionOfAssetId: the immediate source id (the new output is a version OF
//     the source).
//   - versionGroupId: the source's existing lineage id when it already belongs
//     to a chain, otherwise the source's own id (which seeds a fresh lineage).
//   - seedSourceGroup: true when the source had no group and must be backfilled
//     with `versionGroupId` so it appears in its own chain alongside the new
//     version. The handler performs that backfill via repo.update.
export function resolveVersionLinkage(source: Asset): {
  versionOfAssetId: string;
  versionGroupId: string;
  seedSourceGroup: boolean;
} {
  const versionGroupId = source.versionGroupId ?? source.id;
  return {
    versionOfAssetId: source.id,
    versionGroupId,
    seedSourceGroup: source.versionGroupId === undefined
  };
}

// Canonical ordering of a version chain (issue #905, ADR-024): `createdAt`
// ascending, ties broken by `id` ascending. This is the SAME comparator both
// repository implementations already apply inside `listVersions`
// (couch-asset-repo.ts and InMemoryAssetRepository) — it is lifted here so the
// ordering is stated once and the current-version selector below cannot drift
// from the order the endpoint actually returns. Ids are ULIDs, so the `id`
// tiebreak is itself time-ordered and total: two chain members can never
// compare equal.
export function compareVersionOrder(a: Asset, b: Asset): number {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

// Identify the CURRENT version of a chain (issue #905, ADR-024).
//
// The version chain carries no operator-set "promote to current" marker, so the
// current version is derived server-side, deterministically, and returned as an
// explicit `currentVersionId` field on the /versions response. Clients MUST read
// that field rather than re-deriving it: "last element of the array" is NOT the
// rule (archived, failed and in-flight members are all skipped while a usable
// one exists — see the ladder below), and deriving it client-side would bake
// today's heuristic into every consumer.
//
// The rule is a PREFERENCE LADDER over lifecycle `status` (ASSET_STATUSES,
// line 29), newest-first by `compareVersionOrder` within the highest non-empty
// tier:
//   1. `ready` — the only status a consumer can actually dereference (bytes
//      present, delivery/playback resolvable). This is the answer in every
//      healthy lineage.
//   2. in-flight (`uploading` | `processing`) — the lineage has no servable
//      member yet. Used only as a fallback: a version asset is moved to
//      `processing` BEFORE its encode runs (src/pipeline/clip.ts:158-167), so
//      preferring tier 1 is what stops a half-produced output from displacing
//      the `ready` predecessor it was cut from for the duration of the job.
//   3. `failed` — an ingest/encode that could not complete. `failed` is
//      explicitly NON-terminal (line 26-27): an asset can sit there
//      indefinitely until someone retries or archives it, so it must never
//      outrank a member that is actually usable.
//   4. `archived` — this API's soft delete, so it ranks last: an entirely
//      archived lineage still reports a well-defined head rather than omitting
//      the field.
//
// Only tier 1 is a positive assertion of usability. When the answer comes from
// tiers 2-4 the lineage has nothing servable at all, and the field degrades to
// "the most recent member" so it stays non-optional and always resolvable.
// Clients that need "can I play this right now" MUST check the named member's
// own `status` — `currentVersionId` names the head of the lineage, it does not
// promise `ready`.
//
// A single-member chain (an asset that has never been versioned) returns that
// asset's own id, so `currentVersionId` is always present and always names a
// member of `versions`. Returns undefined only for an empty list, which
// `listVersions` never produces for an existing asset.
export function currentVersionId(versions: readonly Asset[]): string | undefined {
  if (versions.length === 0) {
    return undefined;
  }
  const ordered = [...versions].sort(compareVersionOrder);
  // Highest-priority tier first; within a tier the newest member wins.
  const tiers: readonly ((a: Asset) => boolean)[] = [
    (a) => a.status === 'ready',
    (a) => a.status === 'uploading' || a.status === 'processing',
    (a) => a.status === 'failed'
  ];
  for (const inTier of tiers) {
    const members = ordered.filter(inTier);
    if (members.length > 0) {
      return members[members.length - 1].id;
    }
  }
  // Every member is archived: fall back to the newest member overall.
  return ordered[ordered.length - 1].id;
}

// ---------------------------------------------------------------------------
// Per-tag provenance (issue #1360)
// ---------------------------------------------------------------------------

// Who attached a tag, and when. `tags: string[]` (issue #11) remains the SOLE
// source of truth for membership — this is a side map keyed by tag value that
// annotates it, never a replacement for it.
//
// Both members are nullable because "unknown" is a real, expected state:
//   - `addedBy: null` — no actor was resolvable on the write path, or the tag
//     predates this field (an asset written before #1360 carries no provenance).
//   - `addedAt: null`  — the time the tag was attached is genuinely unknown; we
//     do NOT backfill a fabricated timestamp (e.g. the asset's updatedAt) for a
//     pre-existing tag, since that would read as a fact we never recorded.
// A tag with no entry at all reads as `{ addedBy: null, addedAt: null }` via
// `tagProvenanceFor()`, which is what makes the field backward compatible with
// zero data migration.
export type TagProvenance = {
  addedBy: string | null;
  addedAt: string | null;
};

// Own-property read of a provenance map (issue #1360 hardening).
//
// A stored provenance map arrives either as a literal built in-process or as a
// `JSON.parse`d CouchDB document body, so it carries `Object.prototype`, while
// the key is an unvalidated caller-supplied tag (CONTRACT: `tagSchema` =
// `z.string().min(1).max(128)`, src/routes/assets.ts:509). A plain `map[tag]`
// therefore resolves tags named `constructor`, `toString`, `valueOf` or
// `hasOwnProperty` to the truthy INHERITED member, which would be carried over
// as `{ addedBy: undefined, addedAt: undefined }` — a shape
// `TagProvenanceSchema` rejects (`addedBy`/`addedAt` are `z.string().nullable()`,
// NOT optional — CONTRACT: src/data/asset-document.ts:384), failing the write on
// the CouchDB tier at `AssetDocumentSchema.parse` (src/data/couch-asset-repo.ts).
// Gate every lookup on own-property, the pattern already used by
// `projectDrmStackConfig` (src/drm/drm-config.ts:500).
function ownProvenanceEntry(
  provenance: Readonly<Record<string, TagProvenance>> | undefined,
  tag: string
): TagProvenance | undefined {
  if (provenance === undefined || provenance === null) return undefined;
  if (!Object.prototype.hasOwnProperty.call(provenance, tag)) return undefined;
  return provenance[tag];
}

// Recompute the provenance map for a new tag list, given the previous list and
// its provenance. PURE (no I/O, no mutation of the inputs) so both repository
// tiers can reuse it and the CouchDB tier can safely re-run it inside
// `updateWithRetry`'s conflict-retry loop.
//
// Rules (issue #1360 acceptance):
//   - a tag that is NEW on the asset        -> `{ addedBy, addedAt: now }`
//   - a tag that already had provenance     -> carried over VERBATIM, so
//     re-adding an existing tag is idempotent and a PATCH that keeps a tag
//     keeps its original actor/time
//   - a tag that survives but never had provenance (pre-#1360 "legacy" tag)
//     -> still no entry, so it keeps reading as unknown rather than being
//     re-stamped with whoever happened to run the next write
//   - a tag that is gone from `nextTags`    -> its entry is dropped
// An empty result is returned as `undefined` (stored as ABSENCE), so an asset
// that never had provenance and one whose last provenanced tag was removed are
// byte-identical documents — the same convention as `tags`/`thumbnailSizes`.
export function applyTagProvenance(
  existingTags: readonly string[],
  existingProvenance: Readonly<Record<string, TagProvenance>> | undefined,
  nextTags: readonly string[],
  addedBy: string | null,
  now: string
): Record<string, TagProvenance> | undefined {
  const previous = new Set(existingTags);
  // Null-prototype result map: a tag is ANY caller-supplied string (CONTRACT:
  // `tagSchema` = `z.string().min(1).max(128)`, src/routes/assets.ts:509), so it
  // may be `__proto__`. On a `{}` map `next['__proto__'] = ...` hits the
  // inherited setter and silently drops the entry instead of recording it; with
  // a null prototype it becomes an ordinary own key that survives
  // `JSON.stringify`/`JSON.parse` round-tripping through CouchDB.
  const next: Record<string, TagProvenance> = Object.create(null) as Record<string, TagProvenance>;
  for (const tag of nextTags) {
    const carried = ownProvenanceEntry(existingProvenance, tag);
    if (carried) {
      // Idempotent: an already-provenanced tag keeps its original actor + time.
      next[tag] = { addedBy: carried.addedBy, addedAt: carried.addedAt };
      continue;
    }
    if (previous.has(tag)) {
      // Legacy survivor: membership predates provenance, so leave it unknown.
      continue;
    }
    next[tag] = { addedBy, addedAt: now };
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

// Read the provenance of every tag an asset currently carries (issue #1360).
// `tags` is the source of truth, so the result has exactly one entry per
// current tag: a stored entry when there is one, otherwise the unknown pair
// `{ addedBy: null, addedAt: null }`. A stale entry for a tag that is no longer
// a member is ignored rather than returned, so the map can never contradict
// membership. Never throws on a legacy asset (that is the whole point).
export function tagProvenanceFor(
  asset: Pick<Asset, 'tags' | 'tagProvenance'>
): Record<string, TagProvenance> {
  // Null-prototype for the same reason as `applyTagProvenance`: a tag named
  // `__proto__` must read back as an own key rather than reassigning this map's
  // prototype (which would drop the entry and contradict `tags`).
  const out: Record<string, TagProvenance> = Object.create(null) as Record<string, TagProvenance>;
  for (const tag of asset.tags ?? []) {
    const entry = ownProvenanceEntry(asset.tagProvenance, tag);
    out[tag] = entry
      ? { addedBy: entry.addedBy, addedAt: entry.addedAt }
      : { addedBy: null, addedAt: null };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Immutable creator (issue #1369)
// ---------------------------------------------------------------------------

// Who created an asset. `id` is the acting principal recorded at creation time
// (CONTRACT: `ActingPrincipal.id`, src/auth/principal.ts — either a trusted
// service caller's forwarded `X-User-Id` or the single deployment-wide operator
// principal's `kind`). `name` is an OPTIONAL display label for that id
// (`ActingPrincipal.name`, from `X-User-Name`): decoration only, absent whenever
// no trustworthy name was supplied, and never an identity.
//
// `id` is REQUIRED here on purpose: "a creator with no id" is not a state worth
// representing — that case is the whole-value `null` documented on
// `Asset.createdBy`, which is also what every pre-#1369 asset reads as.
export type CreatedBy = {
  id: string;
  name?: string;
};

// Normalise a creator value for STORAGE at creation time (issue #1369). Pure,
// non-throwing, so both repository tiers call it on the create path.
//
// Rules:
//   - nothing usable (absent / null / blank id) -> `null`: store no creator at
//     all rather than a half-recorded one. The asset then reads exactly like a
//     pre-#1369 asset, which is a documented, non-failing state.
//   - a blank-or-absent name -> the `name` key is DROPPED entirely (not stored
//     as an empty string), so "no name was supplied" is one shape, not two.
//   - both are trimmed and otherwise kept verbatim: an identifier is
//     case-sensitive, and a display name's capitalisation is the user's.
export function normalizeCreatedBy(value: CreatedBy | null | undefined): CreatedBy | null {
  if (!value) {
    return null;
  }
  const id = typeof value.id === 'string' ? value.id.trim() : '';
  if (id.length === 0) {
    return null;
  }
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  return name.length > 0 ? { id, name } : { id };
}

// Read an asset's creator (issue #1369). The READ-CONTRACT accessor: it folds
// the in-memory `undefined` ("not set / pre-#1369") onto the same `null` the API
// publishes, so a legacy asset reads as `null` and NOTHING on the read path has
// to branch on which of the two it got. Never throws — that is the acceptance
// criterion for legacy assets.
export function createdByFor(asset: Pick<Asset, 'createdBy'>): CreatedBy | null {
  const stored = asset.createdBy;
  if (!stored) {
    return null;
  }
  return stored.name !== undefined ? { id: stored.id, name: stored.name } : { id: stored.id };
}

// Deduplicate a tag list while preserving first-seen order (issue #11).
export function normalizeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of tags) {
    if (!seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Human-readable slug generation (issue #131)
// ---------------------------------------------------------------------------

// Small embedded word lists for friendly, URL-safe slugs (e.g. `brave-river-042`).
// No existing generator/word list was found in the repo, so a compact list is
// used here. All entries are lowercase [a-z] only, so the joined slug is always
// URL-safe without further escaping.
const SLUG_ADJECTIVES = [
  'brave', 'calm', 'clever', 'bright', 'bold', 'gentle', 'happy', 'keen',
  'lively', 'lucky', 'merry', 'noble', 'proud', 'quiet', 'swift', 'warm',
  'wise', 'zesty', 'amber', 'azure', 'cosmic', 'crisp', 'daring', 'eager',
  'fancy', 'golden', 'humble', 'jolly', 'mellow', 'nimble', 'placid', 'rapid'
] as const;

const SLUG_NOUNS = [
  'river', 'forest', 'meadow', 'canyon', 'harbor', 'summit', 'valley', 'island',
  'comet', 'nebula', 'falcon', 'otter', 'badger', 'lynx', 'heron', 'willow',
  'cedar', 'maple', 'ember', 'pebble', 'ripple', 'breeze', 'boulder', 'lagoon',
  'glacier', 'prairie', 'tundra', 'orchard', 'thicket', 'delta', 'fjord', 'reef'
] as const;

// Maximum number of generation attempts before falling back to a guaranteed
// suffix. Bounds the collision-retry loop so create() cannot spin forever.
export const SLUG_MAX_ATTEMPTS = 25;

function pick<T>(list: readonly T[]): T {
  return list[Math.floor(Math.random() * list.length)];
}

// Coerce an arbitrary string into a URL-safe, lowercase, hyphen-joined slug
// base. Non-alphanumeric runs collapse to a single hyphen; leading/trailing
// hyphens are trimmed. Returns '' when nothing usable remains (caller then
// falls back to a generated base).
export function slugify(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFKD')
    // Strip combining diacritical marks (U+0300-U+036F) left by NFKD so
    // accented input folds to plain ASCII before the alnum filter below.
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// Build one random `<adjective>-<noun>-<NNN>` slug candidate. The numeric
// suffix is zero-padded to three digits for a stable, readable shape.
export function randomSlug(): string {
  const suffix = Math.floor(Math.random() * 1000)
    .toString()
    .padStart(3, '0');
  return `${pick(SLUG_ADJECTIVES)}-${pick(SLUG_NOUNS)}-${suffix}`;
}

// Generate a slug that is unique within a workspace. `isTaken` performs the
// workspace-scoped existence check (each repository supplies its own lookup,
// so uniqueness is always scoped to that repository's isolated store).
//
// When `base` is provided (a caller-supplied slug) it is normalized and used as
// the stem; collisions append an incrementing `-N` suffix. When `base` is
// absent a fresh random `adjective-noun-NNN` candidate is drawn each attempt.
// After SLUG_MAX_ATTEMPTS the loop appends a short unique-ish suffix so create()
// is always bounded and never blocks.
export async function generateUniqueSlug(
  isTaken: (slug: string) => Promise<boolean>,
  base?: string
): Promise<string> {
  const stem = base ? slugify(base) : '';
  for (let attempt = 0; attempt < SLUG_MAX_ATTEMPTS; attempt++) {
    let candidate: string;
    if (stem) {
      candidate = attempt === 0 ? stem : `${stem}-${attempt + 1}`;
    } else {
      candidate = randomSlug();
    }
    if (!(await isTaken(candidate))) {
      return candidate;
    }
  }
  // Bounded fallback: append a random 6-char base36 tail to whatever stem we
  // have (or a fresh random slug), guaranteeing termination.
  const tail = Math.random().toString(36).slice(2, 8);
  const fallbackStem = stem || randomSlug();
  return `${fallbackStem}-${tail}`;
}

// ---------------------------------------------------------------------------
// In-memory implementation
// ---------------------------------------------------------------------------

export class InMemoryAssetRepository implements AssetRepository {
  // Keyed by the asset's local id. OSC provides structural isolation, so there
  // is no workspace namespacing on the key.
  private readonly store = new Map<string, Asset>();
  // Purged-asset tombstones (issue #326), keyed by the former asset's id. Held
  // in a SEPARATE map so `list()`/`search()`/`get()` — which only ever scan
  // `store` — exclude tombstones by construction, mirroring the CouchDB tier
  // where a tombstone carries a distinct `resourceType` and so falls outside
  // every `{ resourceType: 'asset' }` Mango selector. The value is unused (only
  // membership matters for the read path); a boolean keeps the intent explicit.
  private readonly tombstones = new Set<string>();
  // In-process Media ID minter (ADR-028 §6.4, issue #1366): one code per
  // repository instance (a repository instance IS one workspace here) plus a
  // monotonic counter, so bare local runs with no CouchDB still mint Media IDs.
  // Monotonic and independent of `store`/`tombstones`, so archiving or purging
  // the highest-numbered asset cannot cause reuse.
  private readonly mediaIds = new InMemoryMediaIdMinter();

  async create(input: CreateAssetInput): Promise<Asset> {
    if (input.parentId) {
      const parent = await this.get(input.parentId);
      if (!parent) {
        throw new ParentNotFoundError(input.parentId);
      }
    }
    const now = new Date().toISOString();
    // ULID local id (ADR-005 / issue #53): time-sortable + URL-safe.
    const localId = ulid();
    const method = input.sourceMethod ?? 'upload';
    // Human-readable slug (issue #131), unique within this repository's store
    // (workspace-scoped uniqueness — the store is one tenant's isolated set).
    const slug = await generateUniqueSlug((s) => this.slugTaken(s), input.slug);
    const asset: Asset = {
      id: localId,
      name: input.name,
      slug,
      // Media ID (issue #1366), minted here and never accepted from `input`.
      mediaId: this.mediaIds.mint(),
      description: input.description,
      status: 'uploading',
      parentId: input.parentId,
      versionOfAssetId: input.versionOfAssetId,
      versionGroupId: input.versionGroupId,
      objectKey: input.objectKey,
      statusHistory: initialHistory(now),
      metadata: input.metadata,
      tags: input.tags ? normalizeTags(input.tags) : undefined,
      // Per-tag provenance for creation-time tags (issue #1360). Every tag on a
      // fresh asset is new, so each one is stamped with the supplied actor (or
      // null when the caller has none) at `now`.
      tagProvenance: input.tags
        ? applyTagProvenance([], undefined, normalizeTags(input.tags), input.tagsAddedBy ?? null, now)
        : undefined,
      sourceMethod: method,
      originUri: input.originUri,
      provenance: initialProvenance(now, method),
      // Durable stack identity (issue #1097). Undefined outside a request,
      // which preserves the previous default-stack behaviour.
      stackName: input.stackName ?? currentDocumentStackName(),
      // Immutable creator (issue #1369), recorded VERBATIM as supplied at
      // creation time. `null` when the caller had no resolvable principal, which
      // is stored as absence by the document mapper and read back as `null` —
      // identical to a pre-#1369 asset.
      createdBy: normalizeCreatedBy(input.createdBy),
      createdAt: now,
      updatedAt: now
    };
    this.store.set(localId, asset);
    return { ...asset };
  }

  // Workspace-scoped slug existence check (issue #131). Scans this store, which
  // holds exactly one tenant's assets, so uniqueness is per-workspace.
  private async slugTaken(slug: string): Promise<boolean> {
    for (const a of this.store.values()) {
      if (a.slug === slug) {
        return true;
      }
    }
    return false;
  }

  async get(id: string): Promise<Asset | undefined> {
    const asset = this.store.get(id);
    if (!asset) {
      return undefined;
    }
    return { ...asset };
  }

  async getState(id: string): Promise<AssetReadState> {
    const asset = this.store.get(id);
    if (asset) {
      return { kind: 'asset', asset: { ...asset } };
    }
    if (this.tombstones.has(id)) {
      return { kind: 'tombstone' };
    }
    return { kind: 'not-found' };
  }

  // Purge an archived asset in place: drop the live record and record a
  // tombstone under the same id (issue #326). This is the in-memory analogue of
  // the CouchDB doc-replace; the actual retention sweep (#327) is a separate
  // slice, but exposing the transition here lets the read-path tests and the
  // future sweep exercise the same not-found/410 semantics. Returns false when
  // the id is unknown, so callers can distinguish a no-op.
  purgeToTombstone(id: string): boolean {
    if (!this.store.has(id)) {
      return false;
    }
    this.store.delete(id);
    this.tombstones.add(id);
    return true;
  }

  // Resolve by slug (issue #132). Scans this store, which holds exactly one
  // tenant's assets, so the lookup is inherently workspace-scoped — mirroring
  // slugTaken's isolation. Slugs are unique within the store (generateUniqueSlug),
  // so the first match is the asset.
  async getBySlug(slug: string): Promise<Asset | undefined> {
    for (const a of this.store.values()) {
      if (a.slug === slug) {
        return { ...a };
      }
    }
    return undefined;
  }

  // Resolve by Media ID (ADR-028 §6.6, issue #1368). Scans this store, which
  // holds exactly one tenant's assets, so the lookup is inherently
  // workspace-scoped — mirroring getBySlug's isolation; a Media ID minted by
  // another repository instance simply is not here. The comparison is on the
  // canonical form (normaliseMediaId) so a lower- or mixed-case value resolves
  // the same asset as the stored upper-case one, and an input that is not a
  // Media ID at all misses rather than matching something unrelated.
  async getByMediaId(mediaId: string): Promise<Asset | undefined> {
    const canonical = normaliseMediaId(mediaId);
    if (!canonical) {
      return undefined;
    }
    for (const a of this.store.values()) {
      if (a.mediaId === canonical) {
        return { ...a };
      }
    }
    return undefined;
  }

  // Backfill one asset's Media ID (ADR-028, issue #1367). Uses the SAME
  // in-process minter live creates use (`this.mediaIds`), so a backfilled
  // identifier shares the workspace code and the monotonic counter with every
  // minted one and cannot collide with a later create.
  //
  // The "already has one" check comes BEFORE the mint, which is what keeps a
  // re-run free: on a second pass every asset short-circuits here, so
  // `InMemoryMediaIdMinter.mint()` is never called and the counter does not
  // advance. An existing value is never overwritten.
  async assignMediaIdIfMissing(id: string): Promise<MediaIdAssignment> {
    const existing = this.store.get(id);
    if (!existing) {
      // Unknown id, or a purged asset (tombstones live in `this.tombstones`,
      // never in `store`): nothing to assign.
      return { outcome: 'not-found' };
    }
    if (existing.mediaId) {
      return { outcome: 'already-set', mediaId: existing.mediaId };
    }
    const mediaId = this.mediaIds.mint();
    // Re-read before writing. This store is single-threaded, but an `await` in
    // a caller's loop can still interleave another repository call, and the
    // no-overwrite guarantee is a property of this method rather than of its
    // callers — so a value that appeared in the meantime wins and the number
    // minted here is simply skipped (a gap is in contract, reuse is not).
    const current = this.store.get(id);
    if (!current) {
      return { outcome: 'not-found' };
    }
    if (current.mediaId) {
      return { outcome: 'already-set', mediaId: current.mediaId };
    }
    this.store.set(id, { ...current, mediaId });
    return { outcome: 'assigned', mediaId };
  }

  // Resolve by external identifier (issue #576, ADR-019). Scans this store, which
  // holds exactly one tenant's assets, so the lookup is inherently
  // workspace-scoped — mirroring getBySlug's isolation. The CouchDB backend does
  // the equivalent match with an indexed Mango `$elemMatch` push-down; here the
  // in-memory backend walks the (small, dev/test) store and returns the first
  // asset carrying the `{ namespace, id }` pair.
  async getByExternalId(namespace: string, id: string): Promise<Asset | undefined> {
    for (const a of this.store.values()) {
      if (a.externalIdentifiers?.some((e) => e.namespace === namespace && e.id === id)) {
        return { ...a };
      }
    }
    return undefined;
  }

  // Attach/change an external identifier (issue #577). Mirrors the CouchDB
  // backend: the conflict check runs against getByExternalId (this store is the
  // canonical authority for the in-memory backend), and the attach is idempotent.
  async attachExternalId(
    id: string,
    input: AttachExternalIdInput
  ): Promise<Asset | undefined> {
    const existing = this.store.get(id);
    if (!existing || this.tombstones.has(id)) {
      return undefined;
    }
    // Idempotent no-op: the asset already carries this exact pair.
    const already = existing.externalIdentifiers?.some(
      (e) => e.namespace === input.namespace && e.id === input.id
    );
    if (already) {
      return { ...existing };
    }
    // Canonical-store uniqueness check (only when enforced). A pair resolving to
    // a DIFFERENT asset is a conflict; a resolve to THIS asset was handled above.
    if (input.enforceUniqueness) {
      const owner = await this.getByExternalId(input.namespace, input.id);
      if (owner && owner.id !== id) {
        throw new ExternalIdConflictError(input.namespace, input.id, owner.id);
      }
    }
    const now = new Date().toISOString();
    const next: Asset = {
      ...existing,
      externalIdentifiers: [
        ...(existing.externalIdentifiers ?? []),
        { namespace: input.namespace, id: input.id }
      ],
      updatedAt: now
    };
    this.store.set(id, next);
    return { ...next };
  }

  // Detach an external identifier (issue #867). Mirrors the CouchDB backend: the
  // removal is a pure filter over the persisted set and is idempotent — when the
  // asset does not carry the pair the stored record is returned untouched (no
  // `updatedAt` bump), so a retried DELETE is a genuine no-op.
  async detachExternalId(id: string, ref: ExternalIdentifier): Promise<Asset | undefined> {
    const existing = this.store.get(id);
    if (!existing || this.tombstones.has(id)) {
      return undefined;
    }
    const before = existing.externalIdentifiers ?? [];
    const remaining = before.filter((e) => !(e.namespace === ref.namespace && e.id === ref.id));
    // Idempotent no-op: nothing matched, so the asset is unchanged.
    if (remaining.length === before.length) {
      return { ...existing };
    }
    const next: Asset = {
      ...existing,
      // Drop the field entirely once the set is empty, matching how #575 models
      // "no external identifiers" (toAssetDocument attaches the block only when
      // non-empty, asset-document.ts:504-506).
      externalIdentifiers: remaining.length > 0 ? remaining : undefined,
      updatedAt: new Date().toISOString()
    };
    this.store.set(id, next);
    return { ...next };
  }

  async list(opts: ListOptions = {}): Promise<ListResult> {
    const limit = clampLimit(opts.limit);
    const offset = Math.max(0, opts.offset ?? 0);
    let all = [...this.store.values()];
    if (opts.status) {
      all = all.filter((a) => a.status === opts.status);
    }
    if (opts.parentId !== undefined) {
      all = all.filter((a) => a.parentId === opts.parentId);
    }
    if (opts.versionGroupId !== undefined) {
      all = all.filter((a) => a.versionGroupId === opts.versionGroupId);
    }
    // Created-at range (issue #833), applied BEFORE the slice below so it
    // narrows the full set (and therefore `total`) rather than one page.
    if (opts.createdFrom !== undefined || opts.createdTo !== undefined) {
      all = all.filter((a) => withinCreatedRange(a.createdAt, opts));
    }
    all.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const items = all.slice(offset, offset + limit).map((a) => ({ ...a }));
    return { items, limit, offset, total: all.length };
  }

  async search(query: string): Promise<Asset[]> {
    const q = query.toLowerCase();
    const { items } = await this.list({ limit: MAX_LIMIT });
    return items.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        (a.description?.toLowerCase().includes(q) ?? false)
    );
  }

  async update(
    id: string,
    patch: UpdateAssetInput
  ): Promise<Asset | undefined> {
    const key = id;
    const existing = this.store.get(key);
    if (!existing) {
      return undefined;
    }
    const now = new Date().toISOString();
    const next: Asset = { ...existing, updatedAt: now };
    // Immutable creator (issue #1369). Re-asserted from the EXISTING asset
    // before any patch field is applied, so the stored value survives every
    // write path regardless of what a runtime patch object happens to carry —
    // `UpdateAssetInput` has no `createdBy` member, and this line is what makes
    // that a repository-enforced invariant rather than a type-only one.
    next.createdBy = existing.createdBy;
    if (patch.name !== undefined) next.name = patch.name;
    if (patch.description !== undefined) next.description = patch.description;
    if (patch.objectKey !== undefined) next.objectKey = patch.objectKey;
    // Recorded ingest size (issue #1059). A new object key with no accompanying
    // size invalidates whatever length we had recorded for the OLD key, so clear
    // it rather than let the readiness check compare a fresh object against a
    // stale length and refuse a perfectly good transcode.
    if (patch.sourceSizeBytes !== undefined) {
      // A non-positive size is the "nothing recorded" sentinel, not a real
      // zero-length source — the same meaning the persisted document gives a
      // stored `0` (fromAssetDocument, data/asset-document.ts). An ingest
      // finalize that could not learn the length writes it to CLEAR whatever was
      // recorded for the previous object under this (deterministic) key, so the
      // readiness check falls back to presence only.
      next.sourceSizeBytes = patch.sourceSizeBytes > 0 ? patch.sourceSizeBytes : undefined;
    } else if (patch.objectKey !== undefined && patch.objectKey !== existing.objectKey) {
      next.sourceSizeBytes = undefined;
    }
    if (patch.technicalMetadata !== undefined) {
      next.technicalMetadata = patch.technicalMetadata;
      // A successful extraction clears any stale error.
      if (patch.technicalMetadata !== null) {
        next.technicalMetadataError = undefined;
      }
    }
    if (patch.technicalMetadataError !== undefined) {
      next.technicalMetadataError = patch.technicalMetadataError;
    }
    if (patch.manifestUrls !== undefined) {
      next.manifestUrls = patch.manifestUrls;
      // A successful packaging result clears any stale error.
      next.packagingError = undefined;
      // ...and the packaged-output-stale marker (issue #1290): this write IS the
      // repoint of the manifests onto freshly packaged output, so the recorded
      // disagreement with `renditions` is resolved. Enforced here (not only at
      // the call site in pipeline/packaging.ts) so the invariant "manifestUrls
      // written => not stale" holds for EVERY writer of the field.
      next.packagedOutputStale = undefined;
    }
    if (patch.packagingError !== undefined) {
      next.packagingError = patch.packagingError;
    }
    if (patch.packagedOutput !== undefined) {
      next.packagedOutput = patch.packagedOutput;
    }
    // Packaged-output staleness (issue #1290). `true` marks, `false` clears —
    // stored as absence so an asset that was never stale and one whose marker
    // was cleared are byte-identical, and pre-#1290 documents round-trip clean.
    if (patch.packagedOutputStale !== undefined) {
      next.packagedOutputStale = patch.packagedOutputStale ? true : undefined;
    }
    if (patch.renditions !== undefined) {
      next.renditions = patch.renditions;
    }
    if (patch.thumbnails !== undefined) {
      next.thumbnails = patch.thumbnails;
    }
    // Multi-size variants (issue #1303). Stored as absence when empty so an
    // asset that never ran multi-size and one whose sizes all failed are
    // byte-identical documents.
    if (patch.thumbnailSizes !== undefined) {
      next.thumbnailSizes = patch.thumbnailSizes.length > 0 ? patch.thumbnailSizes : undefined;
    }
    if (patch.metadata !== undefined) {
      next.metadata = applyMetadata(existing.metadata, patch.metadata, patch.replaceMetadata ?? false);
    }
    if (patch.tags !== undefined) {
      next.tags = normalizeTags(patch.tags);
      // Per-tag provenance (issue #1360). Recomputed from the PREVIOUS list +
      // its provenance, so surviving tags keep theirs, new tags get the acting
      // principal, and removed tags lose theirs.
      next.tagProvenance = applyTagProvenance(
        existing.tags ?? [],
        existing.tagProvenance,
        next.tags,
        patch.tagsAddedBy ?? null,
        now
      );
    }
    if (patch.audioTracks !== undefined) {
      next.audioTracks = patch.audioTracks;
    }
    if (patch.subtitleTracks !== undefined) {
      next.subtitleTracks = patch.subtitleTracks;
    }
    if (patch.subtitlesError !== undefined) {
      // `null` clears the error (successful attach); a string records a failure.
      next.subtitlesError = patch.subtitlesError ?? undefined;
    }
    if (patch.sceneMetadata !== undefined) {
      next.sceneMetadata = patch.sceneMetadata;
      // A successful detection clears any stale error.
      if (patch.sceneMetadata !== null) {
        next.sceneDetectionError = undefined;
      }
    }
    if (patch.sceneDetectionError !== undefined) {
      next.sceneDetectionError = patch.sceneDetectionError;
    }
    // DRM protection state (issue #1264). Replaced wholesale — the writer always
    // supplies a complete `AssetDrm` — and never touches `status`.
    if (patch.drm !== undefined) {
      next.drm = patch.drm;
    }
    if (patch.versionGroupId !== undefined) {
      next.versionGroupId = patch.versionGroupId;
    }
    if (patch.status !== undefined) {
      const applied = applyStatus(
        existing.status,
        patch.status,
        existing.statusHistory,
        now,
        patch.statusReason
      );
      next.status = applied.status;
      next.statusHistory = applied.statusHistory;
    }
    const entries = provenanceForPatch(patch, now);
    if (entries.length > 0) {
      next.provenance = [...(existing.provenance ?? []), ...entries];
    }
    this.store.set(key, next);
    return { ...next };
  }

  // Upload-liveness heartbeat (issue #731, unblocks #726). Bumps ONLY
  // `updatedAt` on a still-`uploading` asset; bypasses update() so no editorial
  // provenance rides along and NEVER touches `status`/`statusHistory`. No-op
  // (returns the asset unchanged, no write) for any non-`uploading` status, so a
  // settled asset's clock can never be resurrected. Returns undefined when the
  // id is unknown.
  async touchUploadProgress(id: string): Promise<Asset | undefined> {
    const existing = this.store.get(id);
    if (!existing) {
      return undefined;
    }
    if (existing.status !== 'uploading') {
      return { ...existing };
    }
    const now = new Date().toISOString();
    const next: Asset = { ...existing, updatedAt: now };
    this.store.set(id, next);
    return { ...next };
  }

  async transitionReviewState(
    id: string,
    to: AssetReviewState
  ): Promise<Asset | undefined> {
    const existing = this.store.get(id);
    if (!existing) {
      return undefined;
    }
    const applied = applyReviewState(existing.reviewState, to);
    const now = new Date().toISOString();
    const next: Asset = { ...existing, reviewState: applied.reviewState, updatedAt: now };
    this.store.set(id, next);
    return { ...next };
  }

  // Dedicated delete-lock write path (ADR-020 decision 3, issue #568). Bypasses
  // `update()` (the editorial path) so the system-owned lock is never settable
  // through ordinary metadata edits. Appends a `lock`/`unlock` provenance entry.
  async setDeleteLock(id: string, input: SetDeleteLockInput): Promise<Asset | undefined> {
    const existing = this.store.get(id);
    if (!existing) {
      return undefined;
    }
    const now = new Date().toISOString();
    const applied = applyDeleteLock(existing, input, now);
    const next: Asset = {
      ...existing,
      deleteLock: applied.deleteLock,
      provenance: applied.provenance,
      updatedAt: now
    };
    this.store.set(id, next);
    return { ...next };
  }

  // Dedicated storage-tier write path (ADR-019 D1/D3, issue #557). Bypasses
  // `update()` so the byte-location axis is never coupled to an editorial patch,
  // and touches NEITHER `status` NOR `statusHistory` (ADR-019 D6 firewall). Only
  // `storageTiering` and `updatedAt` change; the metadata stays searchable.
  async setStorageTier(
    id: string,
    overrides: Partial<Record<StorageByteClass, StorageTier>>
  ): Promise<Asset | undefined> {
    const existing = this.store.get(id);
    if (!existing) {
      return undefined;
    }
    const now = new Date().toISOString();
    const next: Asset = {
      ...existing,
      storageTiering: applyStorageTier(existing.storageTiering, overrides),
      updatedAt: now
    };
    this.store.set(id, next);
    return { ...next };
  }

  // Dedicated rehydrate-state write path (ADR-019 D4, issue #558). Mutates ONLY
  // `storageTiering` + `updatedAt`; NEVER `status`/`statusHistory` (D6 firewall).
  async setRehydrateState(
    id: string,
    byteClass: StorageByteClass,
    phase: RehydratePhase
  ): Promise<Asset | undefined> {
    const existing = this.store.get(id);
    if (!existing) {
      return undefined;
    }
    const now = new Date().toISOString();
    const tiering =
      phase === 'begin'
        ? beginRehydrate(existing.storageTiering, byteClass, now)
        : completeRehydrate(existing.storageTiering, byteClass);
    const next: Asset = { ...existing, storageTiering: tiering, updatedAt: now };
    this.store.set(id, next);
    return { ...next };
  }

  async countChildren(id: string): Promise<number> {
    return [...this.store.values()].filter((a) => a.parentId === id && a.status !== 'archived').length;
  }

  async listVersions(id: string): Promise<Asset[] | undefined> {
    const asset = this.store.get(id);
    if (!asset) {
      return undefined;
    }
    // No lineage yet: the asset is its own (single-member) chain.
    if (!asset.versionGroupId) {
      return [{ ...asset }];
    }
    const group = asset.versionGroupId;
    return [...this.store.values()]
      .filter((a) => a.versionGroupId === group)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((a) => ({ ...a }));
  }

  async remove(id: string): Promise<Asset | undefined> {
    // Soft delete: transition to `archived` (see couch-asset-repo.ts for the
    // delete-strategy rationale). The route blocks if children exist.
    return this.update(id, { status: 'archived' });
  }

  async restore(id: string): Promise<Asset | undefined> {
    // Undo an archive (issue #328). Bypasses the state machine (archived is
    // terminal for ordinary PATCH) and appends an audited restore entry. A
    // tombstone (purged) id is absent from `store`, so it reads as not-found
    // here — the route maps that to 410 Gone via getState().
    const existing = this.store.get(id);
    if (!existing || existing.status !== 'archived') {
      return undefined;
    }
    const now = new Date().toISOString();
    const applied = applyRestore(existing.statusHistory, now);
    const next: Asset = {
      ...existing,
      status: applied.status,
      statusHistory: applied.statusHistory,
      updatedAt: now,
      // Audited administrative restore (ADR-005 / issue #53). Append-only.
      provenance: [
        ...(existing.provenance ?? []),
        { at: now, by: 'user', op: 'restore', detail: applied.status }
      ]
    };
    this.store.set(id, next);
    return { ...next };
  }
}

export function clampLimit(limit?: number): number {
  if (limit === undefined || Number.isNaN(limit)) {
    return DEFAULT_LIMIT;
  }
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit)));
}
