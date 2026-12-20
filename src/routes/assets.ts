// Workspace-scoped assets router (issue #20 isolation + issue #3 lifecycle).
//
// Every route is protected by the `authenticate` preHandler, so each handler
// runs with a validated request.workspaceId. All repository calls pass that
// workspaceId, so a caller can only ever see or mutate their own workspace's
// assets. Cross-workspace ids resolve to 404 (existence is not leaked) and the
// guard layer rejects any forged ownership with 403.
//
// Lifecycle (issue #3): assets move uploading -> processing -> ready ->
// archived. Invalid transitions are rejected with 422. DELETE is a SOFT delete
// (status -> archived); deleting an asset that still has children returns 409.

import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import {
  ASSET_REVIEW_STATES,
  ASSET_STATUSES,
  DeleteProtectedError,
  ExternalIdConflictError,
  HasChildrenError,
  InMemoryAssetRepository,
  InvalidReviewTransitionError,
  InvalidStateTransitionError,
  MAX_LIMIT,
  ParentNotFoundError,
  ReferencedByJobError,
  STORAGE_BYTE_CLASSES,
  STORAGE_TIERS,
  allowedReviewTransitions,
  currentVersionId,
  defaultStorageTiering,
  isUlid,
  normalizeTags,
  // Per-tag provenance on the read contract (issue #1362). The ONE read helper
  // for it lives beside the storage shape it reads; the route never re-derives
  // the "unknown tag" fallback itself.
  tagProvenanceFor,
  SUBTITLE_FORMATS,
  type Asset,
  type AssetAudioTrack,
  type AssetRepository,
  type CreatedBy,
  type PackagedOutput,
  type SubtitleTrack,
  type VideoTrack
} from '../data/asset-repo.js';
// Media ID normalisation (ADR-028 §3.4, issue #1368). ONE definition of the
// accepted inbound grammar — case-insensitive, hyphen-optional, Crockford
// homoglyphs folded on the code half — shared by the `/by-media-id/:mediaId`
// resolver route here and the exact-match search term in
// src/data/search-repo.ts, so the two surfaces cannot drift on what counts as a
// Media ID.
import { normaliseMediaId } from '../data/media-id.js';
// Per-asset retention window on the read contract (issue #1034). The projection
// lives in ONE module shared with nothing else to re-derive: it reuses
// archivedAtOf() (the purge sweep's own eligibility source) and the live
// instance-global retention window, so the route adds no second source of truth.
import {
  assetRetentionWindow,
  AssetRetentionWindowSchema,
  type AssetRetentionWindow
} from '../data/asset-retention.js';
// Boot/fallback resolution of the archived-asset retention window from the
// environment (12-factor), used when the router is wired without a live getter.
import { archiveRetentionMsFromEnv } from './retention.js';
// Created-at range filtering (issue #833). The wire grammar, the inclusive
// bound semantics and the normalisation to canonical UTC instants live in ONE
// module shared with GET /api/v1/search/, so the two endpoints cannot answer a
// differently-shaped range for the same query string.
import {
  CreatedFromSchema,
  CreatedToSchema,
  resolveCreatedRange
} from '../data/created-range.js';
// Collection membership (issue #570). The asset DELETE route blocks archiving an
// asset that is still a member of one or more collections; the collection repo
// owns the authoritative membership representation (the flat `assetIds` list,
// collection-repo.ts) and the error shape that maps to the shared ADR-020
// `delete_blocked` envelope with reason `member_of_collection`.
import {
  AssetMemberOfCollectionError,
  type CollectionRepository
} from '../data/collection-repo.js';
// TAMS validation primitives (ADR-008, issue #165). Reused, NOT re-declared, so
// the lookup query grammar stays 1:1 with the persisted asset-document grammar.
import { TamsFlowIdSchema, TamsTimerangeSchema } from '../data/asset-document.js';
// TAMS-address query contract (ADR-010, issue #174). #175 is the handler the
// contract module was written for — it consumes the contract's mode resolver
// and error taxonomy rather than re-deriving them, so ADR-010 stays the single
// source of truth for the addressing grammar and the error->status map.
import {
  resolveTamsQueryMode,
  TamsQueryError,
  type TamsQueryAddress
} from '../tams/tams-query-contract.js';
import { WorkspaceAccessError } from '../data/guard.js';
// Operator-configurable per-namespace external-id uniqueness toggle (issue #577).
// The route reads the mode at request time (12-factor config-via-env) and passes
// `enforceUniqueness` down to the repository, which detects the conflict against
// the canonical CouchDB store. Advisory is the default; enforced turns on 409s.
import { externalIdUniquenessEnforced } from '../data/external-id-uniqueness.js';
import { resourceAuthorizationPreHandler } from '../auth/authorize.js';
import { authGate } from '../auth/middleware.js';
// Acting principal (issue #1361) + its display name (issue #1369): the ONE
// helper that answers "who is acting on this request", honouring a trusted
// service caller's forwarded end-user identity and ignoring a direct end-user
// caller's (the header is stripped at the trust boundary).
import {
  getActingPrincipal,
  USER_ID_HEADER,
  USER_NAME_HEADER,
  type ActingPrincipalRequest
} from '../auth/principal.js';
import { DEPLOYMENT_CONTEXT } from '../auth/workspace.js';
import { InMemoryJobRepository, type JobRepository } from '../data/job-repo.js';
import { emitAudit, originActor, type AuditEmitter } from '../data/audit-emit.js';
// On-demand purge of a single archived asset (issue #837). The route REUSES the
// retention sweep's per-asset purge path (`purgeArchivedAsset`) so the
// cross-bucket object removal and the doc-replace-to-tombstone step are one
// implementation shared with the timed sweep (#327), not a parallel one. The
// cycle this creates with the sweep module (it imports `parseS3Uri` from here)
// is only ever exercised at call time — both sides export hoisted function
// declarations and neither touches the other at module-evaluation time.
import {
  purgeArchivedAsset,
  type PurgeStorage
} from '../pipeline/archived-asset-purge-sweep.js';
import {
  SourceTooLargeError,
  WorkspaceStorage,
  deliveryUrlTtlSeconds,
  thumbnailUrlTtlSeconds,
} from '../data/storage.js';
import { parseSource, assertPublicHost, SourceValidationError } from '../pipeline/source.js';
import {
  resolvePublicManifestUrl,
  PublicManifestBaseUrlError
} from '../pipeline/packaging.js';
import { runPull, type PullDeps } from '../pipeline/url-pull-worker.js';
import { runWithPersistedStack } from '../services/request-stack-context.js';
import { type StorageQuotaGuard } from '../data/storage-quota.js';
import {
  extractTechnicalMetadata,
  type ExtractDeps,
  type ExternalProbeSource,
  type ProbeRunner
} from '../pipeline/metadata-extractor.js';
import {
  UnknownSourceBackendError,
  UnknownDestinationBackendError,
  type StorageBackendRegistry
} from '../services/storage-backend-registry.js';
import { InvalidPathTemplateError } from '../services/destination-path-template.js';
import {
  STACK_CONFIG_NAMESPACE,
  stackResolvedMinioEndpoint
} from '../services/workspace-stack.js';
import {
  objectStoreStackMismatch,
  objectStoreStackMismatchMessage,
  isObjectStoreStackMismatchError
} from '../services/object-store-stack-identity.js';
import { submitTranscode, DEFAULT_PROFILE_NAME } from '../pipeline/transcode.js';
import {
  logPipelineEvent,
  type PipelineLogSink,
  type PipelineLogStage
} from '../services/pipeline-log.js';
import { validateProfileParams } from '../pipeline/profile-params.js';
import { resolveProfileYaml } from '../pipeline/resolve-profile-yaml.js';
import {
  resolveBurnInSource,
  buildSubtitlesFilter,
  checkBurnInObjectAvailable,
  validateForceStyle,
  BURN_IN_FORCE_STYLE_MAX_LENGTH
} from '../pipeline/burn-in.js';
import type { ProfileRepository } from '../data/profile-repo.js';
import {
  generateSubtitles,
  type GenerateSubtitlesDeps,
  type SubtitleGenerator
} from '../pipeline/subtitle-generator.js';
import {
  detectScenes,
  type DetectScenesDeps,
  type SceneDetector
} from '../pipeline/scene-detector.js';
import {
  generateWaveforms,
  readObjectBytes,
  WAVEFORM_MAX_INDEX_BYTES,
  type GenerateWaveformsDeps
} from '../pipeline/waveform.js';
// Waveform READ contract (issue #1388). The stored index is the ONLY source for
// the tuple, the rational and the payload object keys — the routes below never
// rebuild a key themselves, they follow `tiers[].objectKey` exactly as
// waveform.ts documents a reader should.
import {
  WAVEFORM_TIERS,
  WaveformKeyError,
  waveformIndexObjectKey,
  type WaveformIndex,
  type WaveformStepRunner,
  type WaveformTier
} from '../pipeline/osc-waveform.js';
import {
  BUILT_IN_PIPELINES,
  PIPELINE_NAMES,
  type PipelineStepName
} from '../pipeline/pipelines.js';
import { isStepComplete } from '../data/pipeline-repo.js';
import type { PipelineRepository, StepExecution } from '../data/pipeline-repo.js';
import { InMemoryCommentRepository, type CommentRepository } from '../data/comment-repo.js';
import {
  extractThumbnails,
  type ExtractThumbnailsDeps,
  type FrameExtractor
} from '../pipeline/thumbnail.js';
import { clip as runClip, type ClipDeps, type ClipRunner } from '../pipeline/clip.js';
import {
  resolveRunnerOption,
  runnerS3Config,
  RunnerFactoryUnresolvedError,
  type RunnerOption
} from '../pipeline/runner-option.js';
// Shared accessor for the ffmpeg log an awaited OSC job failure carries as data
// (issue #786 for clip, issue #944 for export / re-wrap). Used on the 502 paths
// of POST /:id/clip and POST /:id/export to log the job's own output
// SERVER-SIDE; it is never put in the response body.
import { oscJobLog } from '../pipeline/osc-job-log.js';
import { parseDestination } from '../pipeline/output-relocation.js';
// Deliver an existing asset object to a registered export destination (issue
// #1131). The module owns the byte movement (server-side CopyObject) and the
// landing verification that makes the endpoint's terminal status truthful.
import {
  deliverAssetObject,
  destinationEndpointRefusal,
  jobDestinationEndpointRefusal,
  type DeliveryFailureReason,
  type DeliveryObjectClient
} from '../pipeline/asset-delivery.js';
import { requireSourceObject, tryResolveSourceObject } from '../pipeline/source-object.js';
// Structured step failure detail (issue #1060). ONE shared schema so this
// router's copy of stepExecutionSchema and the pipelines router's copy
// (src/routes/pipelines.ts) cannot drift on it.
import { stepErrorDetailSchema } from '../pipeline/step-error-detail.js';
// Pre-dispatch verification that the transcode source object is actually present
// and readable in the bucket the transcoder will read (issue #1059).
import {
  checkTranscodeSourceReadable,
  type SourceStatReader
} from '../pipeline/source-readiness.js';
import {
  backendOutputDestination,
  DEFAULT_BACKEND_ID
} from '../services/storage-backend-registry.js';
import {
  deliveryMode,
  manifestUrlsForLocation,
  outputPrefix,
  packagedBucket,
  packagedPublicOrigin,
  packagedRelocationOrigin,
  proxyManifestUrlsFor,
  resolvePackagedOutput,
  type PackagedObjectLister
} from '../pipeline/packaging.js';
// DRM exposure on the delivery and asset surfaces (ADR-008 §9/§10, issue
// #1266). Every DRM symbol below is IMPORTED from the module that owns it —
// the shared vocabulary (src/types/drm.ts), the flag gate (src/drm/drm-config.ts)
// and the packaging runner's capability answer (src/pipeline/packaging.ts) — so
// this router restates no enum, no status code and no refusal message.
import {
  DRM_ERROR_CODES,
  DRM_STATUSES,
  DRM_SYSTEM_ID_PATTERN,
  PROTECTION_SCHEMES,
  TRACK_TYPE_GROUPS,
  drmEnabled
} from '../types/drm.js';
import type { AssetDrm } from '../data/asset-repo.js';
import {
  DRM_NOT_CONFIGURED_STATUS,
  drmGateClosed
} from '../drm/drm-config.js';
import {
  DRM_DIRECT_ENQUEUE_UNSUPPORTED_REFUSAL,
  DRM_SCHEME_UNSUPPORTED_REFUSAL,
  DRM_SYSTEMS_UNSUPPORTED_REFUSAL,
  DRM_UNSUPPORTED_REFUSAL,
  NO_ENCRYPTION_CAPABILITY,
  probeEncryptionCapability,
  type EncryptingPackagingRunner,
  type PackagingCapabilities
} from '../pipeline/packaging.js';
import {
  isManifestPath,
  rewriteManifest,
  type ManifestRewriteContext
} from '../pipeline/manifest-rewrite.js';
import type { EncoreClient } from '../pipeline/encore-client.js';
import { isProfileRunnable } from '../services/profile-runnability.js';
import { validateProfileColourSignalling } from '../pipeline/profile-colour-guard.js';
// `decodeEncoreJobId` / `keys` / `EncoreInstanceRecord` are no longer imported
// here (issue #739): the encoreJobId -> instance -> pool-record walk they were
// used for now lives behind `resolvePackagingTarget` in
// src/encore-scaler/packaging-target.ts, shared with src/routes/internal.ts.
import { pinInstanceForPackaging } from '../encore-scaler/packaging-pin.js';
import {
  resolvePackagingTarget,
  type PackagingTarget
} from '../encore-scaler/packaging-target.js';
import { isDependencyUnreachableError } from '../encore-scaler/dependency-timeout.js';
import {
  checkStackReachability,
  firstUnreachable
} from '../services/stack-reachability.js';
import { isJobThroughputCapExceededError } from '../encore-scaler/job-throughput-cap.js';
import {
  rewrap,
  REWRAP_FORMATS,
  UnsupportedFormatError,
  type RewrapDeps,
  type RewrapRunner
} from '../pipeline/rewrap.js';
import {
  externalPublicBaseUrl,
  externalObjectUrl
} from '../pipeline/packaging.js';

// Fallback source bucket for runner-factory resolution when the request carries
// no resolved stack. Mirrors the default in WorkspaceConnections.sourceBucket
// (src/services/workspace-stack.ts:369) and MINIO_SOURCE_BUCKET (main.ts:900).
const DEFAULT_SOURCE_BUCKET = 'openvideocore-source';

const statusSchema = z.enum(ASSET_STATUSES);

// Editorial review state (issue #134), distinct from lifecycle `status`.
const reviewStateSchema = z.enum(ASSET_REVIEW_STATES);

// Read shape of the review-state sub-resource (issue #897): the asset's current
// editorial review state plus the moves the review state machine allows from
// it. `allowedTransitions` is derived server-side from the one transition table
// that also drives the 422 gate (ALLOWED_REVIEW_TRANSITIONS,
// src/data/asset-repo.ts), so a client gates on legal moves without keeping its
// own copy of the graph.
const reviewStateReadSchema = z.object({
  reviewState: reviewStateSchema.describe(
    'The current editorial review state. `draft` for assets that have never ' +
      'been submitted (including ones stored before the field existed). ' +
      'INDEPENDENT of the lifecycle `status`.'
  ),
  allowedTransitions: z
    .array(reviewStateSchema)
    .describe(
      'The review states this asset may move to next, from its current ' +
        '`reviewState`. Every value listed here is accepted by ' +
        'POST /assets/{id}/review-state; every state NOT listed (other than ' +
        '`reviewState` itself) is refused with 422. The current state is ' +
        'never listed — re-sending it succeeds as an idempotent no-op but is ' +
        'not a move. May be empty, which means the state is terminal.'
    )
});

// Storage-tier state (ADR-019, issue #556), distinct from lifecycle `status`.
// The physical byte-location axis (`hot` | `archive`) tracked per byte class,
// plus any in-flight rehydrate. REPRESENTATION ONLY — no relocation/restore
// execution here. `archive` is the tier value; the string `archived` is the
// lifecycle status and is NEVER used as a tier (ADR-019 D1/D6).
const storageTierSchema = z.enum(STORAGE_TIERS);
const storageByteClassSchema = z.enum(STORAGE_BYTE_CLASSES);
const rehydrateStateSchema = z.object({
  byteClass: storageByteClassSchema.describe('The byte class being restored from archive back to hot.'),
  startedAt: z.string().describe('ISO timestamp the restore was requested/started.')
});
const storageTieringSchema = z.object({
  // Tier per byte class (ADR-019 D3). Every class is present with a concrete
  // value; a fresh/existing asset defaults every class to `hot`.
  tiers: z
    .record(storageByteClassSchema, storageTierSchema)
    .describe(
      'Physical storage tier (`hot` | `archive`) per byte class (source, ' +
        'renditions, packaged, subtitles, thumbnails). Orthogonal to lifecycle ' +
        '`status`; `archive` is a byte location, never the `archived` status ' +
        '(ADR-019 D1/D3/D6). Defaults to every class `hot`.'
    ),
  // In-flight rehydrate indicator (ADR-019 D4). Empty when no restore is running.
  rehydrating: z
    .array(rehydrateStateSchema)
    .describe(
      'Byte classes with an archive->hot restore currently in flight, each with ' +
        'its started-at timestamp. Empty when nothing is rehydrating (ADR-019 D4). ' +
        'Representation only — this API does not execute the restore.'
    )
});

// `customProfile` is REMOVED from the API (issue #1022). It used to accept a
// full `outputs` ladder (label/width/height/videoBitrateBps/audioBitrateBps/
// format, 1-16 renditions), validate every field, and then submit only its
// `name` — so every encoding setting a caller supplied was silently discarded.
//
// Contract that makes an inline ladder impossible (fetched 2026-10-05 from
// github.com/svt/encore, the upstream transcoding service this API submits to —
// the same project cited by src/pipeline/encore-client.ts:33-36):
//   - `encore-common/.../model/EncoreJob.kt:52,58,66,74,180` — the job document
//     is `profile: String` + `profileParams: Map<String, Any?>` + outputFolder +
//     baseName + inputs. No `outputs` / inline-profile field exists.
//   - `encore-common/.../service/profile/ProfileService.kt` —
//     `getProfile(job: EncoreJob)` resolves `profiles[job.profile]` out of the
//     server-side profile index and throws "Could not find location for profile
//     ${job.profile}!" otherwise.
// A ladder is therefore expressed by REGISTERING a profile (POST
// /api/v1/profiles — src/routes/profiles.ts:209-234, stored in the per-tenant
// profile store the transcoding instances load via GET
// /api/v1/profiles/index.yml) and naming it in `profile`.
//
// The field is kept in the schema purely to REJECT it with that explanation: if
// it were simply dropped, Zod would strip the unknown key and a caller's ladder
// would still vanish silently — the exact failure mode #1022 is about.
const REMOVED_CUSTOM_PROFILE_MESSAGE =
  'customProfile was removed: an encoding ladder cannot be supplied inline — the transcoding service resolves a profile by NAME only. Register the ladder as a profile (POST /api/v1/profiles) and pass its name as `profile`.';

const removedCustomProfileSchema = z
  .undefined({ invalid_type_error: REMOVED_CUSTOM_PROFILE_MESSAGE })
  .describe(
    'REMOVED (issue #1022). Supplying this field is rejected with a 400. An encoding ladder ' +
      'cannot be submitted inline: the transcoding service resolves a profile by NAME against ' +
      'its own profile index, so an inline `outputs` array could never reach the encoder — it ' +
      'used to be validated and then discarded. Register the ladder as a profile ' +
      '(POST /api/v1/profiles) and pass its name as `profile`.'
  );

// profileParams (issue #287): a flat string map forwarded verbatim into the
// Encore job document's `profileParams` object, which Encore evaluates as SpEL
// expression properties within the named server-side profile (e.g. crf, preset,
// height, keyframes for `x264-crf-parametrized`). Verified against the SVT
// Encore EncoreJob model — `profileParams: Map<String, Any?>` defaulting to
// `{}` (github.com/svt/encore, encore-common/.../model/EncoreJob.kt). We
// constrain our contract to string values: Encore accepts them with no coercion
// and each value lands as a single token in the ffmpeg argument list (no new
// injection surface). Values omitted -> unchanged default output.
const profileParamsSchema = z.record(z.string(), z.string());

// Burn-in caption source (issue #388, ADR-014 D2; styling contract hardened by
// issue #390). Optional + additive: absent => no burn-in, today's transcodes
// unchanged. `source` is a discriminated union on `type`. Format gating (srt/vtt
// only, ttml rejected) and objectKey resolution happen in the handler
// (resolveBurnInSource) so the not-ready/not-found/unsupported cases map to
// descriptive 4xx responses rather than opaque schema errors.
//
// STYLING CONTRACT (issue #390): the default on-screen appearance is WHATEVER THE
// SIDECAR CARRIES — a vtt sidecar's cue settings convey position/styling; an srt
// sidecar conveys none, so the burn-in renderer's defaults apply. `forceStyle` is
// an OPTIONAL, EXPLICIT, VALIDATED override — NOT a free-form ffmpeg filter
// string. It is a comma-separated list of `Key=Value` libass style directives
// where every Key is allowlisted (validateForceStyle / BURN_IN_ALLOWED_STYLE_KEYS
// in ../pipeline/burn-in.ts) and every Value uses a strict safe charset. Any value
// containing quotes, commas (outside the separator), colons, semicolons,
// backslashes or newlines — i.e. anything that could escape `force_style='...'`
// and inject filtergraph content — is REJECTED with a 422 (see the handler). The
// schema bounds length; the exact allowlist/charset check runs in the handler so
// the rejection carries a specific, actionable message.
const burnInSchema = z.object({
  source: z
    .discriminatedUnion('type', [
      z.object({ type: z.literal('sidecarKey'), objectKey: z.string().min(1).max(1024) }),
      z.object({ type: z.literal('subtitleTrack'), trackId: z.string().min(1) })
    ])
    .describe(
      'Caption source, resolved to one workspace-local sidecar object key. Burn-in supports srt and vtt only; a ttml source (or track) is rejected with 422 (ADR-014 D4).'
    ),
  forceStyle: z
    .string()
    .max(BURN_IN_FORCE_STYLE_MAX_LENGTH)
    .optional()
    .describe(
      "Optional styling/positioning override. Default styling is whatever the sidecar carries (vtt cue settings convey position/styling; srt conveys none, so the renderer defaults apply). This is NOT a free-form ffmpeg filter string: it is a comma-separated list of 'Key=Value' libass style directives drawn from an allowlist (FontName, FontSize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, Outline, Shadow, Spacing, Alignment, MarginL, MarginR, MarginV, BorderStyle). Positioning is expressed via Alignment (numpad 1-9) and MarginV. Values may only use letters, digits and the limited set '&#.+%- '; any quote, comma (outside the separator), colon, semicolon, backslash or newline is rejected with 422. Example: \"FontName=Sans,FontSize=24,Alignment=2,MarginV=40\"."
    )
});

const transcodeBodySchema = z.object({
  // Name of a profile registered in the profile store (GET /api/v1/profiles).
  // An unknown name is rejected with a 400 BEFORE submission (issue #1022) so a
  // typo surfaces here rather than as a dropped job on the transcoding side.
  // Omitted -> DEFAULT_PROFILE_NAME.
  profile: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Name of a profile registered on this deployment (list them with GET /api/v1/profiles). ' +
        'The encoding ladder lives in the profile; the transcoding service resolves this name ' +
        'against the profile index it loads. A name this deployment does not hold is rejected ' +
        'with a 400 `unknown_profile` at submit time rather than failing later as a dropped ' +
        'job (issue #1022). Omitted: the deployment default profile is used, and the job ' +
        'record reports whichever profile was actually submitted.'
    ),
  customProfile: removedCustomProfileSchema,
  profileParams: profileParamsSchema.optional(),
  burnIn: burnInSchema.optional()
});

const transcodeAcceptedSchema = z.object({
  jobId: z.string(),
  encoreJobId: z.string(),
  // Non-fatal notice (issue #394). Present ONLY when profileParams validation
  // could not be performed because the profile YAML was unresolvable — either
  // the profile store was unreachable, or no profile was named and the default
  // profile is not in the store (a CALLER-NAMED profile missing from a reachable
  // store is now a 400, not a warning — issue #1022). The request was still
  // accepted (202) and the profileParams keys were forwarded to Encore
  // UNCHECKED. Absent when the keys were validated against the profile's
  // declared params, or when the request carried no profileParams at all.
  warning: z
    .object({
      code: z
        .literal('profile_params_unvalidated')
        .describe('Stable machine-readable warning code.'),
      message: z
        .string()
        .describe('Human-readable explanation naming the profile and the unvalidated keys.'),
      profile: z
        .string()
        .describe('The profile name whose declared params could not be resolved.'),
      unvalidatedKeys: z
        .array(z.string())
        .describe('The profileParams keys that were forwarded to Encore without validation.')
    })
    .describe(
      'Present only when profileParams validation could not be performed because the ' +
        'profile YAML was unresolvable (the profile store was unreachable, or no profile ' +
        'was named and the default profile is not in the store). A caller-named profile ' +
        'that a reachable store does not hold is rejected with a 400 instead. The request ' +
        'was still accepted and the keys were forwarded to Encore unchecked.'
    )
    .optional()
});

// Free-form, operator-defined metadata (issue #12). Values must be
// JSON-serializable; the object is otherwise opaque to the API.
const metadataSchema = z.record(z.unknown());

// First-class tags (issue #11). Each tag is a non-empty, bounded string; the
// repository deduplicates the list (first-seen order preserved).
const tagSchema = z.string().min(1).max(128);
const tagsSchema = z.array(tagSchema).max(128);

// Acting principal recorded as a tag's `addedBy` (issue #1360, identity source
// widened in #1362).
//
// CONTRACT: `getActingPrincipal(request): ActingPrincipal` with
// `{ id: string | null; source: ActingPrincipalSource; name: string | null }`
// (src/auth/principal.ts) — the SAME single helper `createdByFrom` below uses,
// so "who acted on this request" has exactly one answer per request:
//   - a TRUSTED service caller's forwarded `X-User-Id` is honoured (source
//     'user-id-header'), so the end user the caller acts for is the actor;
//   - a DIRECT end-user caller's header was deleted at the trust boundary
//     (registerPrincipal's onRequest hook), so its OWN authenticated principal
//     is recorded ('operator') and the header cannot be spoofed;
//   - an INVALID header value falls back to the authenticated principal rather
//     than failing the write — provenance is a side record, never a 4xx.
//
// Returns null only when no principal is resolvable on the path at all (e.g. an
// internal write, or an app assembled without the principal hook), which stores
// `addedBy: null` — the same "unknown actor" value a pre-#1360 tag reads as.
// `ActingPrincipal.name` is deliberately NOT recorded here: `addedBy` is a
// single actor STRING (`TagProvenance.addedBy`, src/data/asset-repo.ts), and a
// display label is not an identity.
function tagActorFrom(request: ActingPrincipalRequest): string | null {
  return getActingPrincipal(request).id;
}

// Per-tag provenance on the READ contract (issue #1362).
//
// `tags: string[]` (issue #11) is UNCHANGED and stays the sole source of truth
// for membership; this is a parallel array that annotates it with who attached
// each tag and when. One entry per current tag, in the SAME order as `tags`, so
// a client can zip the two or index this array directly.
//
// CONTRACT: `TagProvenance` = `{ addedBy: string | null; addedAt: string | null }`
// and the read helper `tagProvenanceFor(asset)` — src/data/asset-repo.ts —
// persisted at `descriptive.tagProvenance` (`TagProvenanceSchema`,
// src/data/asset-document.ts, whose members are `z.string().nullable()`).
// Both members are nullable because "unknown" is a real, expected state, not an
// error: a tag attached before provenance existed, or on a write path with no
// resolvable principal, reads `null` rather than a fabricated actor or time.
const tagInfoSchema = z
  .array(
    z.object({
      tag: z
        .string()
        .describe('The tag this entry describes — one of the values in `tags`.'),
      addedBy: z
        .string()
        .nullable()
        .describe(
          'Identifier of the principal that attached the tag: the end-user id a ' +
            'trusted service caller forwarded in `X-User-Id`, or the deployment ' +
            'principal that authenticated the request. `null` when it is not ' +
            'known — a tag that predates per-tag provenance, or one attached on a ' +
            'path with no resolvable principal. Example: `"u-42"`.'
        ),
      addedAt: z
        .string()
        .nullable()
        .describe(
          'RFC 3339 timestamp of when the tag was attached. `null` when it is ' +
            'not known; no timestamp is ever backfilled for a tag that predates ' +
            'per-tag provenance. Example: `"2026-06-01T09:30:00.000Z"`.'
        )
    })
  )
  .describe(
    'Who attached each of the asset\'s tags, and when — one entry per value in ' +
      '`tags`, in the same order. Read-only and derived: `tags` remains the sole ' +
      'source of truth for membership and is unchanged by this field. Absent ' +
      'exactly when `tags` is absent. Re-adding a tag that is already present ' +
      'does not change its entry. Example: ' +
      '`[{"tag":"news","addedBy":"u-42","addedAt":"2026-06-01T09:30:00.000Z"},' +
      '{"tag":"archive","addedBy":null,"addedAt":null}]`.'
  );

// The read-contract shape of one `tagInfo` entry (issue #1362), inferred from
// the published schema above so the projection below cannot drift from it.
type TagInfoEntry = z.infer<typeof tagInfoSchema>[number];

// Project `tagInfo` for an asset about to be serialized (issue #1362). PURE: no
// I/O, no mutation — it only reads `tags` + `tagProvenance` off the asset.
//
// Mirrors `tags` exactly: `undefined` (member omitted) when the asset carries no
// `tags` at all, otherwise one entry per tag in `tags` order. The per-tag values
// come from `tagProvenanceFor` (src/data/asset-repo.ts), which already answers
// `{ addedBy: null, addedAt: null }` for a tag with no stored entry — that is
// what makes a legacy asset read cleanly with no data migration.
function tagInfoFor(asset: Pick<Asset, 'tags' | 'tagProvenance'>): TagInfoEntry[] | undefined {
  if (asset.tags === undefined) {
    return undefined;
  }
  const provenance = tagProvenanceFor(asset);
  return asset.tags.map((tag) => ({
    tag,
    addedBy: provenance[tag].addedBy,
    addedAt: provenance[tag].addedAt
  }));
}

// Documented request headers for the tag-attaching endpoint (issue #1362), so
// the forwarded-identity header a trusted back-end-for-frontend sends is part of
// the PUBLISHED contract (it reaches the generated spec as a `header` parameter
// via `schema.headers` -> @fastify/swagger `resolveCommonParams`, not by hand
// editing openapi.json).
//
// CONTRACT: `USER_ID_HEADER` = 'x-user-id' and the trust rule in
// `getActingPrincipal` / `registerPrincipal` (src/auth/principal.ts). The key is
// the LOWERCASE header name because that is how Node and Fastify present
// `request.headers`, and HTTP header names are case-insensitive — a caller may
// send `X-User-Id`.
//
// `.passthrough()` is LOAD-BEARING, not stylistic: Fastify assigns the
// validator's output back over the request part it validated
// (`if (ret && ret.value) request[paramName] = ret.value`,
// node_modules/fastify/lib/validation.js), and the zod validator compiler
// returns `{ value: result.data }` (fastify-type-provider-zod). A default
// stripping `z.object` would therefore replace `request.headers` with ONLY the
// declared key, and the handler (plus the auth preHandler that runs after
// validation) would no longer see `authorization`, `x-jwt`, `x-user-name` or
// `x-stack-name`. Passthrough keeps every header verbatim.
//
// Every member is OPTIONAL and unconstrained beyond "a string", deliberately:
// `getActingPrincipal` documents that an invalid identity header is IGNORED and
// never a 400, and validating it here would turn that into a rejected tag write.
const tagWriteHeadersSchema = z
  .object({
    [USER_ID_HEADER]: z
      .string()
      .optional()
      .describe(
        'End-user identity a TRUSTED fronting service (e.g. a ' +
          'back-end-for-frontend) asserts on behalf of the person acting, ' +
          'recorded as `tagInfo[].addedBy` for every tag this request attaches. ' +
          'Honoured only when the deployment declares its fronting layer trusted ' +
          '(`OVC_TRUST_ROLE_HEADER=true`); a direct caller\'s value is stripped at the ' +
          'trust boundary and the authenticated deployment principal is recorded ' +
          'instead. An absent, or invalid, value is ignored rather than ' +
          'rejected — it never fails the tag write. Example: `u-42`.'
      )
  })
  .passthrough();

// Documented request headers for the asset-CREATING endpoints (issue #1371), so
// the identity a trusted back-end-for-frontend forwards — and therefore what
// ends up in the immutable `createdBy` of the new asset — is part of the
// PUBLISHED contract rather than lore. Like `tagWriteHeadersSchema` above it
// reaches the generated spec as `header` parameters via `schema.headers` ->
// @fastify/swagger `resolveCommonParams`; openapi.json is never hand-edited.
//
// CONTRACT: `USER_ID_HEADER` = 'x-user-id' and `USER_NAME_HEADER` =
// 'x-user-name' with `USER_NAME_MAX_LENGTH` (src/auth/principal.ts), and the
// trust rule in `getActingPrincipal` / `registerPrincipal` that decides whether
// either is honoured. Lowercase keys, `.passthrough()`, and every member
// optional-and-unconstrained for exactly the reasons set out on
// `tagWriteHeadersSchema` — in particular that an invalid identity header is
// documented as IGNORED, never a 400, so validating it here would turn a
// documented no-op into a rejected create.
const creatorHeadersSchema = z
  .object({
    [USER_ID_HEADER]: z
      .string()
      .optional()
      .describe(
        'End-user identity a TRUSTED fronting service (e.g. a ' +
          'back-end-for-frontend) asserts on behalf of the person acting, ' +
          'recorded as the immutable `createdBy.id` of the asset this request ' +
          'creates. Honoured only when the deployment declares its fronting ' +
          'layer trusted (`OVC_TRUST_ROLE_HEADER=true`); a direct caller\'s ' +
          'value is stripped at the trust boundary and the authenticated ' +
          'deployment principal is recorded instead, so this header cannot be ' +
          'used to attribute an asset to someone else. An absent, or invalid, ' +
          'value is ignored rather than rejected — it never fails the create, ' +
          'it only leaves `createdBy` reading `null`. Example: `u-42`.'
      ),
    [USER_NAME_HEADER]: z
      .string()
      .optional()
      .describe(
        'OPTIONAL display name for the `X-User-Id` above, recorded as ' +
          '`createdBy.name` on the created asset. Decoration only: it is never ' +
          'an identity, never compared, never used for authorisation, and never ' +
          'matched by the `?createdBy=` search filter — `createdBy.id` alone ' +
          'answers who created an asset. Honoured ONLY alongside a valid, ' +
          'trusted `X-User-Id`; on its own, or from an untrusted caller, it is ' +
          'dropped. An absent, over-long (>256 characters) or control-character ' +
          'value is ignored rather than rejected, and the `name` key is then ' +
          'simply absent from `createdBy`. Spaces and commas are allowed — real ' +
          'names contain them. Example: `Alice Example`.'
      )
  })
  .passthrough();

// Creator recorded on an asset at creation time (issue #1369).
//
// CONTRACT: `getActingPrincipal(request): ActingPrincipal` with
// `{ id: string | null; source: ActingPrincipalSource; name: string | null }`
// (src/auth/principal.ts). It is the single place the trust rule lives:
//   - a TRUSTED service caller's `X-User-Id` / `X-User-Name` are honoured
//     (source 'user-id-header'), so the end user the caller acts for is
//     recorded;
//   - a DIRECT end-user caller's headers were deleted at the trust boundary
//     (registerPrincipal's onRequest hook), so its OWN authenticated principal
//     is recorded instead and the headers cannot be spoofed;
//   - `id: null` (no principal resolvable on the path at all) records NO
//     creator — `null`, the same value a pre-#1369 asset reads as — rather than
//     a fabricated one.
// `name` is attached only when the helper returned one, so "no display name" is
// an absent key rather than an empty string.
function createdByFrom(request: ActingPrincipalRequest): CreatedBy | null {
  const acting = getActingPrincipal(request);
  if (acting.id === null) {
    return null;
  }
  return acting.name !== null ? { id: acting.id, name: acting.name } : { id: acting.id };
}

// Creator on the read contract (issue #1369): `{ id, name? } | null`.
//
// CONTRACT: `CreatedBy` (src/data/asset-repo.ts) persisted at
// `administrative.createdBy` (`CreatedBySchema`, src/data/asset-document.ts).
// `.default(null)` is what makes a LEGACY asset read cleanly: a document written
// before #1369 carries no creator, `fromAssetDocument` maps that to `null`, and
// any asset projection that never set the field at all is serialized as `null`
// too — so the member is always present on the wire and never fails a read.
const createdBySchema = z
  .object({
    id: z.string().describe(
      'Identifier of the principal that created the asset: the end-user id a ' +
        'trusted service caller forwarded, or the deployment principal that ' +
        'authenticated the create request.'
    ),
    name: z
      .string()
      .optional()
      .describe(
        'Display name of that principal, as supplied at creation time. ' +
          'Decoration only — never an identity — and omitted when no name was ' +
          'supplied or the supplied one was not trustworthy.'
      )
  })
  .nullable()
  .default(null)
  .describe(
    'Who created the asset, captured once at creation time alongside ' +
      '`createdAt`. `null` means no creator was recorded, which on its own ' +
      'does NOT mean the asset was created anonymously. Three cases read ' +
      '`null`: an asset created before this field existed; an asset created on ' +
      'a path with no resolvable principal; and an asset created through an ' +
      'asset-creating path that does not record a creator yet. The ' +
      'request-bound creation paths record one: `POST /api/v1/assets` and ' +
      'ingest by URL (`POST /api/v1/assets/ingest-url`, both the OSC-managed ' +
      'and the external-backend source). Watch-folder ingest records `null` by ' +
      'design — it runs with no calling principal and its configuration names ' +
      'no owning service principal, so there is nothing honest to record. The ' +
      'child assets created by `POST /api/v1/assets/{id}/clip` and `POST ' +
      '/api/v1/assets/{id}/export`, and the compatibility encode route (`POST ' +
      '/api/v1/encore/encoreJobs`), still create assets with `createdBy: null` ' +
      'even for an authenticated caller, so do not read `null` as "legacy" or ' +
      'as "no principal was available". IMMUTABLE: the value is the asset\'s ' +
      'CREATOR and never the last writer — a `createdBy` member sent in a ' +
      '`PATCH /api/v1/assets/{id}` body is IGNORED (silently stripped by the ' +
      'request body schema, never a 4xx), and finishing an upload against an ' +
      'existing asset (`POST /api/v1/assets/{id}/multipart/{uploadId}/' +
      'complete`, `POST /api/v1/assets/{id}/upload-complete`) likewise leaves ' +
      'it untouched, so the principal that created the asset and initiated the ' +
      'upload stays recorded even when a different principal completes it.'
  );

// Media ID is deliberately NOT a member of this schema (ADR-028 D7, issue
// #1366). This is a plain `z.object`, so Zod STRIPS unknown keys: a client that
// sends `mediaId` has it removed here, and `CreateAssetInput`
// (src/data/asset-repo.ts) carries no such field for it to land in. The
// published contract agrees — `openapi.json` -> `paths./api/v1/assets/.post
// .requestBody.content.application/json.schema` is `additionalProperties:
// false` with no `mediaId` property.
const createSchema = z.object({
  name: z.string().min(1).max(256),
  // Optional caller-supplied slug (issue #131). Bounded; the repository
  // normalizes it and appends a numeric suffix on collision. When omitted a
  // unique human-readable slug is generated server-side.
  slug: z.string().min(1).max(256).optional(),
  description: z.string().max(2048).optional(),
  parentId: z.string().min(1).optional(),
  objectKey: z.string().min(1).max(1024).optional(),
  metadata: metadataSchema.optional(),
  tags: tagsSchema.optional()
});

// PATCH: all fields optional; at least one is required. `status` is checked
// against the state machine in the repository layer. `mediaId` is absent for the
// same reason it is absent from `createSchema` (ADR-028 D7, issue #1366): it is
// system-minted provenance under `administrative`, never editorial content, so
// a supplied value is stripped by this plain `z.object` and `UpdateAssetInput`
// has no field for it — exactly how `externalIdentifiers` is kept out. `metadata` here is
// SHALLOW-MERGED into the asset's existing metadata (issue #12) — to replace
// the whole object use PUT /:id/metadata instead.
//
// `createdBy` (issue #1369) is absent for the SAME reason, and the documented
// choice between the two options the issue allows is IGNORE, not refuse: a
// supplied `createdBy` is silently stripped here (no 4xx), `UpdateAssetInput`
// has no member for it to land in, and both repository tiers re-assert the
// stored value from the existing asset on every patch — so the response carries
// the unchanged creator. The choice is published on the field itself
// (`createdBySchema.describe(...)` above), which is what a caller reads, and it
// matches how every other immutable system-owned field on this route behaves
// (`mediaId`, `stackName`, `createdAt`) rather than making one of them a 400.
const updateSchema = z
  .object({
    name: z.string().min(1).max(256).optional(),
    description: z.string().max(2048).optional(),
    objectKey: z.string().min(1).max(1024).optional(),
    status: statusSchema.optional(),
    metadata: metadataSchema.optional(),
    // First-class tags (issue #11). On PATCH this REPLACES the tag list wholesale.
    tags: tagsSchema.optional()
  })
  .refine((b) => Object.keys(b).length > 0, { message: 'no updatable fields provided' });

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  status: statusSchema.optional(),
  parentId: z.string().min(1).optional(),
  // Inclusive created-at range (issue #833). Same grammar and same match
  // semantics as `GET /api/v1/search/?from=&to=` — both import the one
  // definition in data/created-range.ts. Applied to the whole result set before
  // `limit`/`offset`, so it narrows `total` and every page.
  from: CreatedFromSchema.optional(),
  to: CreatedToSchema.optional()
});

// TAMS-addressed lookup query params (issue #175, sub-task of #116; contract
// ADR-010 / #174). The v1 addressing surface has exactly two modes, both keyed
// on a TAMS flow id:
//   (1) flowId            -> `?tamsFlowId=<uuid>`
//   (2) flowId + timerange -> `?tamsFlowId=<uuid>&tamsTimerange=<tai>`
// No other v1 modes (source-id / segment-ref / bare-timerange are deferred).
// The two field schemas are REUSED from asset-document.ts (TamsFlowIdSchema is a
// UUID; TamsTimerangeSchema is the ADR-008 TAI grammar) so this route's accepted
// grammar is identical to the persisted grammar — no regex is re-declared here.
// A malformed value fails validation at the boundary and Fastify returns 400,
// which satisfies the contract's "malformed param -> 400" case.
//
// WIRE NAMES vs CONTRACT NAMES: the wire params are `tamsFlowId` / `tamsTimerange`
// (the `tams`-prefixed names that match the #168 search-index fields and the
// OpenAPI surface in #176). The ADR-010 contract (`tams-query-contract.ts`)
// names the same values `flowId` / `timerange`. The handler maps wire -> contract
// before calling `resolveTamsQueryMode`, so the contract stays authoritative for
// mode selection and the error taxonomy while the public wire surface keeps its
// `tams`-prefixed names. (Unifying the two spellings would require editing either
// this route's test or the merged #174 contract test — deferred, see PR note.)
const tamsLookupQuerySchema = z.object({
  tamsFlowId: TamsFlowIdSchema.describe(
    'TAMS flow id (UUID) to resolve. Addressing mode (1): supplying only ' +
      'tamsFlowId resolves the ready asset carrying this flow. Required.'
  ),
  tamsTimerange: TamsTimerangeSchema.optional().describe(
    'TAMS TAI timerange (ADR-008 grammar, e.g. [0:0_10:0)). Addressing mode ' +
      '(2): supplying tamsFlowId + tamsTimerange additionally requires an exact ' +
      'stored-timerange match. Optional.'
  )
});

// External-identifier resolver path params (issue #576, ADR-019). The lookup key
// is the `{ namespace, id }` pair modelled by #575 and persisted under
// `administrative.externalIdentifiers[]` (asset-document.ts). Both components are
// REQUIRED and non-empty, matching the persisted `ExternalIdentifierSchema`
// grammar (`namespace`/`id` are each `z.string().min(1)`), so the resolver's
// accepted grammar is 1:1 with the stored grammar. An empty component is
// rejected at the boundary with 400 before the handler runs. `id` is an opaque
// upstream foreign key (UUID / numeric / slug), so it stays a free-form string.
const externalIdParamsSchema = z.object({
  namespace: z
    .string()
    .min(1)
    .describe(
      'Upstream system-of-record label the external id belongs to (e.g. ' +
        '`ingest-mam`, `rights-registry`). Required, non-empty.'
    ),
  id: z
    .string()
    .min(1)
    .describe(
      'Opaque foreign-key value in that system (UUID / numeric id / slug). ' +
        'Required, non-empty.'
    )
});

// Media ID resolver path param (ADR-028 §6.6, issue #1368). Kept a plain
// non-empty string rather than a `.regex(MEDIA_ID_PATTERN)`: the accepted wire
// grammar is DELIBERATELY wider than the canonical stored form — case-insensitive
// and hyphen-optional (ADR-028 §3.4) — so validation happens AFTER
// `normaliseMediaId` in the handler, which is what lets `a7kd000001` be accepted
// and `A7KD-000001` be what is matched. A pattern here would reject exactly the
// inputs the contract promises to accept. The 400 for a genuinely malformed
// value is raised by the handler with the `invalid_media_id` code.
//
// MAX LENGTH is a cheap denial-of-service bound, not a format rule: the
// canonical form is 11 characters today and widens one character per decade of
// asset volume (ADR-028 §3.3), so 64 leaves room for any real identifier while
// refusing a megabyte of path.
const mediaIdParamsSchema = z.object({
  mediaId: z
    .string()
    .min(1)
    .max(64)
    .describe(
      'Media ID of the asset: `<CODE>-<NUMBER>` (e.g. `A7KD-000001`). ' +
        'Case-insensitive, and the hyphen may be omitted (`a7kd000001`); the ' +
        'code half also folds the Crockford homoglyphs `I`/`L` to `1` and `O` ' +
        'to `0`. Required, non-empty.'
    )
});

// Attach-external-id request body (issue #577, ADR-019). The `{ namespace, id }`
// pair is the same grammar as the persisted ExternalIdentifierSchema
// (asset-document.ts): both components REQUIRED and non-empty, so the accepted
// grammar is 1:1 with what is stored and with the resolver's params grammar. The
// bounds mirror a conservative upstream key/namespace length; an empty component
// is rejected at the boundary with 400 before the handler runs.
const attachExternalIdBodySchema = z.object({
  namespace: z
    .string()
    .min(1)
    .max(256)
    .describe(
      'Upstream system-of-record label the external id belongs to (e.g. ' +
        '`ingest-mam`, `rights-registry`). Required, non-empty.'
    ),
  id: z
    .string()
    .min(1)
    .max(1024)
    .describe(
      'Opaque foreign-key value in that system (UUID / numeric id / slug). ' +
        'Required, non-empty.'
    )
});

// Waveform index read contract (issue #1388).
//
// A PROJECTION of the stored index object (`WaveformIndex` /
// `WaveformStreamIndexEntry`, src/pipeline/osc-waveform.ts:329-359), not a
// re-declaration: every field below is copied straight off the stored entry, so
// the wire contract cannot claim a tuple the generator never wrote.
//
// What is deliberately NOT on the wire: `tiers[].objectKey`. The bucket layout
// (`waveform/<assetId>/stream-<i>/f<tier>.json`) is internal and workspace-
// prefixed by WorkspaceStorage; a client follows `tiers[].url` — the payload
// route below — exactly as it follows `/:id/thumbnails/:index`.
const waveformTierSchema = z.object({
  // One of f1/f4/f16/f64/f256 (WAVEFORM_TIERS), in f1 buckets per output bucket.
  tier: z.number().int(),
  // Number of buckets in this tier's payload.
  bucketCount: z.number().int(),
  // Where to GET the binary payload for this (stream, tier).
  url: z.string()
});

const waveformStreamSchema = z.object({
  // The PROBED tuple, copied off TechnicalMetadata.audioTracks[]
  // (AudioTrack, src/data/asset-repo.ts:344-349) by the generator.
  index: z.number().int(),
  codec: z.string(),
  channels: z.number().int(),
  sampleRateHz: z.number().int(),
  // Only present when the probe reported a channel layout — AudioTrack carries
  // no layout field and it is never derived from `channels`.
  channelLayout: z.string().optional(),
  // The exact frame rational the buckets are built on ("30000/1001" stays
  // exact); 25/1 for an audio-only asset (AUDIO_ONLY_FRAME_RATIONAL).
  frameRational: z.object({ num: z.number().int(), den: z.number().int() }),
  // Decode rate actually used, and how many PCM samples make one f1 bucket.
  analysisRateHz: z.number().int(),
  samplesPerFrame: z.number().int(),
  generatedAt: z.string(),
  tiers: z.array(waveformTierSchema)
});

// The index itself. `streams: []` is the EMPTY index, and it is a 200, not an
// error (issue #1388): an asset with no audio, a deployment with
// WAVEFORM_ENABLED unset, and an asset probed before the step existed all look
// the same to a reader — the index object is simply absent (waveform.ts,
// "FLAG OFF => ... no index object is written").
const waveformIndexSchema = z.object({
  assetId: z.string(),
  streams: z.array(waveformStreamSchema)
});

// 409 response envelope for a per-namespace external-id uniqueness conflict
// (issue #577). Machine-readable: `reason` is the stable `external_id_conflict`
// code and `conflictingAssetId` names the asset already carrying the pair so the
// caller can resolve the collision. Only returned in enforced mode.
const externalIdConflictSchema = z.object({
  error: z.literal('external_id_conflict'),
  message: z.string().optional(),
  reason: z.literal('external_id_conflict'),
  namespace: z.string(),
  externalId: z.string(),
  conflictingAssetId: z.string()
});

const errorSchema = z.object({ error: z.string(), message: z.string().optional() });

// Machine-readable body for a 504 when a required stack dependency (queue/
// Valkey, Encore, storage) is unreachable or times out on the transcode path
// (issue #616). Names the failing dependency and its endpoint so a caller can
// branch on `dependency` without string-matching the message.
const dependencyUnreachableSchema = z.object({
  error: z.literal('dependency_unreachable'),
  dependency: z.enum(['queue', 'encore', 'storage']),
  endpoint: z.string(),
  message: z.string()
});

// Machine-readable body for a 429 when the operator-configured job-throughput
// cap is exceeded on the transcode submit path (issue #580). Names the configured
// ceiling and observed outstanding-job count so a caller can back off and retry.
const jobThroughputCapSchema = z.object({
  error: z.literal('job_throughput_cap_exceeded'),
  cap: z.number(),
  outstanding: z.number(),
  message: z.string()
});

// Explicit delete-lock (ADR-020 decision 3, issue #568) as surfaced on the API.
// Field names/types mirror ADR-020 exactly: locked, reason?, lockedAt, lockedBy?.
const deleteLockSchema = z.object({
  locked: z.boolean(),
  reason: z.string().optional(),
  lockedAt: z.string(),
  lockedBy: z.string().optional()
});

// The shared blocked-delete envelope (ADR-020 decision 1, issue #568). EXTENDS
// the existing `{ error, message? }` shape rather than diverging: adds the
// required `reason` enum and the required `blockedBy` object. For the explicit
// -lock case `reason` is `delete_protected` and both id arrays are empty (the
// block is intrinsic to the document, not a foreign reference). The other two
// reason members are reserved by ADR-020 for sibling sub-issues (OUT OF SCOPE
// here) but declared so the response schema is the single shared contract.
const deleteBlockedSchema = z.object({
  error: z.literal('delete_blocked'),
  message: z.string().optional(),
  reason: z.enum(['referenced_by_job', 'member_of_collection', 'delete_protected']),
  blockedBy: z.object({
    jobIds: z.array(z.string()),
    collectionIds: z.array(z.string())
  })
});

// Delivery URL response (issue #14). Closes the pipeline loop: a client asks for
// playback/download URLs for an asset and gets back whatever delivery surface is
// available — packaged HLS/DASH manifests (preferred) and/or a presigned source
// download. `expiresAt` is the ISO instant the presigned URLs stop working; for
// already-public manifest URLs it bounds the advertised validity window.
const deliveryUrlsSchema = z.object({
  hls: z.string().optional(),
  dash: z.string().optional(),
  source: z.string().optional()
});

// Deterministic-resolution metadata (issue #506). When public delivery is not
// configured (so no fully-resolvable playback URL can be advertised), the
// response still carries enough of the persisted packaged-output location
// (issue #502) for a client to locate the master manifest objects itself
// against its own object-store access. All fields are optional/additive: a
// pre-#502 asset (no persisted `packagedOutput`) simply omits them.
//
// `missingConfiguration` / `reason` (issue #860) name WHICH configuration is
// absent, so `not_configured` is actionable rather than merely negative. Before
// #860 an unconfigured `public`-mode deployment silently advertised authorized
// proxy URLs instead, which concealed the missing setting entirely (an operator
// copied a manifest URL out of the API and got a bare 401 with nothing saying
// why). Both fields are optional: a caller that only keys off `status` is
// unaffected.
const deliveryResolutionSchema = z.object({
  packagedBucket: z.string().optional(),
  packagedPrefix: z.string().optional(),
  masterHlsKey: z.string().optional(),
  masterDashKey: z.string().optional(),
  // Environment variable name(s) that would make this deployment able to
  // advertise a resolvable playback URL, most-preferred first.
  missingConfiguration: z.array(z.string()).optional(),
  // Human-readable explanation of what is unset and what setting it enables.
  reason: z.string().optional()
});

// `status` (issue #506) is the unambiguous readiness signal a consuming
// application keys off, so it never advertises an unplayable URL as ready:
//   - `ready`          — `urls` holds a fully-resolvable (absolute) playback or
//                        download URL that plays without workarounds.
//   - `not_configured` — packaged output exists but public delivery is not
//                        configured on this deployment, so no resolvable
//                        playback URL can be built. `urls.hls`/`urls.dash` are
//                        omitted; `resolution` carries the packaged prefix and
//                        master manifest keys for deterministic client-side
//                        resolution instead, plus (issue #860)
//                        `resolution.missingConfiguration` / `resolution.reason`
//                        naming the setting that would make delivery resolvable.
//                        This status is NEVER substituted by a URL from the
//                        other delivery mode: see the DELIVERY_MODE precedence
//                        block in the `/:id/delivery` handler.
//   - `failed`         — the asset's ingest/processing lifecycle ended in
//                        `failed` (`AssetStatus`, src/data/asset-repo.ts:25-29)
//                        and it never produced packaged output, so there is no
//                        playable HLS/DASH URL — only the stored source object
//                        (issue #810). `urls.hls`/`urls.dash` are always
//                        omitted; `urls.source` may still be present so a
//                        caller can fetch the raw source to diagnose or
//                        re-ingest. NEVER `ready`: a consumer that keys off
//                        `status` must not read a failed asset as playable.
// Protection signalling for a packaged, PROTECTED asset (ADR-008 §9 "Delivery
// `drm` block", issue #1266). Purely additive: the block appears only for an
// asset whose `drm.status` is `protected` on a deployment with `DRM_ENABLED=true`,
// and `urls.hls` / `urls.dash` are unchanged — the encrypted manifests sit at
// the same keys and carry their own in-manifest signalling. The block exists so
// a client can configure its key systems without parsing the manifest first.
//
// NO KEY MATERIAL (ADR-008 D4/§10, src/drm/key-provider.ts:107-109 "no HTTP
// response schema contains key material, including ... the delivery `drm`
// block"): `keyIds` are key IDENTIFIERS, there is no `key` member, and the
// schema is a closed `z.object` so the serialiser strips anything else.
//
// `system` is a registered common-encryption system id (`DrmSystemId`,
// src/types/drm.ts) — a UUID, not a product name (CLAUDE.md rule 1 /
// ADR-008 §5.3, which overrides the short names sketched in §9). Validation is
// on the shape CPIX fixes (`cpix:UUIDType`) for the same reason
// `DrmSystemIdSchema` (src/data/asset-document.ts:192) is.
const deliveryDrmSystemSchema = z.object({
  system: z.string().regex(DRM_SYSTEM_ID_PATTERN),
  // Licence service URL for this system, when one is known. Licence requests
  // never pass through this API — the player talks to the provider directly
  // (ADR-008 §9 N4), so this is an opaque pass-through value.
  licenceUrl: z.string().optional(),
  // Application certificate URL, where the system needs one. `AssetDrm` persists
  // exactly ONE, unbound to a system (src/data/asset-repo.ts:506), so it is
  // offered on each signalled entry rather than guessing a binding the asset
  // does not record; a client uses it for the system whose licence exchange
  // requires a certificate.
  certificateUrl: z.string().optional()
});

const deliveryDrmSchema = z.object({
  scheme: z.enum(PROTECTION_SCHEMES),
  systems: z.array(deliveryDrmSystemSchema),
  // Identifiers only — useful for player diagnostics (ADR-008 §9).
  keyIds: z.array(z.string())
});

const deliverySchema = z.object({
  assetId: z.string(),
  status: z.enum(['ready', 'not_configured', 'failed']),
  urls: deliveryUrlsSchema,
  resolution: deliveryResolutionSchema.optional(),
  // ADDITIVE (issue #1266). Absent — not `null`, not `{}` — whenever DRM is off
  // on this deployment or the asset is not `protected`, so a pre-#1266 client
  // and the whole clear path see a byte-identical body.
  drm: deliveryDrmSchema.optional(),
  expiresAt: z.string()
});

// `GET /api/v1/assets/:id/drm` (ADR-008 §9 "The `AssetDrm` shape of §8"): the
// persisted protection state of one asset, field for field as
// `AssetDrm` (src/data/asset-repo.ts:494-522) declares it. Enum members are the
// SHARED membership lists (src/types/drm.ts), never retyped strings, so the
// published contract cannot drift from what is persisted
// (`AssetDrmSchema`, src/data/asset-document.ts:211-233).
//
// Closed `z.object` — the same read-boundary closure routes/drm-config.ts
// applies to its config view, and the reason the no-key-material guarantee
// (ADR-008 D4) holds structurally here: there is no `key` member to populate
// and the serialiser drops anything not listed.
const assetDrmSchema = z.object({
  status: z.enum(DRM_STATUSES),
  providerId: z.string(),
  scheme: z.enum(PROTECTION_SCHEMES),
  systems: z.array(z.string()),
  keyIds: z.array(
    z.object({ trackGroup: z.enum(TRACK_TYPE_GROUPS), keyId: z.string() })
  ),
  licenceUrls: z.record(z.string(), z.string()).optional(),
  certificateUrl: z.string().optional(),
  requestedAt: z.string(),
  protectedAt: z.string().optional(),
  // Already redacted/truncated upstream (ADR-008 §10) — a provider error body
  // is never echoed verbatim.
  error: z.string().optional(),
  errorCode: z.enum(DRM_ERROR_CODES).optional(),
  packageJobId: z.string().optional()
});

// The optional per-request DRM member on POST /:id/package and POST /:id/execute
// (ADR-008 §9, issue #1266). Field for field `PipelineExecution['drm']`
// (src/data/pipeline-repo.ts:100), which is what the execution record persists
// and what the packaging step reads back (`PackagingStepRequest.drm`,
// src/pipeline/packaging.ts:500).
//
// `requested: true` is the only permitted value: absence IS "no protection
// requested", so there is exactly one representation of the clear path. The
// three optional members override the stack-level defaults (ADR-008 §5.2).
//
// REQUEST INTENT ONLY — no key material and no key identifiers (ADR-008 D4).
const drmRequestSchema = z.object({
  requested: z.literal(true),
  providerId: z.string().min(1).optional(),
  systems: z
    .array(
      z
        .string()
        .regex(DRM_SYSTEM_ID_PATTERN, 'must be a registered DRM system id (UUID)')
    )
    .optional(),
  scheme: z.enum(PROTECTION_SCHEMES).optional()
});

// Unified files view (issue #119). A DERIVED / projection read model over the
// asset's existing storage fields — it does NOT change how assets are stored.
// A `file` is a single downloadable object; its `url` is a presigned GET so a
// caller can download without MinIO credentials. `objectKey` is retained so the
// caller can correlate the presigned URL back to the underlying storage key.
// A `fileGroup` is a multi-file streaming package (HLS/DASH) addressed by a
// single manifest URL rather than a per-segment presigned URL.
const assetFileSchema = z.object({
  id: z.string(),
  type: z.enum(['source', 'rendition', 'export']),
  name: z.string(),
  format: z.string(),
  objectKey: z.string(),
  url: z.string(),
  sizeBytes: z.number().optional(),
  label: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  bitrateBps: z.number().optional(),
  codec: z.string().optional()
});

const assetFileGroupSchema = z.object({
  id: z.string(),
  type: z.enum(['hls-package', 'dash-package']),
  name: z.string(),
  manifestUrl: z.string(),
  segmentCount: z.number().optional(),
  objectKeyPrefix: z.string()
});

const assetFilesSchema = z.object({
  files: z.array(assetFileSchema),
  fileGroups: z.array(assetFileGroupSchema)
});

// Per-asset storage usage of the CURRENT output set (issue #1242). A derived
// read, like the files view above: nothing is stored, every number is measured
// against the object store at request time from the asset's own storage fields
// (`renditions[].objectKey`, the packaged prefix the stream proxy resolves).
//
// WHY: the deployment-wide total (`GET /api/v1/usage`, src/routes/usage.ts) says
// how many bytes are consumed overall but not by WHAT, so an operator deciding
// whether to re-encode an asset at a different ladder cannot see what the
// existing output set costs. This attributes the bytes to one asset.
//
// SCOPE: outputs only — the transcoded renditions and the packaged (HLS/DASH)
// object set. The ingested source object is deliberately NOT counted here: it is
// an input, it is not reproduced by a re-encode, and counting it would make
// "what does this output set cost" unanswerable from the response.
const assetStorageUsageRenditionSchema = z.object({
  // The rendition's stable ULID (asset-repo.ts Rendition.id).
  id: z.string(),
  // Rung label from the encode profile, when the rendition carries one.
  label: z.string().optional(),
  // Bucket-local object key actually measured (an `s3://bucket/key` rendition
  // key is reported here bucket-excluded, matching the /:id/files convention).
  objectKey: z.string(),
  // The bucket the object was measured in.
  bucket: z.string().optional(),
  // Size in bytes, or null when the object could not be measured: either it is
  // absent from the store (a stale rendition record) or the store could not be
  // read. Null NEVER means zero — `complete` below reports whether any are null.
  sizeBytes: z.number().nullable(),
  // Whether this rendition's bytes are included in `renditions.bytes` /
  // `totalBytes`. False for an unmeasurable object, and false for a rendition
  // whose object lives inside the measured packaged prefix (its bytes are
  // already counted in `packagedOutput.bytes`, so counting them again would
  // double the total).
  counted: z.boolean()
});

const assetStorageUsagePackagedSchema = z.object({
  // The packaged bucket the prefix was listed in.
  bucket: z.string(),
  // The packaged-output key prefix measured, with a trailing slash. This is the
  // SAME prefix the stream proxy serves objects from (resolveStreamPrefix).
  prefix: z.string(),
  // How many objects (manifests + CMAF init/media segments) sit under it.
  objectCount: z.number(),
  bytes: z.number()
});

const assetStorageUsageSchema = z.object({
  assetId: z.string(),
  // Renditions + packaged output, in bytes. Only `counted` renditions and a
  // measured packaged set contribute, so this never includes a guessed size.
  totalBytes: z.number(),
  // True when every part of the output set was measured. False when a rendition
  // object was missing/unreadable or the packaged prefix could not be listed —
  // the reported bytes are then a LOWER BOUND, not the whole output set.
  complete: z.boolean(),
  renditions: z.object({
    // How many rendition records the asset carries.
    count: z.number(),
    // How many of them contributed bytes to the total.
    countedCount: z.number(),
    bytes: z.number(),
    items: z.array(assetStorageUsageRenditionSchema)
  }),
  // Null when the asset has no packaged output at all (never packaged), and
  // null — with `complete: false` — when it has packaged output that could not
  // be measured here (no object-store connection to list the prefix with).
  packagedOutput: assetStorageUsagePackagedSchema.nullable()
});

// Thumbnail extraction request (issue #7): one or more timecodes in seconds.
const thumbnailsBodySchema = z.object({
  timecodes: z.array(z.number().min(0)).min(1).max(50)
});

const thumbnailsResultSchema = z.object({
  assetId: z.string(),
  thumbnails: z.array(z.string())
});

// Presigned thumbnail URL response (issue #800). The API hands back a
// short-lived signed GET URL for the thumbnail object instead of the image
// bytes, so a browser can render it with a plain `<img src=...>` — an <img>
// GET carries no Authorization header and therefore cannot satisfy the bearer
// gate on the byte-streaming route. `expiresAt` is the ISO instant the
// signature stops working; `expiresInSeconds` is the same window as a duration
// so a caller can schedule a refresh without clock-skew arithmetic. The
// underlying bucket stays private: only a valid, unexpired signature grants
// access.
const thumbnailUrlSchema = z.object({
  assetId: z.string(),
  index: z.number(),
  objectKey: z.string(),
  url: z.string(),
  expiresAt: z.string(),
  expiresInSeconds: z.number(),
  // Which rendition `objectKey`/`url` actually point at (issue #1304). Equal to
  // the requested `?size` when that variant was recorded for this frame, and
  // `full` when it was not — so a caller can tell a served small from a
  // fallback without a second request. Always present; `full` for every
  // request that does not pass `?size` and for every pre-#1303 asset.
  size: z.enum(['small', 'medium', 'full'])
});

// Thumbnail size selector (issue #1304). The thumbnail is still addressed by
// its ARRAY INDEX; `size` only chooses which rendition of that index's frame is
// served, so `thumbnails: string[]`, its ordering and the meaning of an index
// are all unchanged and a client that never sends `size` sees exactly the
// pre-#1304 behaviour.
export const THUMBNAIL_SIZE_PARAMS = ['small', 'medium', 'full'] as const;
export type ThumbnailSizeParam = (typeof THUMBNAIL_SIZE_PARAMS)[number];

const thumbnailSizeQuerySchema = z.object({
  size: z
    .enum(THUMBNAIL_SIZE_PARAMS)
    .default('full')
    .describe(
      'Which rendition of the thumbnail at this index to serve: `small` ' +
        '(360px wide), `medium` (1280px wide), or `full` — the unscaled ' +
        'extracted frame, and the default. Scaled renditions exist only for ' +
        'assets whose extraction ran with THUMBNAIL_MULTI_SIZE=true (issue ' +
        '#1303). When the requested size was never recorded for this frame ' +
        '(older assets, or a partial extraction) the FULL-size object is ' +
        'served instead and the response is still 200 — a missing size is ' +
        'never a 404. An unrecognised value is rejected with 400.'
    )
});

// Resolve (full-size key, requested size) to the object key to serve.
//
// CONTRACT verified: `ThumbnailSize` — src/data/asset-repo.ts:457 — is
// `{ fullObjectKey, variant: 'small' | 'medium', width, objectKey }`, carried on
// `Asset.thumbnailSizes` (src/data/asset-repo.ts:665) and persisted by
// `ThumbnailSizeSchema` (src/data/asset-document.ts:101).
//
// The lookup goes through those RECORDED entries rather than rewriting the full
// key into `thumb_<t>s_360.jpg` / `_1280.jpg`, even though that is the naming
// the extraction pipeline uses (`scaledThumbnailObjectKey`,
// src/pipeline/thumbnail.ts:148, widths from `THUMBNAIL_SIZE_VARIANTS` —
// medium 1280, small 360). Only variants whose object was CONFIRMED in storage
// are ever recorded, and the list is replaced wholesale by every extraction
// including a flag-off one (asset-repo.ts:1872, pipeline/thumbnail.ts:278), so
// a recorded entry always names a live object of the current `thumbnails`
// generation. A key reconstructed by string surgery would, for an asset
// extracted before #1303 or a frame whose scaled job failed, name an object
// that does not exist — and this route would hand the caller a signed URL that
// 404s at the object store instead of a usable image.
function resolveThumbnailSizeKey(
  asset: Asset,
  fullObjectKey: string,
  size: ThumbnailSizeParam
): { objectKey: string; size: ThumbnailSizeParam } {
  if (size === 'full') return { objectKey: fullObjectKey, size: 'full' };
  const recorded = (asset.thumbnailSizes ?? []).find(
    (variant) => variant.fullObjectKey === fullObjectKey && variant.variant === size
  );
  return recorded
    ? { objectKey: recorded.objectKey, size }
    : { objectKey: fullObjectKey, size: 'full' };
}

// Export / re-wrap request (issue #19): the target container format and an
// optional name for the new child asset. The supported formats are validated
// with a Zod enum so an unsupported container is a 400 at the boundary.
const exportBodySchema = z.object({
  targetFormat: z.enum(REWRAP_FORMATS),
  outputName: z.string().min(1).max(256).optional(),
  // Version-chain linkage (issue #118). Optional; defaults to false so existing
  // callers get today's behavior (a disconnected parentId child). When true the
  // export is additionally recorded as a version of the source asset.
  asVersion: z.boolean().optional()
});

// Deliver request (issue #1131): WHICH registered export destination the
// asset's existing source object is to be delivered to. `destination` is the
// stable id OR the human name of a registered output-role destination — the
// SAME reference form the named-destination job path accepts
// (`resolveJobDestination`, below) and the same records
// GET /api/v1/export-destinations lists (src/routes/export-destinations.ts:
// 279-288). Nothing else is accepted: this endpoint delivers bytes that already
// exist, so there is no format, profile or output-name to choose. The bound
// mirrors the destination id/name bound on the export-destinations surface
// (`z.string().min(1).max(256)`, export-destinations.ts:301).
const deliverBodySchema = z.object({
  destination: z.string().min(1).max(256)
});

// Deliver result (issue #1131). Describes the object AS VERIFIED at the
// destination after the copy: the bucket + key it was re-read at, its byte
// count and etag. `status` is a single terminal value — the endpoint answers
// 200 only when the object really landed, so a 200 can never mean "submitted"
// or "probably".
const deliverResultSchema = z.object({
  assetId: z.string(),
  status: z.literal('delivered'),
  destination: z.object({
    id: z.string(),
    name: z.string(),
    role: z.enum(['packaged', 'both'])
  }),
  bucket: z.string(),
  objectKey: z.string(),
  bytes: z.number(),
  etag: z.string(),
  deliveredAt: z.string()
});

// How each delivery failure reason (src/pipeline/asset-delivery.ts) surfaces as
// HTTP. Exhaustive by type, so a new reason cannot be added without deciding
// how it is reported — and none of them can be reported as a 200.
//   - a destination we cannot write to / verify, and an over-size source, are
//     caller-actionable 422s (the same code the #209 destination pre-flight
//     uses for an unreachable destination bucket);
//   - missing source BYTES are a 409: the asset document named an object that
//     is not in the bucket, so there was nothing to deliver;
//   - a failed copy, or a copy that did not land, is a 502 — the store is
//     downstream of us and reported (or silently produced) a failure;
//   - an unsettled delivery is a 504: we genuinely do not know the outcome, so
//     it must not be dressed up as either success or a clean failure.
const DELIVERY_FAILURE_RESPONSE: Record<
  DeliveryFailureReason,
  { status: 409 | 422 | 502 | 504; error: string }
> = {
  destination_unreachable: { status: 422, error: 'destination_unreachable' },
  source_missing: { status: 409, error: 'source_missing' },
  source_too_large: { status: 422, error: 'source_too_large' },
  copy_failed: { status: 502, error: 'delivery_failed' },
  not_landed: { status: 502, error: 'delivery_failed' },
  timeout: { status: 504, error: 'delivery_timeout' }
};

// Clip / trim request (issue #17): a time window in seconds. `endSeconds` must
// be strictly greater than `startSeconds`. Optional `outputName` names the new
// child asset.
const clipBodySchema = z
  .object({
    startSeconds: z.number().min(0),
    endSeconds: z.number().positive(),
    outputName: z.string().min(1).max(256).optional(),
    // Version-chain linkage (issue #118). Optional; defaults to false so
    // existing callers get today's behavior (a disconnected parentId child).
    // When true the clip is additionally recorded as a version of the source.
    asVersion: z.boolean().optional()
  })
  .refine((b) => b.endSeconds > b.startSeconds, {
    message: 'endSeconds must be greater than startSeconds'
  });

const transitionSchema = z.object({
  at: z.string(),
  from: statusSchema.nullable(),
  to: statusSchema,
  // Why a background settle moved the asset (issue #1085): the abandoned-upload
  // sweep and the interrupted-pull reconciler both write `uploading -> failed`,
  // and this is the only thing in the response that tells a caller which one it
  // was. Optional — user-driven transitions carry none.
  reason: z.string().optional()
});

const audioTrackSchema = z.object({
  index: z.number(),
  codec: z.string(),
  channels: z.number(),
  sampleRateHz: z.number()
});

const technicalMetadataSchema = z.object({
  codec: z.string(),
  width: z.number(),
  height: z.number(),
  durationSeconds: z.number(),
  bitrateBps: z.number(),
  containerFormat: z.string(),
  audioTracks: z.array(audioTrackSchema),
  extractedAt: z.string(),
  // Frames per second of the primary video stream (issue #1066). Clients doing
  // frame-by-frame stepping need it to convert between frames and seconds.
  // OPTIONAL: omitted for a source with no video stream, and for assets probed
  // before the extractor read the rate.
  frameRate: z
    .number()
    .optional()
    .describe(
      'Frames per second of the primary video stream, as reported by the probe. ' +
        'Omitted when the source carries no video stream or was probed before ' +
        'the frame rate was extracted.'
    ),
  // Start timecode of the source, e.g. "01:00:00:00" (issue #1066). OPTIONAL:
  // most sources carry none.
  startTimecode: z
    .string()
    .optional()
    .describe('Start timecode of the source (e.g. "01:00:00:00"), when it carries one.')
});

const manifestUrlsSchema = z.object({
  hls: z.string().optional(),
  dash: z.string().optional()
});

// Scene/shot-detection metadata (issue #115). Boundary fields are all optional
// because a detector reports only the timecodes it can derive
// (see pipeline/scene-detector.ts), so a boundary may carry only a subset.
const sceneBoundarySchema = z.object({
  startSeconds: z.number().optional(),
  endSeconds: z.number().optional(),
  keyframeSeconds: z.number().optional()
});
const sceneMetadataSchema = z.object({
  boundaries: z.array(sceneBoundarySchema),
  sceneCount: z.number(),
  detectedAt: z.string()
});

const renditionSchema = z.object({
  id: z.string(),
  label: z.string(),
  width: z.number(),
  height: z.number(),
  objectKey: z.string(),
  codec: z.string().optional(),
  bitrateBps: z.number().optional()
});

// Multi-language audio/subtitle tracks (issue #18). `language` is a free-form
// BCP-47 string (non-empty, no strict enum); subtitle `format` is constrained
// to the formats we know how to package. Track `id` is server-generated.
const audioTrackOutSchema = z.object({
  id: z.string(),
  language: z.string(),
  codec: z.string().optional(),
  channels: z.number().optional(),
  label: z.string().optional(),
  default: z.boolean().optional()
});

const subtitleFormatSchema = z.enum(SUBTITLE_FORMATS);

const subtitleTrackOutSchema = z.object({
  id: z.string(),
  language: z.string(),
  format: subtitleFormatSchema,
  objectKey: z.string().optional(),
  label: z.string().optional(),
  default: z.boolean().optional()
});

// Request bodies for adding tracks. The server assigns the id, so it is not
// accepted from the client.
const addAudioTrackSchema = z.object({
  language: z.string().min(1).max(64),
  codec: z.string().min(1).max(64).optional(),
  channels: z.number().int().min(1).max(64).optional(),
  label: z.string().min(1).max(128).optional(),
  default: z.boolean().optional()
});

const addSubtitleTrackSchema = z.object({
  language: z.string().min(1).max(64),
  format: subtitleFormatSchema,
  label: z.string().min(1).max(128).optional(),
  default: z.boolean().optional()
});

// Machine-probed video tracks (issue #978). Mirrors the PERSISTED per-track
// shape one-for-one — `VideoTrackSchema` in src/data/asset-document.ts
// (index?, codec, width, height, bitrateBps?, frameRate?), stored at
// `technical.video[]` — so the read API reports exactly what the probe wrote,
// including the `index` / `frameRate` that `technicalMetadata` cannot carry.
// Unlike `audioTrackOutSchema` above there is no `id`: these are stream
// descriptors, not editorial records, so they are read-only and not individually
// addressable.
const videoTrackOutSchema = z.object({
  index: z.number().optional(),
  codec: z.string(),
  width: z.number(),
  height: z.number(),
  bitrateBps: z.number().optional(),
  frameRate: z
    .number()
    .optional()
    .describe(
      'Frames per second of this video track, as reported by the probe. Omitted ' +
        'when the asset was probed before the frame rate was extracted.'
    ),
  startTimecode: z
    .string()
    .optional()
    .describe('Start timecode of the source (e.g. "01:00:00:00"), when it carries one.')
});

// Project an asset's video tracks for the read API (issue #978). The canonical
// source is `asset.videoTracks`, mapped straight off the persisted
// `technical.video[]` (asset-document.ts `fromAssetDocument`). A repository that
// keeps flat assets without a document round-trip (the in-memory tier) has no
// such array, so fall back to the single track `technicalFromAsset` would
// persist for that asset (asset-document.ts: codec, width, height, bitrateBps
// off `technicalMetadata`) — the same bytes either tier would store, so both
// backends answer identically. Unprobed asset: empty array, never undefined.
function videoTracksOf(asset: Asset): VideoTrack[] {
  // An audio-only source is recorded by the probe as `codec: 'unknown'` with zero
  // dimensions (pipeline/metadata-extractor.ts parseFfprobe). That placeholder is
  // not a video track, so drop it here for either storage tier rather than report
  // a 0x0 "unknown" stream (issue #1066, AC2).
  const isProbePlaceholder = (t: VideoTrack): boolean =>
    t.codec === 'unknown' && !t.width && !t.height;
  if (asset.videoTracks) {
    return asset.videoTracks.filter((t) => !isProbePlaceholder(t));
  }
  const tm = asset.technicalMetadata;
  if (!tm) {
    return [];
  }
  return [
    {
      codec: tm.codec,
      width: tm.width,
      height: tm.height,
      bitrateBps: tm.bitrateBps,
      ...(tm.frameRate !== undefined ? { frameRate: tm.frameRate } : {}),
      ...(tm.startTimecode !== undefined ? { startTimecode: tm.startTimecode } : {})
    }
  ].filter((t) => !isProbePlaceholder(t));
}

const tracksSchema = z.object({
  // Always present, like the two arrays below: empty when the asset has not
  // been probed (or carries no video stream). Additive — adding a required
  // property to a RESPONSE does not break existing readers.
  videoTracks: z.array(videoTrackOutSchema),
  audioTracks: z.array(audioTrackOutSchema),
  subtitleTracks: z.array(subtitleTrackOutSchema)
});

// Per-asset retention window (issue #1034). Read-only PROJECTION of the
// instance-global retention policy (`retentionMs`, GET/PATCH
// /api/v1/retention/config) onto one archived asset — it introduces no new
// policy and no second source of truth: `archivedAt` is `archivedAtOf(asset)`,
// the same function the purge sweep tests eligibility with, and `retentionMs` is
// the live window read at request time (so a PATCH to the config can never leave
// a client holding a stale deadline).
//
// Present ONLY while `status === "archived"` (the only state the purge sweep
// scans); omitted entirely on every other asset, including the body of a
// successful restore — which has just left `archived`.
//
// Attached by the ONE helper `withRetentionWindow` (below) at every response
// that serializes an EXISTING asset — the single-asset reads (`GET /:id`,
// `GET /by-external-id/...`), the `GET /` listing (so `?status=archived` rows
// carry it), the deprecated free-text alias `GET /assets/search` (which has no
// status filter, so archived rows reach it too), the `GET /:id/versions` chain
// (which includes archived members by design), and the mutation bodies that
// echo the stored asset — so the rule is uniform rather than per-route.
//
// Since issue #1362 that helper is reached through `assetRead` (below), which
// composes it with the per-tag `tagInfo` projection: route handlers call the one
// composed seam and get both derived members, and `retention` keeps exactly the
// presence rule described above.
//
// Exactly TWO responses typed with `assetSchema` do NOT route through the
// helper, both because they can never carry an archived asset:
//   - creation responses (`201`): a newly created asset is never `archived`;
//   - `GET /assets/by-tams-address`: it resolves `ready` assets only.
// Both now call `assetRead` for the sake of `tagInfo` (a created or
// TAMS-resolved asset CAN carry tags), where the retention half is a documented
// no-op rather than a behaviour change. Any NEW route that serializes a stored
// asset belongs in the first list, not this one, unless it is provably
// archived-free.
//
// The rule extends BEYOND this router: `GET /api/v1/search/`
// (src/routes/search.ts) serves archived assets through `?status=archived` and
// projects the same window from the same helper, so the canonical search
// endpoint is never poorer than the deprecated `GET /assets/search` alias that
// advertises it as `successor-version`.
// The wire shape itself is the SHARED `AssetRetentionWindowSchema` from
// src/data/asset-retention.ts (declared beside the projection that produces it),
// re-exported here under the local name the asset schema uses. The canonical
// successor search endpoint `GET /api/v1/search/` (src/routes/search.ts) imports
// the same schema for its asset hits, so this router and that one publish one
// definition of `retention` and cannot drift — in particular the DEPRECATED
// alias `GET /assets/search` can never be richer than the successor-version
// endpoint it points callers at.
const retentionWindowSchema = AssetRetentionWindowSchema;

const assetSchema = z.object({
  id: z.string(),
  // Canonical editorial title of the asset (issue #347). This is the ONE
  // documented location for title on every response — GET /assets/:id, list,
  // and search all expose title here as `name`. There is no separate top-level
  // `title` field on responses; on ingest the `title` (or legacy `name`) input
  // persists to `descriptive.title` (asset-document.ts) and surfaces here.
  name: z
    .string()
    .describe(
      'Canonical editorial title of the asset. Set on ingest via `title` (or ' +
        'the legacy `name` alias) and persisted to `descriptive.title`; this ' +
        'is the single documented location for title across GET, list, and ' +
        'search responses. There is no separate top-level `title` field.'
    ),
  // Human-readable, URL-safe slug (issue #131). Present on assets created after
  // slugs were introduced; absent/undefined for pre-existing slug-less assets.
  slug: z.string().optional(),
  // Media ID (ADR-028, issue #1366): `<CODE>-<NUMBER>` — a four-character
  // per-workspace code plus a monotonic running number, zero-padded to six
  // digits and WIDENING past 999999 (so nothing may assume a fixed length).
  // READ-ONLY: minted by the repository on create and absent from BOTH
  // `createSchema` and `updateSchema`, which are plain (non-passthrough) Zod
  // objects, so a client-supplied `mediaId` is stripped before the body ever
  // reaches `repo.create`/`repo.update` and `CreateAssetInput`/
  // `UpdateAssetInput` have no field for it to land in. Optional here because
  // assets created before #1366 carry none until the backfill runs.
  mediaId: z
    .string()
    .optional()
    .describe(
      'Short, human-quotable permanent identifier: a four-character workspace ' +
        'code (Crockford base32, no I/L/O/U) plus a per-workspace running ' +
        'number, zero-padded to six digits and widening past 999999 — do not ' +
        'assume a fixed total length. Minted server-side on create and never ' +
        'reissued, including after archive or purge. Read-only: a value sent ' +
        'in a create or update body is ignored.'
    ),
  description: z.string().optional(),
  status: statusSchema,
  // Editorial review state (issue #134), INDEPENDENT of `status`. Optional so
  // pre-existing assets serialized before reviewState existed still validate.
  reviewState: reviewStateSchema.optional(),
  // Explicit delete-lock (ADR-020 decision 3, issue #568). Absent = unlocked;
  // when present with `locked: true` the asset is delete-protected. Set/cleared
  // only via PUT/DELETE /:id/lock (the dedicated system path), never the
  // editorial update path.
  deleteLock: deleteLockSchema.optional(),
  // Storage-tier state (ADR-019, issue #556), INDEPENDENT of `status` and
  // `reviewState`: the physical byte-location axis (`hot` | `archive`) per byte
  // class plus any in-flight rehydrate. Always present on responses: the response
  // serializer `.default()`s it to every class `hot` with nothing rehydrating for
  // any asset lacking explicit tier state (new/existing/pre-#556 assets), so the
  // axis surfaces concretely without back-filling persistence. This is
  // representation only — the API exposes the state but does not relocate bytes
  // or run rehydrates.
  storageTiering: storageTieringSchema.default(() => defaultStorageTiering()),
  parentId: z.string().optional(),
  // Version-chain linkage (issue #118), DISTINCT from `parentId`. Present only
  // on outputs produced by a clip/export/rewrap run with `asVersion`. Absent on
  // originals and on pre-existing assets serialized before #118.
  versionOfAssetId: z.string().optional(),
  versionGroupId: z.string().optional(),
  objectKey: z.string().optional(),
  // Byte length of the stored source object (issue #1173), the read side of the
  // length recorded at ingest completion (`Asset.sourceSizeBytes`,
  // src/data/asset-repo.ts, persisted at `administrative.storage.sizeBytes`).
  // It pairs with `objectKey` above: the recorded length always describes the
  // recorded key, because any patch that changes `objectKey` without supplying a
  // new length clears it (asset-repo.ts `update()`, couch-asset-repo.ts
  // `applyPatch()`).
  //
  // OPTIONAL, and absence is MEANINGFUL: it means "no length was ever recorded",
  // not "zero bytes". Absent on assets ingested before the length was recorded
  // and on the finalize paths that cannot learn it (a presigned-PUT completion
  // whose stat does not report a size), so it must never be coerced to `0` —
  // a `0` on the wire would read as a legitimately empty source. The repositories
  // already normalise the stored "nothing recorded" sentinel `0` back to
  // undefined (asset-document.ts `fromAssetDocument`), so this field is either a
  // positive byte count or missing.
  sourceSizeBytes: z
    .number()
    .optional()
    .describe(
      'Byte length of the stored source object, as recorded when ingest ' +
        'completed. Omitted — never 0 — when no length was ever recorded for ' +
        'the current object key, e.g. an asset ingested through a finalize path ' +
        'that could not learn the size. A present value always describes the ' +
        'current `objectKey`.'
    ),
  statusHistory: z.array(transitionSchema),
  // Technical metadata (issue #6). `null` until the first successful extraction
  // (or after a failed one); `technicalMetadataError` carries the last failure.
  technicalMetadata: technicalMetadataSchema.nullish(),
  technicalMetadataError: z.string().optional(),
  // Scene/shot-detection metadata (issue #115). `null` until the first successful
  // detection (or after a failed one); `sceneDetectionError` carries the last
  // failure. Surfaced here so clip/trim clients read the cut points from GET /:id.
  sceneMetadata: sceneMetadataSchema.nullish(),
  sceneDetectionError: z.string().optional(),
  // Streaming manifest URLs from the packaging pipeline (issue #9). Absent until
  // packaging completes; `packagingError` carries the last packaging failure.
  manifestUrls: manifestUrlsSchema.optional(),
  packagingError: z.string().optional(),
  // The packaged output no longer matches the asset's current renditions
  // (issue #1290). Present and `true` ONLY after an encode succeeded on an asset
  // that already had `manifestUrls`, until a package repoints them; absent means
  // not stale. `manifestUrls` and GET /:id/delivery are deliberately unchanged
  // while it is set — playback over the previous package keeps working — so this
  // flag is the only way a caller can tell that `manifestUrls` and `renditions`
  // describe different encodes. Contract: `Asset.packagedOutputStale`
  // (src/data/asset-repo.ts), persisted at `structural.packagedOutputStale`
  // (src/data/asset-document.ts).
  packagedOutputStale: z
    .boolean()
    .optional()
    .describe(
      'True when the packaged output (`manifestUrls`, `packagedOutput`) was ' +
        'produced from an EARLIER encode than the current `renditions` — set ' +
        'when a re-encode completes and no new package follows it. Omitted ' +
        '(never false) when the two agree. The manifests are left in place and ' +
        'keep playing the previous package; re-run packaging to resolve it, ' +
        'which clears this flag and repoints `manifestUrls`.'
    ),
  // ABR renditions produced by transcoding (issue #8, redesigned #79). Absent
  // until a transcode job completes; each entry is an embedded variant of this
  // single asset (no child assets).
  renditions: z.array(renditionSchema).optional(),
  // Thumbnail / poster-frame object keys (issue #7). Absent until the first
  // successful extraction; replaced wholesale by a later extraction.
  thumbnails: z.array(z.string()).optional(),
  // Free-form operator metadata (issue #12). Absent until the operator sets any
  // metadata; a JSON object of JSON-serializable values.
  metadata: metadataSchema.optional(),
  // Multi-language audio/subtitle tracks (issue #18). Absent until the first
  // track of the respective kind is added.
  audioTracks: z.array(audioTrackOutSchema).optional(),
  subtitleTracks: z.array(subtitleTrackOutSchema).optional(),
  // First-class tags (issue #11). Absent until the first tag is set.
  tags: z.array(z.string()).optional(),
  // Per-tag provenance (issue #1362), published NEXT TO the unchanged `tags`
  // above rather than inside it, so no existing client that reads `tags` as a
  // `string[]` is affected. Derived at read time by `tagInfoFor` from the stored
  // `tagProvenance` map — see tagInfoSchema. Optional for the same reason `tags`
  // is: it is absent exactly when `tags` is.
  tagInfo: tagInfoSchema.optional(),
  // Per-asset retention window (issue #1034). Derived, read-only, and present
  // ONLY while `status === "archived"` — see retentionWindowSchema above. It is
  // not persisted on the asset document and is never accepted from a client.
  retention: retentionWindowSchema.optional(),
  createdAt: z.string(),
  // WHO created the asset (issue #1369), published next to WHEN. Always present
  // on every single-asset read, every list page and the search projection;
  // `null` for an asset with no recorded creator. See createdBySchema above.
  createdBy: createdBySchema,
  updatedAt: z.string()
});

const listSchema = z.object({
  items: z.array(assetSchema),
  limit: z.number(),
  offset: z.number(),
  total: z.number()
});

// A MinIO wrapper factory, supplied by app wiring. Absent in a bare local run,
// in which case URL-pull ingest is disabled (501).
export type StorageFactory = () => WorkspaceStorage;

type AssetsRouterOptions = {
  // Injectable for tests; defaults to the in-memory repository.
  repository?: AssetRepository;
  // Job persistence for ingest jobs (issue #5). Defaults to in-memory.
  jobRepository?: JobRepository;
  // MinIO wrapper factory for the pull destination. When undefined, URL-pull
  // ingest responds 501.
  storageFor?: StorageFactory;
  // Injectable worker runner + deps (tests stub fetch/s3/backoff). Defaults to
  // the real in-process worker.
  runPull?: typeof runPull;
  pullDeps?: PullDeps;
  // Operator-configured total storage cap (issue #579, ADR-020). When provided,
  // URL-pull ingest is admitted through the running-total counter inside the
  // worker (reserve on remote Content-Length, commit true size on success). An
  // over-cap pull fails the job with a quota_exceeded error. Absent => no cap,
  // behaviour unchanged (opt-in).
  quota?: StorageQuotaGuard;
  // Technical metadata extraction (issue #6). `probe` is the ffprobe runner
  // (eyevinn-ffmpeg-s3 in production, a stub in tests). When `probe` is absent
  // extraction is disabled and POST /:id/extract-metadata responds 501.
  probe?: ProbeRunner;
  // Injectable extractor runner + extra deps (tests stub the probe/TTL/onError).
  // Defaults to the real fire-and-forget extractor.
  extract?: typeof extractTechnicalMetadata;
  extractDeps?: Partial<ExtractDeps>;
  // External storage-backend registry (issue #547/#548, ADR-017). When present,
  // POST /ingest-url may reference a registered external backend by id or name
  // via `sourceBackend`: the ingest sources bytes from that bucket (the
  // probe/transcode jobs read `s3://bucket/key` in place using the registered
  // endpoint + credential references) instead of pulling into OSC-managed
  // storage. When absent, `sourceBackend` is rejected (registry not configured)
  // and ingest behaves exactly as before (OSC-managed default source).
  storageBackendRegistry?: StorageBackendRegistry;
  // Auto-subtitles (issue #114). `subtitleGenerator` calls the OSC
  // eyevinn-auto-subtitles (Whisper) service (a stub in tests). When absent (or
  // no object storage), the OPTIONAL `subtitles` pipeline step skips gracefully —
  // it is fire-and-forget and never throws into the ingest path.
  subtitleGenerator?: SubtitleGenerator;
  // Injectable orchestrator runner + extra deps (tests stub the generator/TTL).
  // Defaults to the real fire-and-forget generator.
  generateSubtitles?: typeof generateSubtitles;
  subtitleDeps?: Partial<GenerateSubtitlesDeps>;
  // Scene detection (issue #115). `sceneDetector` runs an ephemeral OSC
  // eyevinn-ffmpeg-s3 job (a stub in tests). When absent (or no
  // object storage), the OPTIONAL `scene-detect` pipeline step skips gracefully —
  // it is fire-and-forget and never throws into the ingest/pipeline path.
  sceneDetector?: SceneDetector;
  // Injectable orchestrator runner + extra deps (tests stub the detector/TTL).
  // Defaults to the real fire-and-forget detector.
  detectScenes?: typeof detectScenes;
  sceneDetectDeps?: Partial<DetectScenesDeps>;
  // Waveform step (issue #1387). A TAGGED runner factory, like
  // `thumbnailExtractor`, so the per-stack object-store credentials the
  // ffmpeg-s3 job body needs are supplied at request time. OFF BY DEFAULT at two
  // independent levels: absent here (no OSC context / no storage) => the step is
  // never dispatched, and present but `WAVEFORM_ENABLED !== 'true'` => the
  // orchestrator returns an empty index without minting a URL or creating a job.
  waveformStep?: RunnerOption<WaveformStepRunner>;
  // Injectable orchestrator runner + extra deps (tests stub the step/TTL/clock).
  generateWaveforms?: typeof generateWaveforms;
  waveformDeps?: Partial<GenerateWaveformsDeps>;
  // Encore transcode client (issue #8). When absent, POST /:id/transcode
  // responds 501 (Encore not configured on this deployment).
  encore?: EncoreClient;
  // Resolve the EFFECTIVE stack identity a transcode request routes to (issue
  // #615). Given the request's X-Stack-Name header (or undefined for the
  // workspace default), returns the stack name to KEY the Encore auto-scaler
  // pool / Valkey queue / MinIO endpoint by, so a request against a healthy
  // named stack is never routed to whichever stack was provisioned first in the
  // process. When absent (tests, env-override single-stack deployments) or when
  // it resolves undefined (no provisioned stack / store unconfigured), the
  // transcode path falls back to the fixed DEPLOYMENT_CONTEXT — unchanged
  // pre-#615 behaviour.
  resolveStackContext?: (requestedStackName?: string) => Promise<string | undefined>;
  // S3 bucket names Encore reads the source from / writes renditions to.
  sourceBucket?: string;
  outputBucket?: string;
  // Thumbnail / poster-frame extraction (issue #7). Either a ready FrameExtractor
  // or a tagged factory (`runnerFactory(...)`, issue #838) that receives the
  // workspace's s3Config so the OSC ffmpeg job can write directly to the right
  // MinIO bucket. When absent (or no object storage), the thumbnail routes respond 501.
  thumbnailExtractor?: RunnerOption<FrameExtractor>;
  // Injectable extractor runner + extra deps (tests stub the extractor/TTL).
  // Defaults to the real awaited extractor.
  extractThumbnails?: typeof extractThumbnails;
  thumbnailDeps?: Partial<ExtractThumbnailsDeps>;
  // Deprecated (issue #113): thumbnail listing now always returns API proxy
  // URLs (/api/v1/assets/:id/thumbnails/:index), so this option is inert and no
  // longer read by the GET handler. Retained only so existing callers/tests
  // that still pass it continue to type-check.
  thumbnailPublicBaseUrl?: string;
  // Export / re-wrap (issue #19). `rewrapRunner` runs the OSC ffmpeg `-c copy`
  // job (eyevinn-ffmpeg-s3 in production, a stub in tests). Like the thumbnail
  // extractor it may be a tagged factory (`runnerFactory(...)`, issue #838) that
  // receives the workspace's s3Config so the OSC job can write the output
  // directly to the right MinIO bucket via `s3://bucket/key` (a presigned PUT
  // URL does NOT work — issue #316). When absent (or no object storage),
  // POST /:id/export responds 501.
  rewrapRunner?: RunnerOption<RewrapRunner>;
  rewrap?: typeof rewrap;
  rewrapDeps?: Partial<RewrapDeps>;
  // Clip / trim (issue #17). `clipRunner` runs the OSC ffmpeg job
  // (eyevinn-ffmpeg-s3 in production, a stub in tests). Like the thumbnail
  // extractor and the re-wrap runner it may be a tagged factory
  // (`runnerFactory(...)`, issue #838) that receives the workspace's s3Config so
  // the OSC job can write the clip directly to the right MinIO bucket via
  // `s3://bucket/key` — a presigned PUT URL does NOT work here either
  // (issue #786: the job "succeeded" and no object was written). All three sites
  // share one resolution helper so they cannot drift apart again. When absent
  // (or no object storage), POST /:id/clip responds 501.
  clipRunner?: RunnerOption<ClipRunner>;
  clip?: typeof runClip;
  clipDeps?: Partial<ClipDeps>;
  // HLS/DASH packaging (issue #9). When present, POST /:id/package is enabled.
  packaging?: import('../pipeline/packaging.js').PackagingService;
  // The packaging runner whose CAPABILITY answer decides whether a DRM-requesting
  // package/execute can be accepted at all (ADR-008 §7.1/D8, issue #1263; the
  // route gate is issue #1266). OPTIONAL: the runner this deployment actually
  // has is the clear Valkey queue (`makeOscPackagerQueue`, src/main.ts), whose
  // honest answer is `NO_ENCRYPTION_CAPABILITY` (src/pipeline/packaging.ts:344,
  // verified against the packaging library's own argv/config/queue surfaces), so
  // an unwired router behaves exactly as that runner would — `409 drm_unsupported`
  // for a DRM request, and completely unchanged for every clear one. A deployment
  // that gains an encrypting runner wires it here and is answered by its own
  // probe, never by a cached or assumed value.
  packagingRunner?: EncryptingPackagingRunner;
  // Redis for resolving Encore instance URL at packaging time.
  packagingRedis?: import('ioredis').Redis;
  // Per-stack replacements for `packagingRedis` (every scaler key lives on the
  // job's own stack's Valkey, #615). `packagingRedisForJob` resolves the Valkey
  // of the stack an Encore job was dispatched on, for the job-url / instance /
  // pin reads; `packagingRedisForStack` resolves the ambient request stack's
  // Valkey, for the submit preflight. Both preferred over `packagingRedis`,
  // which is the first stack's connection.
  packagingRedisForJob?: (encoreJobId: string) => Promise<import('ioredis').Redis | undefined>;
  packagingRedisForStack?: () => Promise<import('ioredis').Redis | undefined>;
  // On-demand packager provisioning (epic #226, issue #244). Invoked the first
  // time a pipeline reaches a `package` step: it provisions + wires the Encore
  // packager to the shared queue and output storage if absent, waits for
  // readiness, then resolves — so the packaging job is only enqueued once the
  // packager is live. Idempotent + concurrency-safe (issue #245): subsequent
  // executions reuse the running instance. When absent (e.g. the stack Valkey is
  // not active, or in tests that pre-wire packaging), packaging proceeds without
  // an ensure step. Throwing rejects the pipeline's package step with a 502.
  ensurePackaging?: () => Promise<void>;
  // PipelineExecution tracking (POST /:id/execute). When absent, the execute
  // route and pipeline-mode packaging respond 501.
  pipelineRepository?: PipelineRepository;
  // Asset comments (issue #135). Injectable for tests; defaults to an in-memory
  // repository so the comments sub-resource always works.
  commentRepository?: CommentRepository;
  // Operator-managed Encore transcoding profile store (issue #84). Used by POST
  // /:id/transcode for two validations before submission:
  //  - profileParams keys are validated against the SpEL params the chosen
  //    profile actually declares (issue #290); and
  //  - a GPU-only (NVENC/CUDA) profile that cannot run on this platform tier is
  //    rejected 422 rather than submitted to an Encore instance that cannot
  //    execute it (issue #286).
  // When absent (e.g. deployments/tests that do not wire the profile store or do
  // not exercise named profiles), both checks are skipped (permissive) and the
  // profile name is forwarded as before.
  profileRepository?: ProfileRepository;
  // Collection membership lookup (issue #570). Used ONLY by DELETE /:id to
  // detect whether the asset is still a member of one or more collections
  // (ADR-020 reason `member_of_collection`) before archiving it. Read-only from
  // the route's side (`collectionsContainingAsset`). When absent (e.g. tests
  // that do not exercise collection membership), the membership check is skipped
  // and DELETE behaves exactly as before.
  collectionRepository?: CollectionRepository;
  // Best-effort audit emission (issue #564). Wired to the append-only audit
  // store's `record()` write primitive. When absent, mutations proceed
  // un-audited (no-op). Emission is fire-and-forget: a failed audit write is
  // logged, never propagated — no route becomes newly failable.
  audit?: AuditEmitter;
  // The EFFECTIVE instance-global archived-asset retention window, in ms, read
  // per request (issue #1034). A getter rather than a number so the read path
  // sees the live value PATCH /api/v1/retention/config hot-swaps — main.ts binds
  // it to the same `archiveRetentionMs` instance global the purge loop ticks on
  // (`retentionMs: () => archiveRetentionMs`), so the window a read reports and
  // the window the sweep enforces cannot drift.
  //
  // When absent (tests and any wiring that does not pass it) it falls back to
  // `archiveRetentionMsFromEnv()`, evaluated per call — the SAME env var
  // (ARCHIVE_RETENTION_MS) main.ts resolves the boot value from, so an unwired
  // router reports the deployment's configured window rather than inventing one.
  // Used only to derive the read-only `retention` member of an archived asset.
  retentionMs?: () => number;
  // Best-effort operational log emission for pipeline steps (issue #995). Wired
  // to the log store's `append()` write primitive — the same instance
  // GET /api/v1/logs reads (src/main.ts, `logStore`; read path
  // src/routes/logs.ts:94). When absent, pipeline execution proceeds without
  // appending log records (no-op), so existing tests are unaffected. Emission
  // never throws, so no route becomes newly failable.
  pipelineLog?: PipelineLogSink;
  // Asset delivery to a named export destination (issue #1131).
  //
  // `deliveryClient` is the object-store client POST /:id/deliver performs the
  // server-side copy + landing verification with. In PRODUCTION the route uses
  // the per-request stack client (`request.connections.storageClient`,
  // src/services/workspace-stack.ts:148) so a delivery always runs against the
  // same store this request's bytes live in; this option exists so a test can
  // inject a fake, and when both are present the injected one wins — the same
  // precedence `opts.subtitleGenerator ?? request.connections?.subtitleGenerator`
  // uses. When neither is available the route answers 501.
  deliveryClient?: DeliveryObjectClient;
  // On-demand purge of a single archived asset (issue #837).
  //
  // `purgeToTombstone` replaces an archived asset's document with a tombstone
  // (the doc-replace of issue #326). It is an INJECTED callback for the same
  // reason the sweep's `purge` dep is: `purgeToTombstone` is NOT on the
  // AssetRepository interface — it is a concrete method on
  // CouchAssetRepository / InMemoryAssetRepository — so the per-stack repository
  // proxy (PerWorkspaceAssetRepository) does not forward it. When absent, the
  // route falls back to the concrete repo on the resolved stack connection
  // (`request.connections.assets`) and finally to `opts.repository`, and
  // answers 501 when neither exposes the method.
  purgeToTombstone?: (
    assetId: string
  ) => Promise<string | boolean | undefined> | string | boolean | undefined;
  // Resolve a storage handle for a bucket the purge must remove objects from.
  // When absent, the route builds a WorkspaceStorage per target bucket from the
  // request's own stack client (`request.connections.storageClient`), exactly as
  // the stream route and GET /:id/files do; injectable so a test can assert the
  // removed keys without a live object store. Returning undefined for a bucket
  // skips object removal there — the tombstone is still recorded, matching the
  // sweep's behaviour on an unconfigured store.
  purgeStorageForBucket?: (bucket: string) => PurgeStorage | undefined;
  // The object-storage endpoint `deliveryClient` is authenticated against, used
  // to refuse a destination that declares a DIFFERENT endpoint (whose
  // credentials this API cannot hold — see destinationEndpointRefusal in
  // src/pipeline/asset-delivery.ts). Production reads it from the resolved
  // stack (`request.connections.s3Config.endpoint`,
  // src/services/workspace-stack.ts:152); injectable here for tests.
  //
  // Issue #1280: the SAME endpoint is the one a package/execute job's output
  // would be relocated on, so it is also what a job-submit destination claim is
  // compared against (`stackStorageEndpointFor` / resolveJobDestination).
  deliveryEndpoint?: string;
};

// Outcome of kicking off an OPTIONAL, fire-and-forget pipeline step (subtitles,
// scene-detect) — issue #789. These steps are opt-in: the service instance they
// call is configured per stack, and a stack without one must not report a no-op
// as a completed run. `started: false` therefore always carries a human-readable
// `reason` that is BOTH surfaced on the step (`skipReason`) and recorded on the
// asset (`subtitlesError` / `sceneDetectionError`) so the skip is explainable
// after the fact.
type OptionalStepOutcome = { started: true } | { started: false; reason: string };

// Map a pipeline step to the coarse, operator-facing log stage (issue #995).
// The Logs tab is a stage-level view, not a step-level one: `transcode` and
// `package` are the two asynchronous steps that settle from an OSC callback and
// get their own stage, and every other step (extract-metadata, thumbnail, and the
// optional subtitles / scene-detect) is part of getting the asset in, so it
// reports as `ingest`. CONTRACT: `PipelineStepName` — src/pipeline/pipelines.ts:22-23;
// `PipelineLogStage` — src/services/pipeline-log.ts (PIPELINE_LOG_STAGES).
function logStageForStep(name: PipelineStepName): PipelineLogStage {
  if (name === 'transcode') return 'transcode';
  if (name === 'package') return 'package';
  return 'ingest';
}

// Skip reasons. They name the operator-facing knob that activates the step: the
// per-stack activation marker (StackConfig.autoSubtitlesInstanceName for
// subtitles; StackConfig.sceneDetectEnabled, or the legacy
// sceneDetectInstanceName, for scene detection — src/services/param-store.ts)
// or, for subtitles, its deployment-wide env equivalent
// (src/services/optional-services.ts registry).
const SUBTITLES_UNCONFIGURED_REASON =
  'subtitle generation skipped: no auto-subtitles service instance is configured for this stack ' +
  '(autoSubtitlesInstanceName / AUTO_SUBTITLES_INSTANCE_NAME is unset)';
const SUBTITLES_NO_STORAGE_REASON =
  'subtitle generation skipped: object storage is not configured, so the source object cannot be read';
const SCENE_DETECT_UNCONFIGURED_REASON =
  'scene detection skipped: scene detection is not activated for this stack ' +
  '(sceneDetectEnabled is unset)';
const SCENE_DETECT_NO_STORAGE_REASON =
  'scene detection skipped: object storage is not configured, so the source object cannot be read';

// PipelineExecution response schemas (POST /:id/execute, GET /:id/executions).
// `skipped` (issue #789): an OPTIONAL step (subtitles / scene-detect) that did
// not run because its OSC service instance is not configured for this stack.
// Distinct from `done` so a no-op is not reported as a completed run; the reason
// is surfaced on the step as `skipReason` and recorded on the asset. See
// StepStatus in ../data/pipeline-repo.ts.
const stepStatusSchema = z.enum(['pending', 'running', 'done', 'failed', 'skipped']);
const stepExecutionSchema = z.object({
  name: z.enum(['extract-metadata', 'thumbnail', 'subtitles', 'scene-detect', 'transcode', 'package']),
  status: stepStatusSchema,
  jobId: z.string().optional(),
  encoreJobId: z.string().optional(),
  error: z.string().optional(),
  // Machine-readable companion to `error` (issue #1060). ADDITIVE and OPTIONAL;
  // present only for recognised failure classes (today `source_read_failed` — a
  // transcode whose SOURCE object could not be read). Same shared schema the
  // pipelines router uses, so the two step-schema copies cannot drift on it.
  errorDetail: stepErrorDetailSchema
    .optional()
    .describe(
      'Structured, machine-readable failure detail. Present only for ' +
        'recognised failure classes; branch on `errorDetail.code` rather than ' +
        'parsing `error`.'
    ),
  skipReason: z.string().optional(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  progress: z.number().optional()
});
const pipelineExecutionSchema = z.object({
  id: z.string(),
  assetId: z.string(),
  pipelineName: z.string(),
  status: z.enum(['running', 'done', 'failed']),
  steps: z.array(stepExecutionSchema),
  // Per-execution destination override actually used (issue #207). Absent when
  // the caller relied on the provisioned instance-level default.
  destinationBucket: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});

// Optional per-execution destination override (issue #207).
//
// Accepts either an `s3://bucket/prefix/` URI or a plain `bucket/prefix/` path
// identifier — #208 later consumes it as the packager's OutputFolder for
// post-package relocation. The packager produces malformed S3 URIs when the
// output folder lacks a trailing slash (OSC packager contract, finding #3), so
// this schema NORMALIZES a trailing slash on and validates the shape at the
// edge, rejecting malformed values with a 400 before anything is persisted.
//
// Rejected: empty / whitespace, values with control characters, wildcards, `..`
// path traversal, backslashes, or a `scheme://` other than `s3://`.
const destinationBucketSchema = z
  .string()
  .trim()
  .min(1, 'destinationBucket must not be empty')
  .max(1024, 'destinationBucket is too long')
  .refine((v) => !/\s/.test(v), {
    message: 'destinationBucket must not contain whitespace'
  })
  .refine((v) => ![...v].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f), {
    message: 'destinationBucket must not contain control characters'
  })
  .refine((v) => !v.includes('\\') && !v.includes('*') && !v.includes('?'), {
    message: 'destinationBucket must not contain backslashes or wildcards'
  })
  .refine((v) => !/(^|\/)\.\.(\/|$)/.test(v), {
    message: 'destinationBucket must not contain path traversal segments'
  })
  .refine((v) => !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(v) || v.startsWith('s3://'), {
    message: 'destinationBucket must be a plain path or an s3:// URI'
  })
  .refine((v) => (v.startsWith('s3://') ? v.length > 's3://'.length : true), {
    message: 'destinationBucket s3:// URI must include a bucket'
  })
  // Normalize: collapse duplicate trailing slashes to exactly one so the
  // packager always receives a well-formed folder (never a bare object key).
  .transform((v) => v.replace(/\/+$/, '') + '/');

// Asset comments (issue #135). Free-text `body` only for this iteration; the
// naming mirrors the Comment model in src/data/comment-repo.ts. The trailing
// trim + min(1) rejects empty / whitespace-only bodies with 400.
const commentBodySchema = z.object({
  body: z.string().trim().min(1).max(4096)
});
const commentSchema = z.object({
  id: z.string(),
  assetId: z.string(),
  body: z.string(),
  createdAt: z.string()
});

// URL-pull ingest request body (issue #5). `.strict()` (issue #344): unknown /
// non-actionable properties are REJECTED with a 400 rather than silently
// accepted and discarded — a silently-dropped field previously made a
// dropped-metadata bug expensive to discover. The accepted set is exactly the
// fields the handler acts on: `sourceUrl`, `name`, `description`, plus `title`
// and `tags`. `title`/`tags` are persisted to the user-writable `descriptive`
// namespace (issue #343): the repository maps `name`/`title` -> descriptive.title
// (asset-document.ts) and `tags` -> descriptive.tags, landing in the same place a
// later PUT /:id/metadata or POST /:id/tags would set them. `title` wins over
// `name` when both appear.
const ingestUrlSchema = z
  .object({
    sourceUrl: z.string().min(1).max(4096),
    name: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe(
        'Legacy alias for `title` (issue #347). The editorial title of the ' +
          'asset. `title` and `name` are two input spellings of the SAME ' +
          'canonical field: both persist to `descriptive.title` and are read ' +
          'back as the `name` property on GET /assets/:id, list, and search ' +
          'responses. Prefer `title`; `title` wins when both are supplied.'
      ),
    description: z.string().max(2048).optional(),
    title: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe(
        'The editorial title of the asset (issue #347). This is the ' +
          'canonical write path for title: it persists to `descriptive.title` ' +
          'and is read back as the `name` property on GET /assets/:id, list, ' +
          'and search responses (there is NO separate top-level `title` field ' +
          'on responses). Accepted as an alias of `name`; `title` wins when ' +
          'both are supplied.'
      ),
    tags: tagsSchema.optional(),
    sourceBackend: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe(
        'Reference (id or name) to a registered external storage backend ' +
          '(issue #548, ADR-017) to source the asset bytes from, instead of the ' +
          'OSC-managed default storage. The backend must be registered (POST ' +
          '/storage/backends) and serve the `source` (or `both`) role. When set, ' +
          '`sourceUrl` addresses the object WITHIN that backend as ' +
          '`s3://<bucket>/<key>` (bucket may be omitted to use the registered ' +
          "backend's bucket, i.e. `s3:///<key>` or a bare `<key>`). No external " +
          'credentials are ever supplied inline: the registered endpoint + ' +
          'credentials are reused server-side. Omit for the default source.'
      )
  })
  .strict();

const ingestAcceptedSchema = z.object({
  assetId: z.string(),
  jobId: z.string()
});

// Derive the object key WITHIN a registered external backend's bucket from the
// ingest `sourceUrl` (issue #548). Three accepted forms, all credential-free:
//   - `s3://<bucket>/<key>` — the bucket must match the registered backend's
//     bucket (a mismatch is rejected so a caller cannot redirect a registered
//     credential at an arbitrary bucket);
//   - `s3:///<key>` — empty authority, uses the registered bucket;
//   - a bare `<key>` (no scheme) — uses the registered bucket.
// Returns the leading-slash-stripped key. Throws SourceValidationError (-> 400)
// on an empty key or a bucket mismatch.
export function externalObjectKeyFromSourceUrl(
  sourceUrl: string,
  registeredBucket: string
): string {
  let raw = sourceUrl.trim();
  if (/^s3:\/\//i.test(raw)) {
    const withoutScheme = raw.replace(/^s3:\/\//i, '');
    const slash = withoutScheme.indexOf('/');
    const bucket = slash === -1 ? withoutScheme : withoutScheme.slice(0, slash);
    const key = slash === -1 ? '' : withoutScheme.slice(slash + 1);
    if (bucket && bucket !== registeredBucket) {
      throw new SourceValidationError(
        `s3 bucket "${bucket}" does not match the registered backend bucket`
      );
    }
    raw = key;
  }
  const key = raw.replace(/^\/+/, '');
  if (!key) {
    throw new SourceValidationError('sourceUrl must address an object key within the backend bucket');
  }
  return key;
}

// The Encore job id of the most recent SUCCESSFUL transcode recorded for an
// asset's pipeline executions (issue #739). This is the packager's input handle
// for a package-only run: the packager's work item is `{ jobId, url }` where
// `url` is an Encore job API URL (CONTRACT: `PackagingJob` in
// src/pipeline/packaging.ts:166-174, verified from the packager's
// redisListener.ts; restated in ADR-021-external-s3-endpoint-source-and-packaged
// C3). There is no rendition/bucket-prefix form of that work item, so a
// package-only pipeline can only be built on top of an earlier transcode's job.
//
// `StepExecution.encoreJobId` (src/data/pipeline-repo.ts:43-56, field at :47 —
// "Encore external job ID (transcode steps)") is the recorded handle; it is
// stamped on the transcode step at dispatch (startPipelineExecution below) and
// the step reaches `done` when the callback poller applies a successful
// completion.
// Executions are scanned newest-first by `createdAt` so the freshest transcode —
// the one whose Encore job is most likely still resolvable — is preferred.
// Ordering is by parsed instant, not by string: lexicographic comparison of
// ISO-8601 is only correct for a single fixed UTC offset, and ordering these
// silently wrong would pick a stale transcode's job as the packager's input.
// Unparseable timestamps sort last so they can never displace a usable one.
export function latestCompletedTranscodeEncoreJobId(
  executions: readonly import('../data/pipeline-repo.js').PipelineExecution[]
): string | undefined {
  const instant = (iso: string): number => {
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? -Infinity : ms;
  };
  const newestFirst = [...executions].sort((a, b) => instant(b.createdAt) - instant(a.createdAt));
  for (const execution of newestFirst) {
    // Last matching step wins within one execution: a re-driven execution can
    // carry more than one transcode attempt, and the latest is the live output.
    for (let i = execution.steps.length - 1; i >= 0; i--) {
      const step = execution.steps[i];
      if (step.name === 'transcode' && step.status === 'done' && step.encoreJobId) {
        return step.encoreJobId;
      }
    }
  }
  return undefined;
}

// Resolve the packager's `{ url, instanceId }` input for a completed transcode.
//
// Thin wrapper over the shared resolver in
// src/encore-scaler/packaging-target.ts (CONTRACT: `resolvePackagingTarget`,
// `PackagingTarget = { url: string; instanceId: string }`), which is also used
// by the unpin path in src/routes/internal.ts so both ends of a packaging
// handoff agree on how the instance is identified.
//
// `instanceId` comes back alongside `url` because resolution is only a
// point-in-time check: the caller must PIN that instance against scale-down
// before enqueueing the packaging job (#525 pt.2 —
// src/encore-scaler/packaging-pin.ts, gated in scaler-loop.ts via
// `hasPendingPackaging`). Returning it avoids a second Redis read at the pin
// site — and, since the live `keys.jobInstance` mapping is deleted the moment a
// transcode succeeds, a second read there would resolve nothing at all.
async function resolveEncoreJobUrlForPackaging(
  encoreJobId: string,
  redis: import('ioredis').Redis | undefined
): Promise<PackagingTarget | undefined> {
  return resolvePackagingTarget(redis, encoreJobId);
}

// The scaler-state Valkey of the stack `encoreJobId` was dispatched on: the
// per-stack resolver when wired, else the injected first-stack connection.
async function packagingRedisForJob(
  opts: Pick<AssetsRouterOptions, 'packagingRedis' | 'packagingRedisForJob'>,
  encoreJobId: string
): Promise<import('ioredis').Redis | undefined> {
  if (!opts.packagingRedisForJob) return opts.packagingRedis;
  return opts.packagingRedisForJob(encoreJobId);
}

// The ambient request stack's scaler-state Valkey, for stack-level probes.
async function packagingRedisForStack(
  opts: Pick<AssetsRouterOptions, 'packagingRedis' | 'packagingRedisForStack'>
): Promise<import('ioredis').Redis | undefined> {
  if (!opts.packagingRedisForStack) return opts.packagingRedis;
  return opts.packagingRedisForStack();
}

// ---------------------------------------------------------------------------
// Files-view helpers (issue #119). Pure, derive display fields from object keys
// and manifest URLs. None of these mutate the asset — the endpoint is a read
// projection only.
// ---------------------------------------------------------------------------

// The last path segment of a MinIO object key, used as a human file name (e.g.
// `sources/<id>/master.mp4` -> `master.mp4`). Falls back to the whole key.
// Parse an `s3://bucket/key` URI into its parts. Renditions written by Encore
// carry this format because Encore writes to a configurable S3 output bucket
// that may differ from the source bucket (ADR-001). Returns null for plain
// object keys (no scheme prefix) so callers can use the source-bucket storage.
export function parseS3Uri(uri: string): { bucket: string; key: string } | null {
  const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(uri);
  if (!match) return null;
  return { bucket: match[1], key: match[2] };
}

// Every stored object an asset's purge would REMOVE, as `bucket\u0000key` identities
// (issue #837 review). `objectKey` is a client-settable field on POST /assets and
// PATCH /assets/:id, so two documents can point at the SAME bytes; the purge
// route uses these sets to refuse destroying bytes another document still
// references. A plain key lives in `sourceBucket`; an `s3://bucket/key` rendition
// lives in that bucket (parseS3Uri) — the same bucket resolution
// `purgeArchivedAsset` itself applies (src/pipeline/archived-asset-purge-sweep.ts).
// The packaged-output prefix is NOT included: it is derived from the asset id
// (outputPrefix(asset.id), src/pipeline/packaging.ts) and so cannot be aimed at
// another asset.
function purgeableObjectIdentities(asset: Asset, sourceBucket: string): Set<string> {
  const ids = new Set<string>();
  const add = (rawKey: string | undefined): void => {
    if (!rawKey) return;
    const s3 = parseS3Uri(rawKey);
    ids.add(s3 ? `${s3.bucket}\u0000${s3.key}` : `${sourceBucket}\u0000${rawKey}`);
  };
  add(asset.objectKey);
  for (const rendition of asset.renditions ?? []) add(rendition.objectKey);
  for (const track of asset.subtitleTracks ?? []) add(track.objectKey);
  for (const thumb of asset.thumbnails ?? []) add(thumb);
  // Scaled thumbnail variants (issue #1303) are objects this purge removes too
  // (archived-asset-purge-sweep.ts step 4), so they belong in the ownership
  // comparison. Empty unless the asset was extracted multi-size.
  for (const size of asset.thumbnailSizes ?? []) add(size.objectKey);
  return ids;
}

// Find a DIFFERENT live asset document that references any of the objects this
// purge would destroy (issue #837 review). Pages `list()` over the workspace's
// assets (tombstones are excluded from `list()` by construction — the in-memory
// repo drops the document and the Couch repo filters on `resourceType`), so the
// answer covers every still-restorable document, archived ones included.
// Returns the first collision found, or undefined when the bytes are unshared.
async function findSharedObjectOwner(
  repo: AssetRepository,
  asset: Asset,
  sourceBucket: string
): Promise<{ assetId: string; bucket: string; key: string } | undefined> {
  const mine = purgeableObjectIdentities(asset, sourceBucket);
  if (mine.size === 0) {
    return undefined;
  }
  let offset = 0;
  for (;;) {
    const page = await repo.list({ limit: MAX_LIMIT, offset });
    for (const other of page.items) {
      if (other.id === asset.id) continue;
      for (const identity of purgeableObjectIdentities(other, sourceBucket)) {
        if (mine.has(identity)) {
          const [bucket, key] = identity.split('\u0000');
          return { assetId: other.id, bucket, key };
        }
      }
    }
    if (page.items.length < MAX_LIMIT) break;
    offset += page.items.length;
    if (offset >= page.total) break;
  }
  return undefined;
}

// The publicly reachable origin of THIS API up to (and including) the assets
// router mount point, e.g. `https://api.example/api/v1/assets`. Used to build
// proxy delivery URLs (issue #201). Prefers the configured PUBLIC_BASE_URL
// (12-factor, mirrors how main.ts reads it) joined to the router's own request
// prefix; falls back to a same-origin relative path derived from the incoming
// request when PUBLIC_BASE_URL is unset (local dev without a tunnel). In both
// cases the returned value is the base that `<assetId>/stream/...` is appended
// to, so a manifest's relative segment references resolve back through the proxy.
function assetsBaseUrl(requestUrl: string): string {
  // requestUrl is the full mounted path, e.g. `/api/v1/assets/<id>/delivery`.
  // Strip the query and the trailing `/<id>/delivery` (or any `/<id>/...`) to
  // recover the router prefix (`/api/v1/assets`).
  const pathOnly = requestUrl.split('?')[0];
  const prefix = pathOnly.replace(/\/[^/]+\/[^/]+\/?$/, '');
  const configured = process.env['PUBLIC_BASE_URL']?.replace(/\/+$/, '');
  if (configured) {
    return `${configured}${prefix}`;
  }
  return prefix;
}

// True when `value` is an absolute URL (has a scheme + host a player can fetch),
// false for a bare path like `/openvideocore-packaged/<id>/index.m3u8`. Used by
// the delivery endpoint (issue #341) to decide whether a resolved manifest URL
// is already externally resolvable or must be routed through the stream proxy.
function isAbsoluteUrl(value: string): boolean {
  try {
    // The URL constructor throws on a relative/bare path (no base), so a
    // successful parse means the value carries a scheme + authority.
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

// The absolute-or-relative URL prefix, up to and INCLUDING the `<id>/stream`
// segment (no trailing slash), that a proxied manifest's child references must
// be rewritten against so they resolve back through this route (issue #340).
// `requestUrl` is the full mounted request path, e.g.
// `/api/v1/assets/<id>/stream/v0/playlist.m3u8`; `wildcard` is the object path
// captured by `*` (e.g. `v0/playlist.m3u8`). We strip the wildcard (and its
// leading slash) off the path to recover `.../assets/<id>/stream`, then prefix
// the configured PUBLIC_BASE_URL when set (12-factor; mirrors assetsBaseUrl) so
// the rewritten URLs share the origin the delivery endpoint advertises. Falls
// back to the same-origin relative path when PUBLIC_BASE_URL is unset.
function streamProxyBaseUrl(requestUrl: string, wildcard: string): string {
  const pathOnly = requestUrl.split('?')[0];
  const suffix = wildcard.replace(/^\/+/, '');
  // Remove the wildcard tail (and the slash separating it from `stream`).
  let base = pathOnly;
  if (suffix.length > 0 && base.endsWith(suffix)) {
    base = base.slice(0, base.length - suffix.length);
  }
  base = base.replace(/\/+$/, '');
  const configured = process.env['PUBLIC_BASE_URL']?.replace(/\/+$/, '');
  return configured ? `${configured}${base}` : base;
}

// The real packaged-output prefix (bucket-excluded, NO trailing slash) that the
// `/:id/stream/*` proxy resolves objects under, for issue #503. The packager
// writes every object of a package under a job-nested prefix
// `<assetId>/<packagerJobId>/` (persisted as `packagedOutput.prefix` by issue
// #502), NOT under the historical flat `packaged/<id>` that `outputPrefix`
// returns. This resolves, in order of preference:
//   1. the durable `packagedOutput.prefix` persisted on the asset (#502) —
//      used verbatim (no object-store round-trip);
//   2. the lazy fallback (`resolvePackagedOutput`) for assets packaged BEFORE
//      #502 (no persisted prefix): lists the packaged bucket under `<assetId>/`
//      and derives the newest job prefix. The stack `storageClient` is a
//      `minio.Client` and satisfies the `PackagedObjectLister` surface
//      (listObjectsV2) `resolvePackagedOutput` needs (src/pipeline/packaging.ts);
//   3. the historical flat `outputPrefix(assetId)` (`packaged/<id>`) when the
//      asset has no packaged objects under `<assetId>/` at all — preserves the
//      pre-#502/#503 flat-package layout unchanged.
// `resolvePackagedOutput` returns a trailing-slash prefix; a trailing slash is
// stripped so the returned value composes as `<prefix>/<relative>` like
// `outputPrefix`. Lister errors are swallowed to the flat fallback so a listing
// hiccup degrades to the old behaviour rather than a 500.
async function resolveStreamPrefix(
  asset: { id: string; packagedOutput?: PackagedOutput },
  lister: PackagedObjectLister,
  bucket: string
): Promise<string> {
  try {
    const resolved = await resolvePackagedOutput(asset, lister, bucket);
    if (resolved?.prefix) {
      return resolved.prefix.replace(/\/+$/, '');
    }
  } catch {
    // fall through to the flat prefix below
  }
  return outputPrefix(asset.id);
}

// Deterministic-resolution metadata for the `/delivery` `not_configured` variant
// (issue #506). Surfaces the durable packaged-output location persisted by the
// packager callback (#502) — the packaged bucket, the job-nested prefix the
// packager actually wrote under, and the master HLS/DASH object keys — so a
// client can locate the manifest objects itself when this deployment cannot
// advertise a resolvable playback URL. Returns undefined when the asset has no
// persisted `packagedOutput` block (pre-#502) so the field is simply omitted
// rather than emitting an empty object. NEVER round-trips to object storage: it
// only reflects the verified location already recorded on the asset.
function deliveryResolutionFor(
  asset: { packagedOutput?: PackagedOutput }
): z.infer<typeof deliveryResolutionSchema> | undefined {
  const out = asset.packagedOutput;
  if (!out || !(out.bucket || out.prefix || out.masterHlsKey || out.masterDashKey)) {
    return undefined;
  }
  return {
    ...(out.bucket ? { packagedBucket: out.bucket } : {}),
    ...(out.prefix ? { packagedPrefix: out.prefix } : {}),
    ...(out.masterHlsKey ? { masterHlsKey: out.masterHlsKey } : {}),
    ...(out.masterDashKey ? { masterDashKey: out.masterDashKey } : {})
  };
}

// Which configuration a `not_configured` delivery response is missing (issue
// #860), per delivery mode. Naming the variable is the whole point: the reader
// of the response has to be able to act on it, which is what the removed
// silent proxy fallback prevented.
const MISSING_PUBLIC_ORIGIN = {
  missingConfiguration: ['PACKAGED_PUBLIC_BASE_URL'],
  reason:
    'DELIVERY_MODE=public requires a public origin for the packaged bucket. ' +
    'Set PACKAGED_PUBLIC_BASE_URL to the externally reachable origin serving ' +
    'the packaged bucket (a CDN or the stack MinIO endpoint), or set ' +
    'DELIVERY_MODE=proxy to stream packaged objects back through this API.'
} as const;

const MISSING_API_ORIGIN = {
  missingConfiguration: ['PUBLIC_BASE_URL'],
  reason:
    'DELIVERY_MODE=proxy requires this API to know its own public origin so ' +
    'proxy playback URLs are absolute. Set PUBLIC_BASE_URL to the externally ' +
    'reachable base URL of this API.'
} as const;

// The `not_configured` delivery body (issue #506): the asset HAS packaged
// output but this deployment cannot advertise a fully-resolvable playback URL
// in the delivery mode it is configured for. The response carries NO playable
// `urls.hls`/`urls.dash` so a consuming application never treats it as ready;
// `resolution` carries the persisted packaged prefix + master manifest keys
// (#502) so a client with its own object-store access can resolve the manifest
// objects deterministically, plus the missing-configuration detail (#860) so an
// operator can see what to set. `missing` is emitted even for a pre-#502 asset
// with no persisted `packagedOutput`, since the misconfiguration is a property
// of the deployment, not of the asset.
function notConfiguredDelivery(
  asset: { id: string; packagedOutput?: PackagedOutput },
  expiresAt: string,
  missing?: { missingConfiguration: readonly string[]; reason: string }
): z.infer<typeof deliverySchema> {
  const located = deliveryResolutionFor(asset);
  const resolution =
    located || missing
      ? {
          ...located,
          ...(missing
            ? {
                missingConfiguration: [...missing.missingConfiguration],
                reason: missing.reason
              }
            : {})
        }
      : undefined;
  return {
    assetId: asset.id,
    status: 'not_configured',
    urls: {},
    ...(resolution ? { resolution } : {}),
    expiresAt
  };
}

// The delivery response's optional `drm` block (ADR-008 §9, issue #1266).
//
// A pure PROJECTION of the persisted `AssetDrm` (src/data/asset-repo.ts:494-522)
// — no parameter-store read, no provider call, no I/O of any kind, so an
// unprotected or flag-off delivery response costs exactly what it did before.
//
// Returns undefined (so the caller omits the key entirely rather than sending
// `null` or `{}`) unless BOTH hold:
//   - `DRM_ENABLED` is on. Checked at CALL time via the shared `drmEnabled()`
//     gate, never cached. With the flag off `fromAssetDocument` does not even
//     read the persisted block onto the domain object (src/data/asset-document.ts:963),
//     so this is the second independent gate, not the only one.
//   - `drm.status === 'protected'`. A `pending` / `failed` / `unsupported`
//     protection has no encrypted package to signal, and advertising key
//     systems for clear output would make a player fail where it would
//     otherwise play. The lifecycle detail of those states is what
//     `GET /:id/drm` is for.
//
// NO KEY MATERIAL (ADR-008 D4): `keyIds` carries the key IDENTIFIERS persisted
// on the asset, deduplicated (one key may bind several track groups) and in
// first-seen order so the value is deterministic. `AssetDrm` has no `key`
// member, so there is nothing else here to leak.
function deliveryDrmFor(
  asset: { drm?: AssetDrm }
): z.infer<typeof deliveryDrmSchema> | undefined {
  if (!drmEnabled()) return undefined;
  const drm = asset.drm;
  if (!drm || drm.status !== 'protected') return undefined;
  const keyIds = [...new Set(drm.keyIds.map((k) => k.keyId))];
  return {
    scheme: drm.scheme,
    systems: drm.systems.map((system) => {
      const licenceUrl = drm.licenceUrls?.[system];
      return {
        system,
        ...(licenceUrl !== undefined ? { licenceUrl } : {}),
        ...(drm.certificateUrl !== undefined
          ? { certificateUrl: drm.certificateUrl }
          : {})
      };
    }),
    keyIds
  };
}

// Content-Type for a packaged object served through the proxy route (issue
// #201), inferred from its extension. Covers the CMAF/HLS/DASH file types the
// packager emits; unknown types fall back to a generic binary stream so the
// player still receives the bytes.
function contentTypeForPackagedObject(relativePath: string): string {
  const lower = relativePath.toLowerCase();
  if (lower.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl';
  if (lower.endsWith('.mpd')) return 'application/dash+xml';
  // CMAF media segments (fragmented .m4s / .cmf*) use the ISO segment media type
  // (RFC 8216 / ISO BMFF); a whole `.mp4` (e.g. a single-file init or the DASH
  // init segment) is served as a plain MP4 container.
  if (
    lower.endsWith('.m4s') ||
    lower.endsWith('.cmfv') ||
    lower.endsWith('.cmfa') ||
    lower.endsWith('.cmft')
  ) {
    return 'video/iso.segment';
  }
  if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'video/mp4';
  if (lower.endsWith('.m4a')) return 'audio/mp4';
  if (lower.endsWith('.ts')) return 'video/mp2t';
  if (lower.endsWith('.vtt')) return 'text/vtt';
  return 'application/octet-stream';
}

// Buffer a Readable object body into a UTF-8 string. Used only for manifests
// (small text files) served through the proxy delivery route, which are rewritten
// before sending (issue #340). Segment bodies are NEVER buffered — they stream
// through untouched — so this stays bounded to manifest-sized payloads.
async function readStreamToString(
  stream: import('stream').Readable
): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Parse a single-range HTTP `Range` header of the form `bytes=<start>-<end>`
// against a known object `size`, returning the resolved inclusive byte offsets.
// Supports the three RFC 7233 single-range forms the players emit for CMAF
// segment fetches:
//   - `bytes=START-END`  -> [START, END]
//   - `bytes=START-`     -> [START, size-1] (open-ended tail)
//   - `bytes=-SUFFIX`    -> last SUFFIX bytes -> [size-SUFFIX, size-1]
// Returns { unsatisfiable: true } when the range is well-formed but lies outside
// the object (the route maps this to 416). Returns undefined when the header is
// absent or not a single byte-range we can honor, so the caller streams the
// whole object with 200 (a correct, if unoptimised, response).
function parseByteRange(
  rangeHeader: string | undefined,
  size: number
): { start: number; end: number } | { unsatisfiable: true } | undefined {
  if (!rangeHeader) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return undefined;
  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return undefined;

  let start: number;
  let end: number;
  if (rawStart === '') {
    // Suffix range: final N bytes.
    const suffix = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return undefined;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number.parseInt(rawStart, 10);
    end = rawEnd === '' ? size - 1 : Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined;
  }

  if (start > end || start >= size) {
    return { unsatisfiable: true };
  }
  // Clamp the end to the last byte so an over-long range still resolves.
  return { start, end: Math.min(end, size - 1) };
}

function fileNameFromKey(key: string): string {
  const trimmed = key.replace(/\/+$/, '');
  const segment = trimmed.slice(trimmed.lastIndexOf('/') + 1);
  return segment || key;
}

// Container format inferred from an object key's file extension (e.g.
// `.../master.mp4` -> `mp4`). Asset renditions and source keys do not carry an
// explicit format field, so it is derived from the stored key. Returns an empty
// string when the key has no extension (schema `format` stays a plain string).
function formatFromKey(key: string): string {
  const name = fileNameFromKey(key);
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) {
    return '';
  }
  return name.slice(dot + 1).toLowerCase();
}

// Find the resolved output location of the most recent pipeline execution that
// relocated this asset's packaged output to a per-execution destination override
// (issue #208/#210). Reuses the same `listByAsset` lookup the pipeline routes
// use (assets.ts /:id/executions), which returns executions ascending by
// createdAt; we scan from newest to oldest and return the first
// `resolvedOutputLocation` we find. Returns undefined when no execution
// relocated (no override was used), in which case delivery falls back to the
// instance-default manifest URLs (existing behaviour unchanged).
async function latestRelocatedLocation(
  pipelineRepository: PipelineRepository,
  assetId: string
): Promise<{ bucket: string; prefix: string } | undefined> {
  const executions = await pipelineRepository.listByAsset(assetId);
  for (let i = executions.length - 1; i >= 0; i--) {
    const loc = executions[i].resolvedOutputLocation;
    if (loc) {
      return loc;
    }
  }
  return undefined;
}

// Normalize an object-key or key-prefix so it NEVER embeds the bucket name as
// its first path segment (issue #342). Object keys in open-videocore follow a
// single convention: the bucket is carried SEPARATELY (as the storage binding),
// never inside the key. Rendition `objectKey` (exposed as `s3Uri.key`) and the
// proxy `/:id/stream/*` route (`outputPrefix(id)/...`) already obey this, but
// packaged `objectKeyPrefix` — derived from a stored manifest URL whose path is
// `/<packagedBucket>/packaged/<id>/index.m3u8` — historically kept the bucket as
// its leading segment, causing off-by-one path errors when the proxy/delivery
// handlers construct keys.
//
// This is also the BACK-COMPAT read shim: assets packaged before #342 persisted
// the bucket-embedded prefix, so we strip a leading `<bucket>/` here at read time
// (in ADDITION to normalizing new writes) so already-packaged assets keep
// resolving. Stripping is guarded on the KNOWN packaged bucket only — an
// unrelated leading segment that merely resembles a bucket is left untouched.
function stripBucketPrefix(key: string, bucket: string): string {
  const clean = key.replace(/^\/+/, '');
  if (!bucket) return clean;
  const prefix = `${bucket.replace(/^\/+|\/+$/g, '')}/`;
  return clean.startsWith(prefix) ? clean.slice(prefix.length) : clean;
}

// Derive the object-key prefix backing a streaming package from its manifest
// URL — the manifest's parent "directory" (e.g.
// `https://minio/packaged/<id>/hls/master.m3u8` -> `packaged/<id>/hls/`). The
// URL path is used when parseable; otherwise the raw string is treated as a
// path. Segment objects live under this prefix. The bucket, if present as the
// leading path segment, is stripped so the returned prefix follows the
// bucket-excluded convention (issue #342); pass the effective packaged bucket.
function objectKeyPrefixFromManifest(manifestUrl: string, bucket: string): string {
  let path = manifestUrl;
  try {
    path = new URL(manifestUrl).pathname;
  } catch {
    // Not an absolute URL; treat the value itself as a path.
  }
  path = stripBucketPrefix(path, bucket);
  const lastSlash = path.lastIndexOf('/');
  return lastSlash >= 0 ? path.slice(0, lastSlash + 1) : '';
}

// Derive the full object KEY (path + manifest filename, no leading slash) from a
// stored manifest URL — e.g. `https://minio/packaged/<id>/index.m3u8` ->
// `packaged/<id>/index.m3u8`. Used to re-host a stored (proxied/MinIO) manifest
// URL against an external object-store / CDN origin (issue #213) while keeping
// the deterministic manifest name. A query string, if any, is dropped: delivery
// URLs must never carry signed/credential query params. The internal packaged
// bucket, if present as the leading path segment, is stripped so the returned
// key follows the bucket-excluded convention (issue #342) — the external origin
// (`packagedBase`) already carries its own bucket, so leaving the internal
// bucket in would double it (`<endpoint>/<extBucket>/<packagedBucket>/...`).
function objectKeyFromManifest(manifestUrl: string, bucket: string): string {
  let path = manifestUrl;
  try {
    path = new URL(manifestUrl).pathname;
  } catch {
    // Not an absolute URL; treat the value itself as a path (strip any query).
    const q = path.indexOf('?');
    if (q >= 0) path = path.slice(0, q);
  }
  return stripBucketPrefix(path, bucket);
}

export const assetsRouter: FastifyPluginAsync<AssetsRouterOptions> = async (fastify, opts) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // 401 presence gate (ADR-018 decision 5, issue #711). Registered plugin-scoped
  // and BEFORE the authorisation hook so it runs first: an anonymous request is
  // rejected 401 (missing bearer token) before any role/action decision. This is
  // the `authenticate` preHandler decorated by registerAuth (src/auth/middleware.ts),
  // which resolves request.authenticated via the pure presence gate requireAuth
  // (src/auth/workspace.ts) — it admits ANY bearer token (the OSC auth wall
  // authenticated it upstream) and does NOT resolve a per-request workspace, so it
  // does not reintroduce the scoping b9da6f3/#64 removed. Distinct from the 403
  // role gate below (middleware.ts:44 vs authorize.ts:99). Fastify runs preHandler
  // hooks in registration order, so this MUST precede the authorisation hook.
  app.addHook('preHandler', authGate(app));

  // Router-layer method→action authorisation gate (ADR-018 decision 2, seam 1;
  // issue #554). Registered plugin-scoped so it runs on EVERY asset route
  // (Fastify encapsulation) before the handler: it derives the action from the
  // HTTP method (GET/HEAD→read, POST/PUT/PATCH→write, DELETE→delete) and calls
  // authorize(role, 'asset'). Denials are a fail-closed 403 with the stable
  // AUTHZ_FORBIDDEN_ERROR reason code, distinct from the 401 presence gate
  // (decision 5). Per ADR-018 decision 4 each asset is authorised independently
  // against the caller's workspace role — no cascade from any collection.
  app.addHook('preHandler', resourceAuthorizationPreHandler('asset'));

  const repo = opts.repository ?? new InMemoryAssetRepository();
  const jobs = opts.jobRepository ?? new InMemoryJobRepository();
  const comments = opts.commentRepository ?? new InMemoryCommentRepository();
  const runner = opts.runPull ?? runPull;
  const extractRunner = opts.extract ?? extractTechnicalMetadata;
  const subtitleRunner = opts.generateSubtitles ?? generateSubtitles;
  const sceneDetectRunner = opts.detectScenes ?? detectScenes;
  const thumbnailRunner = opts.extractThumbnails ?? extractThumbnails;
  const rewrapRunner = opts.rewrap ?? rewrap;
  const clipRunnerOrchestrator = opts.clip ?? runClip;
  const storageFor = opts.storageFor;
  // Best-effort audit emitter (issue #564). Undefined => mutations run un-audited.
  const audit = opts.audit;
  // Live read of the effective archived-asset retention window (issue #1034).
  // Called per request so the derived `retention` member reflects a hot-swapped
  // PATCH /api/v1/retention/config; falls back to the env var main.ts boots from.
  const retentionMsNow = opts.retentionMs ?? archiveRetentionMsFromEnv;

  // Attach the derived, read-only `retention` window to an asset about to be
  // serialized through `assetSchema` (issue #1034). A no-op for any asset that
  // is not `archived`: assetRetentionWindow returns undefined and the response
  // simply carries no `retention` member (the field is optional, so this stays
  // additive and non-breaking for every existing client). Nothing is persisted —
  // the window is projected from the asset's own statusHistory plus the live
  // instance-global policy at read time.
  function withRetentionWindow(asset: Asset): Asset & { retention?: AssetRetentionWindow } {
    const retention = assetRetentionWindow(asset, retentionMsNow());
    return retention ? { ...asset, retention } : asset;
  }

  // THE seam every `assetSchema` response goes through (issue #1362). It
  // composes the two derived, read-only projections — the archived-asset
  // `retention` window (issue #1034, above) and per-tag `tagInfo` — so a stored
  // asset is serialized the same way from every route instead of each handler
  // remembering which projections exist. Nothing is persisted and the stored
  // asset is never mutated: both members are computed from the asset itself.
  //
  // Unlike `withRetentionWindow` alone, this is applied to the creation (201)
  // responses too: a create may carry `tags` (POST / with `tags`, clip, export),
  // so those bodies need `tagInfo` for the same reason the reads do. The
  // retention half stays a no-op there — a newly created asset is never
  // `archived` — so adding them changes nothing about `retention`.
  function assetRead(
    asset: Asset
  ): Asset & { retention?: AssetRetentionWindow; tagInfo?: TagInfoEntry[] } {
    const withRetention = withRetentionWindow(asset);
    const tagInfo = tagInfoFor(asset);
    return tagInfo ? { ...withRetention, tagInfo } : withRetention;
  }

  // Best-effort operational log sink (issue #995). Undefined => pipeline steps
  // run without appending to the log store GET /api/v1/logs reads.
  const pipelineLog = opts.pipelineLog;

  // Resolve the scaler/Encore context key for a transcode request (issue #615).
  // The scaler auto-scaler partitions its Encore pool, Valkey queue keys, and
  // MinIO S3-endpoint resolution by this context string (encodeEncoreJobId's
  // contextId — see pipeline/transcode.ts). Pre-#615 this was the fixed
  // DEPLOYMENT_CONTEXT, so every transcode routed to whichever stack was
  // provisioned first. We now key by the EFFECTIVE stack identity the per-stack
  // resolver reports for THIS request's X-Stack-Name, so a request against a
  // healthy named stack reaches that stack regardless of provisioning order.
  // Falls back to DEPLOYMENT_CONTEXT when no resolver is wired (tests /
  // env-override) or when it resolves undefined (no provisioned stack), leaving
  // single-stack behaviour byte-identical.
  async function transcodeContext(request: import('fastify').FastifyRequest): Promise<string> {
    return (await transcodeStackIdentity(request)).contextId;
  }

  // The control plane's stack identity for this request (issue #1058).
  // `contextId` is what keys the scaler (unchanged); `resolved` is the stack
  // NAME the resolver reported, or undefined when no resolver is wired or no
  // stack is provisioned — the two cases where there is no identity to compare.
  async function transcodeStackIdentity(
    request: import('fastify').FastifyRequest
  ): Promise<{ contextId: string; resolved: string | undefined }> {
    if (!opts.resolveStackContext) return { contextId: DEPLOYMENT_CONTEXT, resolved: undefined };
    const header = request.headers['x-stack-name'];
    const requested = typeof header === 'string' && header.length > 0 ? header : undefined;
    const resolved = await opts.resolveStackContext(requested);
    return { contextId: resolved ?? DEPLOYMENT_CONTEXT, resolved };
  }

  // Fail loud when the data plane and the transcode control plane resolved
  // DIFFERENT stacks (issue #1058). The source bytes live wherever the data
  // plane wrote them (`request.connections`, keyed by the request's stack since
  // this issue's fix); the transcoder is created with the S3 endpoint of the
  // stack the control plane resolved. If those two identities disagree, the
  // transcoder reads a bucket of the same literal name on the wrong instance and
  // reports an indistinguishable 404 — so we refuse to submit instead.
  //
  // Compares stack IDENTITY, never endpoint hostnames: the transcoder correctly
  // uses the in-cluster address while the API uses the public ingress for the
  // same instance (issue #991), so hostnames legitimately differ.
  function stackRoutingMismatch(
    request: import('fastify').FastifyRequest,
    controlPlaneStack: string | undefined
  ): { dataPlaneStack: string; controlPlaneStack: string } | undefined {
    const dataPlaneStack = request.connections?.stackName;
    if (!dataPlaneStack || !controlPlaneStack) return undefined;
    if (dataPlaneStack === controlPlaneStack) return undefined;
    return { dataPlaneStack, controlPlaneStack };
  }

  // Reject a caller-supplied profile name the profile store does not hold
  // (issue #1022). The transcoding service resolves `profile` against its own
  // index and FAILS the job with "Could not find location for profile <name>!"
  // when the name is absent (ProfileService.getProfile —
  // github.com/svt/encore, encore-common/.../service/profile/ProfileService.kt,
  // fetched 2026-10-05); the index it loads is exactly this store, served at GET
  // /api/v1/profiles/index.yml (src/routes/profiles.ts:131-180). So a name this
  // store does not hold cannot resolve, and submitting it only converts a
  // typo into a job that dies after dispatch. We answer a 400 at submit time
  // instead.
  //
  // Returns undefined (allow) when:
  //   - no name was supplied (the submit path's own default applies, and a
  //     deployment whose store has not been seeded must still be able to
  //     transcode — that case stays permissive, as it did before);
  //   - no profile store is wired on this deployment (nothing to check against);
  //   - the store is UNREACHABLE — `resolveProfileYaml` reports
  //     `store-unreachable` (src/pipeline/resolve-profile-yaml.ts:33-36) and we
  //     keep the pre-existing permissive behaviour rather than turning a store
  //     outage into a blanket rejection of every transcode.
  async function unknownProfileReason(
    profileName: string | undefined,
    log: { warn: (obj: unknown, msg?: string) => void }
  ): Promise<string | undefined> {
    if (!profileName || !opts.profileRepository) return undefined;
    const resolution = await resolveProfileYaml(opts.profileRepository, profileName);
    if (resolution.status === 'found') return undefined;
    if (resolution.status === 'store-unreachable') {
      log.warn(
        { err: resolution.error, profileName },
        'profile existence check skipped: profile store unreachable (issue #1022)'
      );
      return undefined;
    }
    return `profile "${profileName}" is not registered on this deployment — list the available profiles with GET /api/v1/profiles, or register this one with POST /api/v1/profiles before submitting`;
  }

  // The single submit-time routing assertion for any path that dispatches a
  // transcode (issues #1058 and #1093). Returns the refusal to send, or
  // undefined when the request is correctly routed — which is every
  // single-stack, env-override and no-resolver deployment, whose behaviour is
  // therefore unchanged.
  //
  // TWO independent splits, both of which end as the same indistinguishable
  // missing-object error from the transcoder (every stack's source bucket
  // carries the identical literal name, routes/provision.ts), and both answered
  // with the same 409 `stack_routing_mismatch` so the client contract is one
  // error code:
  //
  //   1. DOCUMENTS vs control plane (issue #1058): the stack the asset/job
  //      documents were resolved from (WorkspaceConnections.stackName) is not
  //      the stack the transcoder will be created against.
  //   2. REQUEST CREDENTIAL vs control plane — DEFENCE IN DEPTH, not the #1093
  //      mitigation. `WorkspaceConnections.s3Config` is tagged with the stack
  //      identity it was built for, and that tag is compared here. Today the
  //      tag and `connections.stackName` are set from the same local at every
  //      producer (workspace-stack.ts buildConnectionsFromStack /
  //      buildEnvConnections / buildInMemoryConnections), so after check (1) has
  //      passed this one cannot fire on any path that exists now. It is kept
  //      because the credential is carried, cached, re-read from the resolver
  //      cache and handed to runner factories separately from the document
  //      connections — a future path that rebuilds or injects an s3Config can
  //      break that equality, and this catches it at the edge for the cost of a
  //      string compare.
  //
  //      The PRODUCTION-REACHABLE #1093 mis-route is NOT visible from here: the
  //      credential the spawned transcoder is actually created with is resolved
  //      by services/encore-s3-config.ts resolveEncoreS3Config, from the
  //      parameter store, against the routed stack key — never from
  //      request.connections. That resolver now refuses the first-provisioned
  //      substitution itself (ObjectStoreStackMismatchError), and the submit
  //      path below maps that refusal onto this same 409.
  //
  // Both compare stack IDENTITY, never endpoint hostnames: the transcoder uses
  // the in-cluster address while the API uses the public ingress for the SAME
  // instance (issue #991), so hostnames legitimately differ.
  function transcodeRoutingRefusal(
    request: import('fastify').FastifyRequest,
    controlPlaneStack: string | undefined
  ): { message: string; logFields: Record<string, unknown>; logMessage: string } | undefined {
    const documents = stackRoutingMismatch(request, controlPlaneStack);
    if (documents) {
      return {
        message: `the source object was written to stack "${documents.dataPlaneStack}" but the transcoder would be created against stack "${documents.controlPlaneStack}" — both stacks use the same bucket name, so the transcode would fail with an indistinguishable 404. Retry naming one stack consistently via X-Stack-Name.`,
        logFields: {
          reason: 'documents',
          dataPlaneStack: documents.dataPlaneStack,
          controlPlaneStack: documents.controlPlaneStack
        },
        logMessage:
          'refusing to dispatch a transcode: the source bytes and the transcoder resolve different stacks (issue #1058)'
      };
    }
    const credential = objectStoreStackMismatch(
      request.connections?.s3Config,
      controlPlaneStack
    );
    if (credential) {
      return {
        message: objectStoreStackMismatchMessage(credential),
        logFields: {
          reason: 'request-object-store-credential',
          expectedStack: credential.expectedStack,
          actualStack: credential.actualStack,
          // Endpoint HOST only — the resolved secret is never logged.
          actualEndpointHost: credential.actualEndpointHost
        },
        logMessage:
          'refusing to dispatch a transcode: the resolved object-store credential belongs to a different stack than the request routes to (issue #1093)'
      };
    }
    return undefined;
  }

  // Resolve whether a named transcode profile can execute on this platform tier
  // (issue #286). Returns a human message when the profile is a stored GPU-only
  // (NVENC/CUDA) profile that cannot run on OSC's CPU-only Encore instances, so
  // the caller can reject with a clear 422 instead of submitting an unrunnable
  // job. Returns undefined (allow) when: no profile store is wired; no profile
  // name was given (preset defaults handle it); the named profile is unknown to
  // the store (forwarded verbatim as before — Encore resolves or rejects it); or
  // the named profile is runnable.
  async function unrunnableProfileReason(profileName: string | undefined): Promise<string | undefined> {
    if (!profileName || !opts.profileRepository) return undefined;
    const stored = await opts.profileRepository.get(profileName);
    if (!stored) return undefined;
    if (isProfileRunnable(stored.yaml)) return undefined;
    return `profile "${profileName}" requires GPU (NVENC/CUDA) hardware encoding, which is not available on this platform — choose a CPU-encoded profile`;
  }

  // Resolve whether a named transcode profile declares colour signalling that is
  // not carriable at its pixel format (issue #377): e.g. an 8-bit stream tagged
  // PQ/HLG or BT.2020, HDR10 mastering metadata on a non-PQ output, or mastering
  // metadata on an HLG output. Returns a human message naming both offending
  // values so the caller can reject with a clear 422 BEFORE an encode is paid
  // for, rather than shipping a mistagged output. Returns undefined (allow) when
  // no profile store is wired, no profile name was given, the named profile is
  // unknown to the store (forwarded verbatim — Encore resolves or rejects it),
  // or the profile's colour signalling is carriable (including legitimate 10-bit
  // SDR and genuine HDR10/HLG profiles).
  async function uncarriableColourReason(profileName: string | undefined): Promise<string | undefined> {
    if (!profileName || !opts.profileRepository) return undefined;
    const stored = await opts.profileRepository.get(profileName);
    if (!stored) return undefined;
    const check = validateProfileColourSignalling(stored.yaml);
    if (check.ok) return undefined;
    return `profile "${profileName}" declares colour signalling that is not carriable at its pixel format — ${check.reason}`;
  }

  // Fire-and-forget technical metadata extraction (issue #6). Detached, never
  // blocks the caller, and the extractor itself never throws (records failures
  // on the asset). No-op when the probe runner or object storage is not
  // configured. Returns true when an extraction was actually kicked off.
  //
  // `storage` lets a caller hand in a WorkspaceStorage it already resolved
  // instead of resolving a fresh one here. Callers that run INSIDE the request
  // can omit it — `storageFor()` reads the resolver cache entry the onRequest
  // hook just warmed for this request's stack (issue #1058). A caller that
  // reaches this AFTER the request's work has settled must pass the handle,
  // because `makeRequestScopedStorageFactory` is a cache read and the entry can
  // age past the resolver TTL (`CACHE_TTL_MS`, services/workspace-stack.ts)
  // during a long transfer — after which the factory THROWS rather than
  // returning the wrong stack. Same reason, and the same shape, as
  // `onObjectStored(assetId, objectKey, storage?)` (routes/asset-upload.ts:83).
  //
  // `stackName` is the DURABLE stack identity read off the asset (or the job
  // that produced it) — `Asset.stackName` / `Job.stackName` (issue #1097). The
  // extractor re-enters it so a detached extraction resolves the right stack's
  // repositories even once the ambient request context is gone. Omit it and the
  // extractor keeps today's behaviour (ambient context, else first-listed stack).
  //
  // `request` is only needed for the OPTIONAL waveform step (issue #1387), whose
  // runner factory is built from `request.connections` — request-scoped state
  // captured synchronously here, exactly as `triggerThumbnail` does, so it stays
  // correct for a non-default `x-stack-name` even when the extraction itself
  // settles in a detached continuation. Omit it and the waveform step simply
  // does not run; extraction is unchanged.
  function triggerExtraction(
    assetId: string,
    objectKey: string,
    externalSource?: ExternalProbeSource,
    storage?: WorkspaceStorage,
    stackName?: string,
    request?: import('fastify').FastifyRequest
  ): boolean {
    if (!opts.probe || !storageFor) {
      return false;
    }
    const extractStorage = storage ?? storageFor();
    void extractRunner(
      {
        assetId,
        objectKey,
        ...(externalSource ? { externalSource } : {}),
        ...(stackName ? { stackName } : {})
      },
      {
        assets: repo,
        storage: extractStorage,
        probe: opts.probe,
        stackLog: app.log,
        ...(request ? waveformHook(extractStorage, request) : {}),
        ...opts.extractDeps
      }
    );
    return true;
  }

  // The waveform hook handed to the extractor (issue #1387): dispatched detached
  // after a SUCCESSFUL probe, with the storage handle the extraction itself used
  // (so the payloads land on the same stack as the source bytes).
  //
  // Returns `{}` — no hook at all — when the step is not configured for this
  // deployment, or when the stack this request resolved has no object-store
  // credentials to build the ffmpeg-s3 job body from. An unresolvable factory is
  // logged and skipped, never thrown: this is a fire-and-forget optional step,
  // and throwing here would fail the extraction it hangs off.
  //
  // The WAVEFORM_ENABLED flag is NOT checked here; `generateWaveforms` checks it
  // and returns an empty index without minting a URL or creating a job, so the
  // off path stays in one place.
  function waveformHook(
    storage: WorkspaceStorage,
    request: import('fastify').FastifyRequest
  ): Pick<ExtractDeps, 'waveform'> {
    if (!opts.waveformStep) return {};
    let step: WaveformStepRunner;
    try {
      step = resolveRunnerOption(
        opts.waveformStep,
        requestRunnerS3Config(request),
        'waveformStep'
      );
    } catch (err) {
      if (err instanceof RunnerFactoryUnresolvedError) {
        request.log.error({ err }, 'skipping waveform step: runner factory could not be resolved');
        return {};
      }
      throw err;
    }
    const waveformRunner = opts.generateWaveforms ?? generateWaveforms;
    return {
      waveform: (params) => {
        void waveformRunner(params, {
          storage,
          run: step,
          logger: { warn: (...a: unknown[]) => request.log.warn({ waveform: a }, 'waveform step') },
          ...opts.waveformDeps
        });
      }
    };
  }

  // Synchronous re-drive of technical metadata extraction (issue #281). Unlike
  // triggerExtraction (fire-and-forget), this AWAITS the extractor so the caller
  // observes the settled outcome. Used by the re-drive path of
  // POST /:id/extract-metadata to recover an asset wedged in `processing` with a
  // `technicalMetadataError`: on success the extractor clears the error,
  // populates `technicalMetadata`, and advances `processing -> ready`. The
  // extractor never throws (it records failures on the asset), so callers read
  // back the asset to learn whether recovery succeeded. Assumes probe + storage
  // are configured (the route checks this before calling).
  //
  // `request` carries the SAME optional waveform step as `triggerExtraction`
  // (issue #1387, PR #1410 review finding A). The re-drive is a re-probe, so it
  // must refresh `waveform/<assetId>/index.json` too — otherwise a recovered
  // asset gets fresh `technicalMetadata` while the stored index keeps the
  // previous probe's tuple and its orphan payloads are never reconciled, which
  // is exactly the invariant osc-waveform.ts / waveform.ts claim is structural.
  // The storage handle is hoisted into a local and shared with the hook so the
  // payloads land on the same stack as the probed source bytes. Omit `request`
  // and the waveform step simply does not run; extraction is unchanged.
  async function runExtractionSync(
    assetId: string,
    objectKey: string,
    stackName?: string,
    request?: import('fastify').FastifyRequest
  ): Promise<void> {
    if (!opts.probe || !storageFor) {
      return;
    }
    const extractStorage = storageFor();
    await extractRunner(
      { assetId, objectKey, ...(stackName ? { stackName } : {}) },
      {
        assets: repo,
        storage: extractStorage,
        probe: opts.probe,
        stackLog: app.log,
        ...(request ? waveformHook(extractStorage, request) : {}),
        ...opts.extractDeps
      }
    );
  }

  // Fire-and-forget auto-subtitle generation for a pipeline step (issue #114).
  // Detached, never blocks the caller, and the generator itself never throws
  // (records failures on the asset as `subtitlesError`). No-op when the OSC
  // auto-subtitles service or object storage is not configured — consistent with
  // the OPTIONAL, opt-in nature of the step. Returns `{ started: true }` when a
  // generation was actually kicked off; otherwise `{ started: false, reason }`
  // naming WHY it was skipped (issue #789), so the caller can report the step as
  // `skipped` rather than `done` and record the reason on the asset.
  function triggerSubtitles(assetId: string, objectKey: string, request: import('fastify').FastifyRequest): OptionalStepOutcome {
    // Activation is derived from the ACTIVE stack record (issue #217): the
    // resolver builds the generator from StackConfig.autoSubtitlesInstanceName
    // and exposes it on request.connections, so a freshly provisioned service is
    // picked up on the next run with no restart. An injected opts.subtitle
    // Generator (tests) still wins. Absent => skip gracefully (fire-and-forget).
    const generate = opts.subtitleGenerator ?? request.connections?.subtitleGenerator;
    if (!generate) {
      return { started: false, reason: SUBTITLES_UNCONFIGURED_REASON };
    }
    if (!storageFor) {
      return { started: false, reason: SUBTITLES_NO_STORAGE_REASON };
    }
    void subtitleRunner(
      { assetId, objectKey },
      {
        assets: repo,
        storage: storageFor(),
        generate,
        ...opts.subtitleDeps
      }
    );
    return { started: true };
  }

  // Fire-and-forget scene/shot detection for a pipeline step (issue #115).
  // Detached, never blocks the caller, and the detector itself never throws
  // (records failures on the asset as `sceneDetectionError`). No-op when scene
  // detection is not activated for the stack or object storage is not configured —
  // consistent with the OPTIONAL, opt-in nature of the step. Returns
  // `{ started: true }` when a detection was actually kicked off; otherwise
  // `{ started: false, reason }` naming WHY it was skipped (issue #789), so the
  // caller can report the step as `skipped` rather than `done` and record the
  // reason on the asset.
  function triggerSceneDetect(assetId: string, objectKey: string, request: import('fastify').FastifyRequest): OptionalStepOutcome {
    // Activation is derived from the ACTIVE stack record (issue #217): the
    // resolver builds the detector when StackConfig.sceneDetectEnabled (or the
    // legacy sceneDetectInstanceName) is set and
    // exposes it on request.connections, so a newly activated step is
    // picked up on the next run with no restart. An injected opts.sceneDetector
    // (tests) still wins. Absent => skip gracefully (fire-and-forget).
    const detect = opts.sceneDetector ?? request.connections?.sceneDetector;
    if (!detect) {
      return { started: false, reason: SCENE_DETECT_UNCONFIGURED_REASON };
    }
    if (!storageFor) {
      return { started: false, reason: SCENE_DETECT_NO_STORAGE_REASON };
    }
    void sceneDetectRunner(
      { assetId, objectKey },
      {
        assets: repo,
        storage: storageFor(),
        detect,
        ...opts.sceneDetectDeps
      }
    );
    return { started: true };
  }

  // Record on the asset WHY an optional step was skipped (issue #789).
  //
  // The skip reason lands in the same field the step's runner uses for a failed
  // attempt — `subtitlesError` / `sceneDetectionError` (AssetRepository
  // UpdateAssetInput, src/data/asset-repo.ts) — so a caller reading the asset
  // always finds an explanation for a missing subtitle track / missing
  // sceneMetadata, whether the step failed or never ran. Neither field changes
  // the asset's lifecycle status, and writing `sceneDetectionError` leaves
  // `sceneMetadata` untouched (asset-repo update semantics).
  //
  // BEST-EFFORT: a failed write is logged and swallowed. A skip is not a
  // pipeline failure, so this must never throw into the execute loop's
  // try/catch and turn an unconfigured optional step into a failed execution.
  async function recordOptionalStepSkip(
    step: 'subtitles' | 'scene-detect',
    assetId: string,
    reason: string,
    request: import('fastify').FastifyRequest
  ): Promise<void> {
    try {
      await repo.update(
        assetId,
        step === 'subtitles' ? { subtitlesError: reason } : { sceneDetectionError: reason }
      );
    } catch (err) {
      request.log.warn({ err, assetId, step }, 'failed to record optional pipeline step skip reason');
    }
  }

  // MinIO coordinates a runner factory is built from, assembled from the stack
  // this request resolved to (WorkspaceConnections.s3Config / .sourceBucket,
  // src/services/workspace-stack.ts:118/116). Undefined when the stack carries
  // no s3Config, which only matters for a factory option.
  function requestRunnerS3Config(request: import('fastify').FastifyRequest) {
    return runnerS3Config(
      request.connections?.s3Config,
      request.connections?.sourceBucket ?? DEFAULT_SOURCE_BUCKET
    );
  }

  // Single resolution point for the thumbnail / re-wrap / clip runner options
  // (issue #838). A plain injected runner passes straight through; a tagged
  // factory is built from this request's s3Config. When the option is a factory
  // and the stack resolved no s3Config there is nothing to build a runner from,
  // so the route answers 501 not_configured rather than calling the factory as
  // if it were the runner and dispatching no OSC job at all.
  //
  // Returns undefined once the 501 has been sent, matching the
  // `requireSourceObject(asset, reply)` convention used above.
  function resolveConfiguredRunner<T extends (...args: never[]) => unknown>(
    option: RunnerOption<T>,
    optionName: string,
    request: import('fastify').FastifyRequest,
    reply: import('fastify').FastifyReply
  ): T | undefined {
    try {
      return resolveRunnerOption(option, requestRunnerS3Config(request), optionName);
    } catch (err) {
      if (err instanceof RunnerFactoryUnresolvedError) {
        request.log.error({ err, option: optionName }, 'runner factory could not be resolved');
        void reply.code(501).send({ error: 'not_configured', message: err.message });
        return undefined;
      }
      throw err;
    }
  }

  // Fire-and-forget thumbnail extraction for a pipeline step. Uses a default
  // poster-frame timecode (1s in). No-op when thumbnails are not configured.
  //
  // Returns false (step recorded as not started) when the extractor is a
  // factory the stack cannot supply credentials for — the same explicit failure
  // the thumbnail route turns into a 501. It is logged at error level rather
  // than thrown because this is a fire-and-forget pipeline step: throwing here
  // would fail the whole execution, which an unconfigured optional step must
  // never do.
  //
  // `storage` has exactly the meaning it has on `triggerExtraction` above
  // (issue #1051 review): a caller that already resolved a WorkspaceStorage
  // hands it in instead of resolving a fresh one here. Callers running INSIDE
  // the request may omit it and get the resolver-cache entry the onRequest hook
  // warmed for this request's stack; a caller that reaches this AFTER the
  // request's work has settled MUST pass the handle, because `storageFor()` is a
  // cache read whose entry can age past the resolver TTL (`CACHE_TTL_MS`,
  // services/workspace-stack.ts) during a long transfer — after which the
  // factory THROWS rather than returning the wrong stack, and here that throw
  // would land in a detached continuation. Same shape as
  // `triggerExtraction(assetId, objectKey, externalSource?, storage?)` and
  // `onObjectStored(assetId, objectKey, storage?)` (routes/asset-upload.ts).
  //
  // Note this only covers the DATA plane. The runner factory is still built from
  // `request.connections` (issue #1062), which is request-scoped state captured
  // synchronously here rather than a TTL'd cache read, so it stays correct for a
  // non-default `x-stack-name` even when called from a detached continuation.
  function triggerThumbnail(
    assetId: string,
    objectKey: string,
    request: import('fastify').FastifyRequest,
    storage?: WorkspaceStorage
  ): boolean {
    if (!opts.thumbnailExtractor || !storageFor) {
      return false;
    }
    let resolvedExtractor: FrameExtractor;
    try {
      resolvedExtractor = resolveRunnerOption(
        opts.thumbnailExtractor,
        requestRunnerS3Config(request),
        'thumbnailExtractor'
      );
    } catch (err) {
      if (err instanceof RunnerFactoryUnresolvedError) {
        request.log.error({ err, assetId }, 'skipping pipeline thumbnail step: runner factory could not be resolved');
        return false;
      }
      throw err;
    }
    void thumbnailRunner(
      { assetId, objectKey, timecodes: [1] },
      {
        assets: repo,
        storage: storage ?? storageFor(),
        extractor: resolvedExtractor,
        ...opts.thumbnailDeps
      }
    ).catch(() => {
      /* thumbnail failures are recorded on the asset by the runner */
    });
    return true;
  }

  // The object-storage endpoint THIS request's bytes live on: the resolved
  // stack's `s3Config.endpoint` (src/services/workspace-stack.ts:152), with the
  // injectable `deliveryEndpoint` option taking precedence exactly as the
  // delivery route reads it. Used to refuse a job whose named output destination
  // is registered at a different endpoint (issue #1280). Undefined when no stack
  // storage is resolved for the request.
  function stackStorageEndpointFor(request: {
    connections?: { s3Config?: { endpoint: string } | undefined } | null;
  }): string | undefined {
    return opts.deliveryEndpoint ?? request.connections?.s3Config?.endpoint;
  }

  // Resolve a package/publish job's requested output destination into the single
  // per-execution `destinationBucket` string the ADR-011 relocation path already
  // consumes. Accepts AT MOST ONE of three mutually-exclusive output-destination
  // expressions, then reduces it to the single bucket string the downstream
  // pipeline consumes:
  //   1. `destination` — a named export-destination reference (issue #573), the
  //      stable id OR name of a registered output-role backend, resolved through
  //      the SAME StorageBackendRegistry the /api/v1/export-destinations surface
  //      uses (resolveDestinationBucket).
  //   2. `externalBackend` — a reference (id OR name) to a registered external
  //      storage backend (issue #549, ADR-017 D4), resolved through
  //      resolveForOutput to the backend's NON-SECRET output coordinates
  //      (credentials stay in OSC secrets).
  //   3. `destinationBucket` — an inline ad-hoc override (unchanged ADR-011
  //      path), already validated + trailing-slash-normalised at the edge.
  //
  // PRECEDENCE / MUTUAL EXCLUSION: supplying more than one of the three on the
  // same job is AMBIGUOUS and rejected with a clear 400 rather than silently
  // preferring one — the caller must pick exactly one destination expression.
  // Each named path preserves its own resolution error semantics: #573's
  // `destination` yields the registry's 400 (bad_request) / 501 (not_configured);
  // #549's `externalBackend` yields 501 (not_configured) / 422 (unknown_backend
  // or backend_role). When none is supplied the job uses the provisioned default
  // (fully backwards compatible).
  //
  // EXTERNAL ENDPOINT (issue #1280): either NAMED path may resolve to a backend
  // registered at its own `endpointUrl`. The relocation this resolver feeds has
  // no way to reach that endpoint — it copies with the stack's own storage client
  // to a bucket NAME (see `jobDestinationEndpointRefusal`,
  // src/pipeline/asset-delivery.ts) — so such a job is refused here with the SAME
  // 422 `destination_unreachable` shape POST /:id/deliver returns, instead of
  // being accepted and writing its output to the wrong store.
  //
  // Returns:
  //   { ok: true, destinationBucket } — the resolved override string (or
  //     undefined when none was supplied: the job uses the provisioned default).
  //   { ok: false } — an error response has already been sent via `reply`;
  //     callers must not send again.
  async function resolveJobDestination(
    args: {
      destination?: string;
      externalBackend?: string;
      destinationBucket?: string;
      // Job-time context for issue #574 per-destination path templating: the
      // asset id the job runs against, substituted for {assetId} when the named
      // `destination` carries a template. Ignored on the inline-override and
      // externalBackend paths (which are not templated).
      assetId?: string;
      // The object-storage endpoint THIS request's stack is authenticated
      // against (`WorkspaceConnections.s3Config.endpoint`,
      // src/services/workspace-stack.ts:152), used to refuse a named
      // destination/backend registered at a DIFFERENT endpoint (issue #1280).
      // Undefined (no resolved stack storage) leaves the pre-#1280 behaviour
      // unchanged — see `jobDestinationEndpointRefusal`.
      stackStorageEndpoint?: string;
    },
    reply: import('fastify').FastifyReply
  ): Promise<{ ok: true; destinationBucket?: string } | { ok: false }> {
    const { destination, externalBackend, destinationBucket, assetId, stackStorageEndpoint } =
      args;
    // Refuse a job whose named destination/backend declares an endpoint this
    // API cannot write output to (issue #1280). Same 422 `destination_unreachable`
    // envelope the delivery route sends (DELIVERY_FAILURE_RESPONSE,
    // src/routes/assets.ts:933) so one error code covers "this destination is
    // not writable from here" on both surfaces.
    function refuseExternalEndpoint(
      ref: string,
      endpointUrl: string | undefined
    ): boolean {
      const refusal = jobDestinationEndpointRefusal(endpointUrl, stackStorageEndpoint);
      if (!refusal) return false;
      reply.code(422).send({
        error: 'destination_unreachable',
        message: `destination "${ref}" cannot receive this job's output: ${refusal}`
      });
      return true;
    }
    // Mutual exclusion across all three output-destination expressions: at most
    // ONE may be supplied. More than one is ambiguous -> 400 (issue #573 / #549).
    // Each feature keeps its own pre-existing 400 error shape rather than a new
    // invented code: a collision INVOLVING `externalBackend` uses #549's
    // `invalid_request` shape; a `destination`/`destinationBucket` collision uses
    // #573's `ambiguous_destination` shape.
    const suppliedCount =
      (destination !== undefined ? 1 : 0) +
      (externalBackend !== undefined ? 1 : 0) +
      (destinationBucket !== undefined ? 1 : 0);
    if (suppliedCount > 1) {
      if (externalBackend !== undefined) {
        reply.code(400).send({
          error: 'invalid_request',
          message:
            'externalBackend and destinationBucket are mutually exclusive; specify only one output destination'
        });
      } else {
        reply.code(400).send({
          error: 'ambiguous_destination',
          message:
            'supply either a named "destination" reference or an inline "destinationBucket" override, not both'
        });
      }
      return { ok: false };
    }

    // #549 external-backend reference path: resolve through the registry's
    // output resolver, preserving its 501 (not_configured) / 422 (unknown_backend
    // / backend_role) semantics.
    if (externalBackend !== undefined) {
      if (!opts.storageBackendRegistry) {
        reply.code(501).send({
          error: 'not_configured',
          message: 'external storage backends are not configured on this deployment'
        });
        return { ok: false };
      }
      const record = await opts.storageBackendRegistry.resolveForOutput(
        DEPLOYMENT_CONTEXT,
        externalBackend
      );
      // Explicitly referencing the implicit OSC-managed default (id 'default')
      // means "use the default output path" — resolveForOutput returns undefined
      // for it (ADR-017 D3, it is not an external backend), so we leave the
      // destination unset and fall through rather than 422. Any OTHER unresolved
      // reference is a dangling backend -> 422.
      if (!record) {
        if (externalBackend !== DEFAULT_BACKEND_ID) {
          reply.code(422).send({
            error: 'unknown_backend',
            message: `no registered external storage backend matches "${externalBackend}"`
          });
          return { ok: false };
        }
        // 'default' -> no override, default output path (field omitted).
        return { ok: true };
      }
      // Only write-capable roles can receive packaged output (ADR-017 D4:
      // 'packaged'/'both' fan their credential to the packager; 'source' is
      // read-only for ingest and 'archive' fans only to source-reader consumers
      // — see mappingsForRole, storage-backend-registry.ts). Any non-write role
      // is rejected via this allowlist.
      if (record.role !== 'packaged' && record.role !== 'both') {
        reply.code(422).send({
          error: 'backend_role',
          message: `storage backend "${externalBackend}" is registered for the "${record.role}" role and cannot receive output; register it with role "packaged" or "both"`
        });
        return { ok: false };
      }
      // Issue #1280: the backend is write-capable in role terms, but if it lives
      // at its own endpoint the relocation cannot reach it — refuse rather than
      // resolve a destination whose output would land on our own store.
      if (refuseExternalEndpoint(externalBackend, record.endpointUrl)) {
        return { ok: false };
      }
      return { ok: true, destinationBucket: backendOutputDestination(record) };
    }

    // Inline override path: unchanged ADR-011 behaviour (already validated +
    // trailing-slash-normalised at the edge by destinationBucketSchema).
    if (destination === undefined) {
      return destinationBucket !== undefined
        ? { ok: true, destinationBucket }
        : { ok: true };
    }
    // #573 named-reference path: resolve through the registry to the SAME
    // `destinationBucket` string the relocation consumes.
    if (!opts.storageBackendRegistry) {
      reply.code(501).send({
        error: 'not_configured',
        message: 'storage-backend registry is not configured'
      });
      return { ok: false };
    }
    // Issue #1280: read the destination RECORD first so its `endpointUrl` can be
    // checked before resolution — `resolveDestinationBucket` returns only the
    // `<bucket>/<prefix>/` string (storage-backend-registry.ts:983-998), which
    // carries no endpoint. Resolved through the SAME `resolveForOutput` the
    // delivery route uses for this purpose (assets.ts, POST /:id/deliver), under
    // the SAME workspace namespace this path resolves the bucket in. An unknown
    // reference (or the implicit default) answers undefined and falls through to
    // resolveDestinationBucket's own, unchanged error semantics.
    if (stackStorageEndpoint !== undefined && stackStorageEndpoint.length > 0) {
      const record = await opts.storageBackendRegistry.resolveForOutput(
        STACK_CONFIG_NAMESPACE,
        destination
      );
      if (record && refuseExternalEndpoint(destination, record.endpointUrl)) {
        return { ok: false };
      }
    }
    try {
      const resolved = await opts.storageBackendRegistry.resolveDestinationBucket(
        STACK_CONFIG_NAMESPACE,
        destination,
        // Issue #574: pass the job-time context so a destination carrying a path
        // template keys output under the bucket (e.g. {date}/{assetId}). A
        // template-less destination ignores this and yields the bare `<bucket>/`.
        { ...(assetId !== undefined ? { assetId } : {}) }
      );
      return { ok: true, destinationBucket: resolved };
    } catch (err) {
      if (err instanceof UnknownDestinationBackendError) {
        reply.code(err.statusCode).send({ error: 'bad_request', message: err.message });
        return { ok: false };
      }
      // Issue #574: a persisted template referenced a token with no value in this
      // job's context (e.g. {assetId} with no asset). Surface a clear 400 rather
      // than dispatching a job that would write to a mis-keyed path.
      if (err instanceof InvalidPathTemplateError) {
        reply
          .code(err.statusCode)
          .send({ error: 'invalid_path_template', message: err.message });
        return { ok: false };
      }
      throw err;
    }
  }

  // Gate for the optional `drm` member on POST /:id/package and POST /:id/execute
  // (ADR-008 §9, issue #1266). Returns true when the request was REFUSED (a
  // response has been sent and the caller must return immediately), false when
  // there is nothing to refuse — including the clear path, which never reaches
  // the probe at all and is therefore byte-identical to its pre-#1266 behaviour.
  //
  // ORDER IS THE CONTRACT, and it is the SAME order `enqueuePackagingStep`
  // (src/pipeline/packaging.ts:594-612) applies later for the same reasons:
  //   1. `DRM_ENABLED` off -> the uniform `501 not_configured` every DRM route
  //      answers (`drmGateClosed`), with no capability probe and no I/O. The
  //      member is still ACCEPTED by the body schema so the refusal is an
  //      explicit 501 rather than a validation error that hides which feature
  //      is off.
  //   2. The runner cannot encrypt at all -> `409 drm_unsupported`.
  //   3. The runner can encrypt but not with the requested scheme, or for none
  //      of the requested systems -> the same `409 drm_unsupported`, differing
  //      only in message. Both are the same class of failure: the capability
  //      answer does not cover the request.
  // Every refusal therefore happens BEFORE an execution record is created and
  // long before any key could be minted, and every message is the shared
  // operator-facing constant — no system id, scheme or key material in a
  // response body (ADR-008 §10).
  //
  // SCOPE: this gate answers "could the deployment's runner do this?" ONLY.
  // Passing it does NOT mean the calling path can carry the request — the
  // direct `encoreJobId` enqueue on POST /:id/package cannot, and refuses
  // separately (`DRM_DIRECT_ENQUEUE_UNSUPPORTED_REFUSAL`) right after this gate.
  async function drmRequestRefused(
    drm: z.infer<typeof drmRequestSchema> | undefined,
    reply: import('fastify').FastifyReply
  ): Promise<boolean> {
    if (!drm) return false;
    if (drmGateClosed(reply)) return true;
    // Probed fresh on every request (`probeEncryptionCapability` exists so the
    // "never cached" constraint of #1263 has one place it can be read); the
    // unwired case is the clear queue's own answer, not an assumption.
    const caps: PackagingCapabilities = opts.packagingRunner
      ? await probeEncryptionCapability(opts.packagingRunner)
      : {
          encryption: NO_ENCRYPTION_CAPABILITY.encryption,
          schemes: [...NO_ENCRYPTION_CAPABILITY.schemes],
          systems: [...NO_ENCRYPTION_CAPABILITY.systems]
        };
    const refuse = (refusal: typeof DRM_UNSUPPORTED_REFUSAL): true => {
      reply
        .code(refusal.status)
        .send({ error: refusal.error, message: refusal.message });
      return true;
    };
    if (!caps.encryption) return refuse(DRM_UNSUPPORTED_REFUSAL);
    if (drm.scheme !== undefined && !caps.schemes.includes(drm.scheme)) {
      return refuse(DRM_SCHEME_UNSUPPORTED_REFUSAL);
    }
    if (
      drm.systems !== undefined &&
      drm.systems.length > 0 &&
      !drm.systems.some((system) => caps.systems.includes(system))
    ) {
      return refuse(DRM_SYSTEMS_UNSUPPORTED_REFUSAL);
    }
    return false;
  }

  // Start a named built-in pipeline against an asset, executing the first step
  // immediately. Returns the created PipelineExecution, or undefined after
  // having sent an error response via `reply`. Callers must not send again when
  // undefined is returned.
  //
  // Shared by POST /:id/execute and pipeline-mode POST /:id/package.
  async function startPipelineExecution(
    asset: NonNullable<Awaited<ReturnType<AssetRepository['get']>>>,
    pipelineName: keyof typeof BUILT_IN_PIPELINES,
    request: import('fastify').FastifyRequest,
    reply: import('fastify').FastifyReply,
    encodeOpts?: { profile?: string; profileParams?: Record<string, string> },
    // Optional per-execution destination override (issue #207). Already
    // validated + trailing-slash-normalized by the edge schema. Persisted on the
    // execution record so #208 (packager relocation) and #210 (delivery) can
    // resolve the destination actually used. When undefined, later stages fall
    // back to the provisioned instance-level default (backwards compatible).
    destinationBucket?: string,
    // Optional per-execution DRM request (ADR-008 §8/§9, issue #1266), mirroring
    // `destinationBucket` above in every respect: validated at the edge, already
    // gated by `drmRequestRefused`, and persisted on the execution record so the
    // later `package` step resolves what the caller actually asked for
    // (`PackagingStepRequest.drm`, src/pipeline/packaging.ts:500) instead of
    // re-deriving it. `PipelineRepository.create` drops it unless `DRM_ENABLED`
    // is on (src/data/pipeline-repo.ts:126-130), so a flag-off execution record
    // is identical to a pre-#1259 one.
    drm?: import('../data/pipeline-repo.js').PipelineExecution['drm']
  ): Promise<import('../data/pipeline-repo.js').PipelineExecution | undefined> {
    const pipelineRepo = opts.pipelineRepository;
    if (!pipelineRepo) {
      reply.code(501).send({ error: 'not_configured', message: 'pipeline execution not configured' });
      return undefined;
    }
    const steps = BUILT_IN_PIPELINES[pipelineName];

    // Reject if a pipeline is already running for this asset.
    const existing = await pipelineRepo.listByAsset(asset.id);
    if (existing.some((e) => e.status === 'running')) {
      reply.code(409).send({ error: 'pipeline_running', message: 'a pipeline is already running for this asset' });
      return undefined;
    }

    const firstStep = steps[0];

    // Data-plane / control-plane stack agreement (issue #1058), for ANY pipeline
    // that contains a transcode step — not just one that starts with it, since
    // `abr-vod` and `full` reach transcode later and the live reproduction used
    // `abr-vod`. Resolved BEFORE the execution record is created, so a split
    // never leaves a dangling execution with a step marked running against a
    // source the transcoder cannot read. Reused verbatim as the scaler context
    // in the step loop below, so the identity we verified is the identity we
    // submit with.
    const controlPlane = await transcodeStackIdentity(request);
    if (steps.includes('transcode')) {
      // Both routing splits: documents (#1058) and the object-store credential
      // the bytes would actually be read with (#1093).
      const refusal = transcodeRoutingRefusal(request, controlPlane.resolved);
      if (refusal) {
        request.log.error(
          { assetId: asset.id, pipeline: pipelineName, ...refusal.logFields },
          refusal.logMessage
        );
        reply.code(409).send({
          error: 'stack_routing_mismatch',
          message: refusal.message
        });
        return undefined;
      }
    }

    // Pre-flight the first step's requirements before creating the execution so
    // an un-runnable pipeline never leaves a dangling running execution.
    if (firstStep === 'transcode' || firstStep === 'package') {
      if (firstStep === 'transcode' && (!opts.encore || !opts.sourceBucket || !opts.outputBucket)) {
        reply.code(501).send({ error: 'not_configured', message: 'transcoding is not configured' });
        return undefined;
      }
      if (firstStep === 'package' && !opts.packaging) {
        reply.code(501).send({ error: 'not_configured', message: 'packaging is not configured' });
        return undefined;
      }
    }
    // Package-only pipeline (issue #739): packaging consumes the asset's EXISTING
    // transcoded renditions, so a package-first pipeline with nothing to package
    // has no source of output. Fail clearly up front rather than dispatching a
    // packager job that would settle empty/partial. This gate only fires when
    // `package` is the FIRST step (the package-only pipeline); in `abr-vod`/`full`
    // the preceding `transcode` step produces the renditions, so their absence
    // here is legitimate and must not block. `asset.renditions` is the embedded
    // ABR-variant array populated on transcode completion (see the renditionSchema
    // on the asset response contract, assets.ts, and the transcode callback in
    // src/routes/internal.ts which records renditions on the source asset).
    if (firstStep === 'package' && (asset.renditions ?? []).length === 0) {
      reply.code(409).send({
        error: 'no_renditions',
        message: 'asset has no transcoded renditions to package; transcode the asset before running the package pipeline'
      });
      return undefined;
    }
    // Package-only pipeline (issue #739), part 2: resolve the packager's ACTUAL
    // INPUT before creating the execution.
    //
    // Having renditions is necessary but NOT sufficient. The packager's work
    // item is `{ jobId, url }` and `url` is the Encore job API URL it fetches to
    // locate the transcoded output (CONTRACT: `PackagingJob`,
    // src/pipeline/packaging.ts:166-174, verified from the packager's
    // redisListener.ts; `PackagingTrigger.triggerPackaging(assetId,
    // encoreJobUrl)` at :187-192). The envelope has no slot for "package these
    // `renditions[].objectKey` values", and the Encore job document is only
    // served while that Encore instance is in the pool. So a package-only run is
    // supportable exactly when a previous transcode's job is still resolvable AND
    // its instance is still pooled — which is the recovery case this pipeline is
    // for (a pipeline whose `transcode` succeeded and whose `package` failed).
    //
    // Both failure modes are refused synchronously with a 409 naming the reason.
    // Dispatching anyway (e.g. with an empty url) would be a broken contract
    // call: the packager would have nothing to fetch, never signal, and
    // reconcileStalledPackages (src/pipeline/stalled-package-reconciler.ts)
    // would fail the step 15 minutes later with an opaque "packager never
    // signalled completion" — the exact failure #739 exists to remove.
    //
    // Resolution goes through `resolvePackagingTarget`
    // (src/encore-scaler/packaging-target.ts), which reads the terminal-surviving
    // keys (`jobTerminalInstance`, `jobEncoreUrl`) rather than the live
    // `keys.jobInstance` mapping. That distinction is load-bearing: the callback
    // poller hdel's `jobInstance` on every successful transcode, so a resolver
    // built on it can only ever answer for a transcode that has NOT succeeded —
    // i.e. never for this pipeline.
    //
    // SCOPE: packaging an asset whose Encore instance is long gone (the
    // "transcoded last week" case) needs a packager work item keyed by rendition
    // object keys, which the service does not offer. Logged as OSC friction —
    // docs/osc-feedback/incoming-packager-input-encore-job-url-only.md.
    let packageOnlyEncoreJobUrl: string | undefined;
    let packageOnlyEncoreJobId: string | undefined;
    let packageOnlyInstanceId: string | undefined;
    if (firstStep === 'package') {
      const encoreJobId = latestCompletedTranscodeEncoreJobId(existing);
      if (!encoreJobId) {
        reply.code(409).send({
          error: 'no_transcode_job',
          message:
            'no completed transcode is recorded in this asset\'s pipeline history to package from; the packager is driven by an Encore job URL, which only a pipeline transcode records. An asset transcoded via POST /:id/transcode alone has no such record — run the abr-vod pipeline to transcode and package.'
        });
        return undefined;
      }
      const resolved = await resolveEncoreJobUrlForPackaging(
        encoreJobId,
        await packagingRedisForJob(opts, encoreJobId)
      );
      if (!resolved) {
        reply.code(409).send({
          error: 'instance_not_found',
          message:
            'the transcode job the packager would read is no longer resolvable (its Encore instance has left the pool, or the job is older than the 24h key retention); re-run the abr-vod pipeline to produce packageable output'
        });
        return undefined;
      }
      packageOnlyEncoreJobUrl = resolved.url;
      packageOnlyInstanceId = resolved.instanceId;
      packageOnlyEncoreJobId = encoreJobId;
    }
    // Unified source-object resolution (issue #612): every first step below
    // consumes the asset's source object, so gate them all through the ONE
    // shared resolver. A source-less asset now fails identically here and in the
    // single-operation routes (POST /:id/{transcode,package,thumbnails,clip,
    // export,extract-metadata}) — a consistent 409 no_object.
    //
    // `package` is deliberately NOT in this list (issue #739). It is the one
    // first step that does not read the asset's source object: the packager
    // fetches the Encore job's transcoded output, resolved above. An asset whose
    // source was archived or deleted after a successful transcode still has
    // exactly the output a package-only run consumes, so gating it on the source
    // would 409 `no_object` on a runnable pipeline. Every OTHER first step below
    // does read the source and is unchanged. (`package` is only ever a first
    // step in the package-only pipeline — in `abr-vod`/`full` the preceding
    // `transcode` step is the first step and is gated here as before.)
    if (
      firstStep === 'transcode' ||
      firstStep === 'extract-metadata' ||
      firstStep === 'thumbnail' ||
      firstStep === 'subtitles' ||
      firstStep === 'scene-detect'
    ) {
      if (!requireSourceObject(asset, reply)) {
        return undefined;
      }
    }

    // #1059: the resolver above proves the asset RECORDS a source key. It does
    // NOT prove the BYTES are still in the bucket the transcoder reads — and for
    // large sources they sometimes are not (#1057 / #1058). Without this check
    // the execution is accepted, the scaler spawns a transcoder, and the run
    // fails ~2 minutes later with an opaque probe 404 that names nothing. So HEAD
    // (stat) the EXACT bucket + key the transcode step is about to put in the
    // job's `s3://<bucket>/<key>` input (transcode.ts:120) and fail here, before
    // any execution record exists, with an error naming bucket, key and endpoint.
    //
    // Gated on the pipeline CONTAINING a transcode step (`transcode`, `abr-vod`,
    // `full`), the same condition the profile pre-flights below use — a transcode
    // reads this object store location whether it is the first step or runs after
    // the fire-and-forget ones. Pipelines with no transcode step are untouched:
    // `package` reads the transcoder's OUTPUT, not the source (see above), and the
    // fire-and-forget steps record their own per-step outcome on the asset.
    //
    // The stat goes through the per-request StorageFactory, which is bound to the
    // SAME per-stack `config.sourceBucket` (workspace-stack.ts:213-214) that the
    // input URI's bucket is taken from (:248, carried as
    // WorkspaceConnections.sourceBucket) — so it addresses exactly the object the
    // transcoder will read. OPT-IN, fail-open: a deployment with no object store
    // wired cannot verify presence, and must keep submitting exactly as before,
    // so the guard is skipped with a warning rather than blocking the pipeline.
    if (steps.includes('transcode')) {
      const preflightSource = tryResolveSourceObject(asset);
      const transcodeSourceBucket =
        request.connections?.sourceBucket ?? opts.sourceBucket;
      // Same per-stack endpoint the spawned transcoder is configured with
      // (StackConfig.minioEndpoint -> EncoreS3Config.endpoint, see
      // services/encore-s3-config.ts); undefined on the env-override path.
      const transcodeSourceEndpoint = stackResolvedMinioEndpoint(request.connections);
      let sourceStatReader: SourceStatReader | undefined;
      try {
        // Take the stat reader from the SAME resolution the bucket and the
        // endpoint above come from: this request's already-resolved connections
        // (`WorkspaceConnections.storageFor`, services/workspace-stack.ts:147,
        // bound to that stack's `config.sourceBucket` at :274, the same field
        // the input URI's bucket is read from at :248). The router-level factory
        // reaches the same stack by a different route — the ambient request stack
        // name plus a CACHED read (`makeRequestScopedStorageFactory`,
        // services/request-stack-context.ts:78-92) — which yields nothing and
        // THROWS once that cache entry goes cold, degrading the check to
        // "submitting unverified" on a stack whose connections this request
        // already holds. Resolving the probe, the bucket and the reported
        // endpoint from one object removes that second resolution entirely, so
        // the diagnostic can never name an endpoint the probe did not address.
        // Fall back to the router-level factory only where `connections` carries
        // no storage (env-override path). The invariant is "same resolved
        // stack", not "same URL" — the spawned transcoder is legitimately handed
        // an in-cluster alias of that same object store
        // (services/internal-minio-endpoint.ts).
        const connectionsStorageFor = request.connections?.storageFor;
        sourceStatReader = connectionsStorageFor
          ? connectionsStorageFor()
          : storageFor
            ? storageFor()
            : undefined;
      } catch (err) {
        // storageFor() throws when the resolved stack has no object storage
        // (main.ts:658-664). Treated as "cannot verify", not as a failure.
        request.log.warn(
          { err, bucket: transcodeSourceBucket },
          'could not open object storage to verify the transcode source object (issue #1059) — submitting unverified'
        );
        sourceStatReader = undefined;
      }
      // An `s3://<bucket>/<key>` objectKey is an EXTERNAL-bucket registration
      // (assets.ts:3166/3182 store the full locator, not a workspace-local key),
      // which lives outside the stack source bucket this stat addresses. Stat'ing
      // the locator as a local key would 409 against the wrong bucket with a
      // message that misdescribes the cause, so leave those sources to the
      // transcode step (pipeline/transcode.ts composes its own URI for them).
      const externalSourceLocator = preflightSource?.objectKey.startsWith('s3://') ?? false;
      if (externalSourceLocator) {
        request.log.info(
          { assetId: asset.id, objectKey: preflightSource?.objectKey },
          'source is an external-bucket locator — starting the transcode pipeline WITHOUT verifying the source object (issue #1059)'
        );
      }
      // No bucket resolved at all (no stack connections AND no configured source
      // bucket): there is nothing to name in a diagnostic and nothing to stat
      // against, so this is the same "cannot verify" case as having no object
      // store wired. The 501 guard above only covers `firstStep === 'transcode'`,
      // so a `full` pipeline can reach here with neither bucket source set.
      if (preflightSource && sourceStatReader && transcodeSourceBucket && !externalSourceLocator) {
        const readiness = await checkTranscodeSourceReadable(
          {
            bucket: transcodeSourceBucket,
            objectKey: preflightSource.objectKey,
            ...(transcodeSourceEndpoint ? { endpoint: transcodeSourceEndpoint } : {}),
            // The stack identity #1058's gate just RESOLVED for this request,
            // not the deployment-wide default: the gate above has already proved
            // the data plane and the control plane agree, so `controlPlane`
            // names the one stack this submission concerns. Falling back to
            // DEPLOYMENT_CONTEXT only where #1058 also does — no resolver wired
            // or no provisioned stack (transcodeStackIdentity, assets.ts) —
            // keeps single-stack and env-override deployments byte-identical.
            stackName: controlPlane.resolved ?? request.connections?.stackName ?? DEPLOYMENT_CONTEXT,
            // The size recorded when ingest completed (issue #1059): the URL
            // pull worker's `bytesTransferred` (pipeline/url-pull-worker.ts) or
            // the upload route's (routes/asset-upload.ts), persisted on the
            // asset as `Asset.sourceSizeBytes` (data/asset-repo.ts) via the
            // document's `administrative.storage.sizeBytes`
            // (data/asset-document.ts). Undefined for assets ingested before
            // #1059, and for paths that never learn the length (external-bucket
            // registration) — the size comparison is then skipped and presence
            // alone is enforced. The length always describes
            // `preflightSource.objectKey`: the repositories clear it when
            // `objectKey` is patched to a DIFFERENT key with no new size, and
            // every ingest-completion path that can replace the object under the
            // same deterministic key writes the object's true length in the same
            // patch (routes/asset-upload.ts `finalizedSourceSizeBytes`, used by
            // the presigned single-part and multipart finalizes, plus the
            // streamed PUT and the URL-pull worker's `bytesTransferred`).
            ...(asset.sourceSizeBytes !== undefined
              ? { expectedSizeBytes: asset.sourceSizeBytes }
              : {})
          },
          sourceStatReader
        );
        if (!readiness.readable) {
          request.log.warn(
            {
              assetId: asset.id,
              bucket: transcodeSourceBucket,
              objectKey: preflightSource.objectKey,
              endpoint: transcodeSourceEndpoint,
              stack: controlPlane.resolved ?? request.connections?.stackName,
              reason: readiness.reason,
              expectedSizeBytes: asset.sourceSizeBytes,
              observedSizeBytes: readiness.sizeBytes
            },
            'refusing to start a transcode pipeline: the source object is not readable (issue #1059)'
          );
          // `probe-failed` means the object store could not be asked at all —
          // a dependency failure (502), not a conflict with the asset's state.
          // Everything else is a definite answer ABOUT the asset's source, so it
          // takes the same 409 shape as the other source-related refusals above.
          if (readiness.reason === 'probe-failed') {
            reply
              .code(502)
              .send({ error: 'source_verification_failed', message: readiness.message });
          } else {
            reply.code(409).send({ error: 'source_unreadable', message: readiness.message });
          }
          return undefined;
        }
      } else if (!sourceStatReader || !transcodeSourceBucket) {
        request.log.warn(
          { assetId: asset.id, bucket: transcodeSourceBucket },
          !transcodeSourceBucket
            ? 'no source bucket resolved for this stack — starting the transcode pipeline WITHOUT verifying the source object exists (issue #1059)'
            : 'no object storage wired for this stack — starting the transcode pipeline WITHOUT verifying the source object exists (issue #1059)'
        );
      }
    }

    void firstStep; // pre-flight above used firstStep; execution drives the loop

    // Reject a named GPU-only (NVENC/CUDA) profile the platform cannot execute
    // (issue #286) up front, when the pipeline includes a transcode step, so no
    // dangling running execution is created for a job Encore cannot run.
    if (steps.includes('transcode')) {
      // Reject a profile name this deployment does not hold (issue #1022) before
      // a running execution is created: the name could only fail on the
      // transcoding side, after dispatch, leaving the execution hanging.
      const unknownProfile = await unknownProfileReason(encodeOpts?.profile, request.log);
      if (unknownProfile) {
        reply.code(400).send({ error: 'unknown_profile', message: unknownProfile });
        return undefined;
      }
      const unrunnable = await unrunnableProfileReason(encodeOpts?.profile);
      if (unrunnable) {
        reply.code(422).send({ error: 'profile_unrunnable', message: unrunnable });
        return undefined;
      }
      // Reject a profile whose colour signalling is not carriable at its pixel
      // format (issue #377) before a running execution is created, so a
      // mistagged (e.g. 8-bit-tagged-PQ) output is never produced.
      const uncarriable = await uncarriableColourReason(encodeOpts?.profile);
      if (uncarriable) {
        reply.code(422).send({ error: 'profile_colour_uncarriable', message: uncarriable });
        return undefined;
      }
    }

    // Pre-flight the per-execution destination override against the configured
    // storage credentials (issue #209). A caller can supply a destination whose
    // bucket is not reachable with the configured MinIO/S3 credentials; without
    // this check the packager (or the #208 relocation copy) fails opaquely on a
    // callback later. We reject up front, BEFORE creating/dispatching the
    // execution, so the caller gets a clear, synchronous error naming the
    // unreachable bucket.
    //
    // Scope: only destinations that resolve to the configured storage endpoint
    // are probed. A plain `bucket/prefix/` path names a bucket on the configured
    // client, so `bucketExists` is authoritative. An `s3://…` URI may target an
    // external endpoint this API holds no credentials for and cannot probe;
    // rather than hard-fail a destination we cannot verify, we let it through —
    // if it later fails, the packager failure callback surfaces a clear,
    // attributable error on the execution record (see internal.ts). Executions
    // with no override are completely unaffected (this block is skipped).
    if (destinationBucket !== undefined) {
      const isExternalS3Uri = destinationBucket.startsWith('s3://');
      const storageClient = request.connections?.storageClient;
      if (!isExternalS3Uri && storageClient) {
        const parsed = parseDestination(destinationBucket);
        if (parsed) {
          let reachable = false;
          try {
            reachable = await storageClient.bucketExists(parsed.bucket);
          } catch (err) {
            // A probe failure (network/credential error) is treated as
            // unreachable: we cannot confirm the destination is usable, so we
            // refuse to dispatch a job that would fail opaquely later.
            request.log.warn(
              { err, bucket: parsed.bucket },
              'destination bucket reachability probe failed'
            );
            reachable = false;
          }
          if (!reachable) {
            reply.code(422).send({
              error: 'destination_unreachable',
              message: `destination bucket "${parsed.bucket}" is not reachable with the configured storage credentials`
            });
            return undefined;
          }
        }
      }
    }

    const execution = await pipelineRepo.create({
      assetId: asset.id,
      pipelineName,
      steps,
      ...(destinationBucket !== undefined ? { destinationBucket } : {}),
      ...(drm !== undefined ? { drm } : {})
    });
    const now = () => new Date().toISOString();
    const stepsCopy: StepExecution[] = execution.steps.map((s) => ({ ...s }));

    // Unified source-object resolution (issue #612): every source-consuming step
    // below reads the SAME resolved location. Pre-flight above already 409'd a
    // source-less asset whose first step needs the source; resolving once here
    // means the loop can never diverge from the single-operation routes.
    const resolvedSource = tryResolveSourceObject(asset);
    const sourceObjectKey = resolvedSource?.objectKey ?? '';

    // Operational log (issue #995): one entry per SYNCHRONOUS step that settles
    // inside the loop below. The two asynchronous steps are NOT logged here —
    // `transcode` is logged by submitTranscode/completeTranscode and `package` by
    // PackagingService, at the same points those modules emit their audit
    // entries, so a run that settles from an OSC callback is covered even though
    // this request has long since returned. Stage-mapped via logStageForStep, so
    // the whole `ingest` pipeline reports under the `ingest` stage.
    const logSettledStep = (
      name: PipelineStepName,
      outcome: 'done' | 'skipped',
      reason?: string
    ): void => {
      logPipelineEvent(
        pipelineLog,
        {
          stage: logStageForStep(name),
          // A skip is not a failure (issue #789) but it IS the absence of work an
          // operator would otherwise assume happened, so it is a `warn` rather
          // than an `info`.
          level: outcome === 'skipped' ? 'warn' : 'info',
          message:
            outcome === 'skipped'
              ? `${name} step skipped for asset ${asset.id} (execution ${execution.id}): ${reason ?? 'no reason recorded'}`
              : `${name} step completed for asset ${asset.id} (execution ${execution.id})`
        },
        request.log
      );
    };

    // Execute steps synchronously until we hit an asynchronous step (transcode/
    // package) which completes via an OSC callback, or run out of steps. The
    // fire-and-forget steps (extract-metadata, thumbnail) settle immediately.
    try {
      for (let i = 0; i < stepsCopy.length; i++) {
        const step = stepsCopy[i];
        if (step.name === 'extract-metadata') {
          // asset.stackName (issue #1097): the detached probe re-enters the
          // stack the asset actually lives on.
          triggerExtraction(asset.id, sourceObjectKey, undefined, undefined, asset.stackName, request);
          stepsCopy[i] = { ...step, status: 'done', startedAt: now(), completedAt: now() };
          logSettledStep(step.name, 'done');
          continue;
        }
        if (step.name === 'thumbnail') {
          triggerThumbnail(asset.id, sourceObjectKey, request);
          stepsCopy[i] = { ...step, status: 'done', startedAt: now(), completedAt: now() };
          logSettledStep(step.name, 'done');
          continue;
        }
        if (step.name === 'subtitles') {
          // Fire-and-forget, exactly like extract-metadata: kick off (or skip
          // gracefully when unconfigured) and settle the step immediately. The
          // generator records its own success/failure on the asset and never
          // throws into this loop, so the step never fails the pipeline.
          const outcome = triggerSubtitles(asset.id, sourceObjectKey, request);
          if (outcome.started) {
            stepsCopy[i] = { ...step, status: 'done', startedAt: now(), completedAt: now() };
            logSettledStep(step.name, 'done');
          } else {
            // #789: nothing ran, so `done` would be a lie. Settle as `skipped`
            // (a terminal, non-failing state) and record WHY on the asset.
            await recordOptionalStepSkip('subtitles', asset.id, outcome.reason, request);
            stepsCopy[i] = {
              ...step,
              status: 'skipped',
              skipReason: outcome.reason,
              startedAt: now(),
              completedAt: now()
            };
            logSettledStep(step.name, 'skipped', outcome.reason);
          }
          continue;
        }
        if (step.name === 'scene-detect') {
          // Fire-and-forget, exactly like extract-metadata/subtitles: kick off (or
          // skip gracefully when unconfigured) and settle the step immediately. The
          // detector records its own success/failure on the asset and never throws
          // into this loop, so the step never fails the pipeline.
          const outcome = triggerSceneDetect(asset.id, sourceObjectKey, request);
          if (outcome.started) {
            stepsCopy[i] = { ...step, status: 'done', startedAt: now(), completedAt: now() };
            logSettledStep(step.name, 'done');
          } else {
            // #789: see the subtitles branch above.
            await recordOptionalStepSkip('scene-detect', asset.id, outcome.reason, request);
            stepsCopy[i] = {
              ...step,
              status: 'skipped',
              skipReason: outcome.reason,
              startedAt: now(),
              completedAt: now()
            };
            logSettledStep(step.name, 'skipped', outcome.reason);
          }
          continue;
        }
        if (step.name === 'transcode') {
          // Resolve the transcode output bucket from the caller's per-stack
          // packaged bucket (issue #638). request.connections.packagedBucket is
          // the stack's persisted `packagedStorage.bucket` (workspace-stack.ts
          // config.packagedBucket, sourced from the parameter store at provision
          // time per ADR-002). Fall back to opts.outputBucket — the deployment-
          // wide MINIO_PACKAGED_BUCKET default — only when no per-stack value
          // exists (e.g. the env-override path). The output PATH template
          // (transcode/<assetId>/<jobId>/) is unchanged; only the bucket changes.
          const resolvedOutputBucket =
            request.connections?.packagedBucket ?? (opts.outputBucket as string);
          const result = await submitTranscode(
            {
              // Key the scaler pool/queue/S3 endpoint by the EFFECTIVE stack
              // this request routes to (issue #615), not the fixed deployment
              // context, so a pipeline execution against a healthy named stack
              // is not pinned to whichever stack was provisioned first.
              workspaceId: controlPlane.contextId,
              sourceAssetId: asset.id,
              sourceObjectKey,
              // Read the transcode INPUT from the resolved stack's per-stack
              // source bucket (StackConfig.sourceBucket, param-store key
              // `sourceBucket` per ADR-002; carried on WorkspaceConnections.
              // sourceBucket) rather than the deployment-wide boot default
              // (opts.sourceBucket from MINIO_SOURCE_BUCKET) — issue #639. The
              // fallback preserves the env-override / single-stack deployments
              // where request.connections is absent. Mirrors the existing
              // per-stack resolution used by the thumbnail/rewrap paths
              // (request.connections?.sourceBucket ?? …). Output/packaged
              // resolution (resolvedOutputBucket) is issue #638.
              sourceBucket: request.connections?.sourceBucket ?? (opts.sourceBucket as string),
              outputBucket: resolvedOutputBucket,
              preset: encodeOpts?.profile,
              // profileParams (issue #288): forwarded verbatim into the same
              // transcode submission path as POST /:id/transcode so SpEL-
              // parametrised profiles work from execute too. Undefined leaves
              // execute behaviour unchanged.
              profileParams: encodeOpts?.profileParams
            },
            { jobs, assets: repo, encore: opts.encore!, audit, auditLog: request.log, pipelineLog }
          );
          stepsCopy[i] = {
            ...step,
            status: 'running',
            jobId: result.jobId,
            encoreJobId: result.encoreJobId,
            startedAt: now()
          };
          break; // async — advanced by encore-callback
        }
        if (step.name === 'package') {
          // On-demand packager provisioning (epic #226, issue #244): ensure the
          // Encore packager is provisioned + wired + ready BEFORE enqueueing the
          // packaging job, so the job is never dropped onto a queue no consumer
          // is reading. Idempotent/concurrency-safe (issue #245): a reused
          // running instance returns immediately. When no ensure hook is wired
          // (the queue stack isn't active, or a test pre-wires packaging) this is
          // skipped and packaging proceeds as before. A provisioning failure
          // throws into the surrounding try/catch and fails the package step.
          if (opts.ensurePackaging) {
            await opts.ensurePackaging();
          }
          // The Encore job URL the packager fetches (issue #739). This branch is
          // only ever reached with `package` as the FIRST step — every pipeline
          // that has `package` after a `transcode` breaks out of this loop at the
          // transcode step and is resumed by the callback poller, which resolves
          // its own URL (src/pipeline/encore-callback-poller.ts:724). So the
          // package-only pre-flight above has already resolved a real, live URL.
          // Throwing rather than dispatching with a placeholder keeps the
          // invariant enforced: an enqueue with an unusable `url` is a job the
          // packager can never act on, so the step fails here (502, with the
          // reason on the step) instead of stalling for 15 minutes.
          if (!packageOnlyEncoreJobUrl) {
            throw new Error(
              'package step reached without a resolved Encore job URL — refusing to enqueue a packaging job the packager cannot act on'
            );
          }
          // #525 pt.2 pin, for the package-only path (issue #739). Resolution
          // above is a point-in-time check, NOT a guarantee: the packager fetches
          // `packageOnlyEncoreJobUrl` asynchronously, and between resolve and
          // fetch the scaler may tear the instance down — at which point the
          // packager never signals and reconcileStalledPackages fails the step 15
          // minutes later with the opaque "packager never signalled completion"
          // this pipeline exists to remove.
          //
          // A package-only run is MORE exposed than the transcode->package
          // handoff it borrows its shape from: there the pin lands the instant
          // the job goes terminal, before activeJobs is decremented, so the idle
          // clock has not started. Here the transcode finished minutes-to-hours
          // ago, the instance is already idle, and it is the prime teardown
          // candidate on the next scaler tick.
          //
          // CONTRACT: pinInstanceForPackaging(redis, instanceId, encoreJobId)
          // (src/encore-scaler/packaging-pin.ts:40-52, Pick<Redis,'sadd'|'pexpire'>)
          // writes keys.pendingPackaging(instanceId)
          // (src/encore-scaler/types.ts:306) with the same TTL the stalled-package
          // reconciler uses; scale-down honours it via `hasPendingPackaging`
          // (src/encore-scaler/scaler-loop.ts:281-283 — "Do NOT destroy it").
          // Pinned BEFORE the enqueue, matching the ordering rationale at
          // src/pipeline/encore-callback-poller.ts:571-580 and
          // src/routes/internal.ts:525-547 — a pin taken after the packager has
          // already been handed the job is a pin that can lose the race.
          //
          // Best-effort, like both existing pin sites (they catch and warn): a
          // pin failure means the Redis the pool state was just read from is
          // faulty, and failing the step would deny a run that is still likely to
          // succeed. Unpinned is the pre-fix behaviour, not worse than it.
          const pinRedis = packageOnlyEncoreJobId
            ? await packagingRedisForJob(opts, packageOnlyEncoreJobId)
            : undefined;
          if (pinRedis && packageOnlyInstanceId && packageOnlyEncoreJobId) {
            try {
              await pinInstanceForPackaging(
                pinRedis,
                packageOnlyInstanceId,
                packageOnlyEncoreJobId
              );
            } catch (err) {
              request.log.warn(
                { err, instanceId: packageOnlyInstanceId, encoreJobId: packageOnlyEncoreJobId },
                'failed to pin Encore instance for package-only packaging; proceeding unpinned'
              );
            }
          }
          // Awaited (was fire-and-forget) so the `package` Job it records (issue
          // #976) is in hand before this step is persisted: a package-only
          // execution's `package` step is still `pending` here, so the service
          // cannot find it to stamp `steps[].jobId` itself — we stamp the
          // returned id below, in the SAME write that marks the step running.
          // triggerPackaging never throws (an enqueue failure is recorded on the
          // asset and on the package job), so this cannot fail the step.
          const packageJobId = await opts.packaging!.triggerPackaging(
            asset.id,
            packageOnlyEncoreJobUrl
          );
          // Stamp the transcode's Encore job id on the `package` step. A
          // package-only execution has NO transcode step, and the packager's
          // success callback releases the pin by looking the job id up on the
          // execution and re-resolving its instance through
          // `resolvePackagingInstanceId` (src/routes/internal.ts) — without this
          // the unpin resolves `undefined`, is skipped, and the pin above lingers
          // for its full TTL, blocking scale-down of an otherwise idle instance.
          // This id is the pin's own member, so stamping it is what makes the
          // pin releasable at all. It also
          // gives operators and the stalled reconciler the only correlatable
          // handle a package-only run has. `StepExecution.encoreJobId` is
          // `string | undefined` (CONTRACT: src/data/pipeline-repo.ts:43-56,
          // field at :47) — documented as transcode-stamped, not restricted to it.
          stepsCopy[i] = {
            ...step,
            status: 'running',
            // `StepExecution.jobId` — the internal job repo id, already on the
            // contract (CONTRACT: src/data/pipeline-repo.ts:43-56, field at :45)
            // and until now only populated by transcode steps (issue #976).
            ...(packageJobId ? { jobId: packageJobId } : {}),
            ...(packageOnlyEncoreJobId ? { encoreJobId: packageOnlyEncoreJobId } : {}),
            startedAt: now()
          };
          break; // async — advanced by packager callback
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const idx = stepsCopy.findIndex((s) => s.status === 'pending');
      const failIdx = idx >= 0 ? idx : stepsCopy.length - 1;
      // `failIdx` is -1 only when the execution has no steps at all, in which
      // case there is no step record to mark failed — the execution-level
      // `status: 'failed'` below is the whole story. Guard the write so we never
      // stamp a bogus index on the array.
      if (failIdx >= 0) {
        stepsCopy[failIdx] = { ...stepsCopy[failIdx], status: 'failed', error: message, startedAt: now(), completedAt: now() };
      }
      // Step name for the log/stage, with a literal fallback for the no-steps
      // case (which would otherwise read "undefined step failed"). `PipelineStepName`
      // CONTRACT: src/pipeline/pipelines.ts:22-23; logStageForStep maps any
      // non-transcode/package name to the `ingest` stage (src/routes/assets.ts:1106-1110),
      // which is the correct coarse stage for an execution that never started a step.
      const failedStep = failIdx >= 0 ? stepsCopy[failIdx] : undefined;
      const failedStepLabel = failedStep ? failedStep.name : 'pipeline';
      await pipelineRepo.update(execution.id, { steps: stepsCopy, status: 'failed' });
      // Operational log (issue #995): the step that failed the execution. This is
      // the synchronous failure path — a step that threw before handing off to an
      // OSC callback — so it is the only record of the failure the Logs tab would
      // otherwise get (the callback-driven failures are logged by
      // completeTranscode / PackagingService.handleFailure).
      logPipelineEvent(
        pipelineLog,
        {
          stage: failedStep ? logStageForStep(failedStep.name) : 'ingest',
          level: 'error',
          message: `${failedStepLabel} step failed for asset ${asset.id} (execution ${execution.id}): ${message}`
        },
        request.log
      );
      reply.code(502).send({ error: 'pipeline_step_failed', message });
      return undefined;
    }

    // All steps settled synchronously with none running/pending -> done. A
    // `skipped` optional step counts as settled (issue #789), so a `full` run
    // still reports overall completion when the stack has no subtitles /
    // scene-detection instance configured.
    const allDone = stepsCopy.every(isStepComplete);
    const updated = await pipelineRepo.update(execution.id, {
      steps: stepsCopy,
      status: allDone ? 'done' : 'running'
    });
    return updated ?? { ...execution, steps: stepsCopy };
  }

  // Map domain errors to HTTP status codes for this router.
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof WorkspaceAccessError) {
      return reply.code(err.statusCode).send({ error: 'forbidden', message: err.message });
    }
    if (err instanceof InvalidStateTransitionError) {
      return reply.code(422).send({ error: 'invalid_state_transition', message: err.message });
    }
    if (err instanceof InvalidReviewTransitionError) {
      return reply.code(422).send({ error: 'invalid_review_transition', message: err.message });
    }
    if (err instanceof ParentNotFoundError) {
      return reply.code(422).send({ error: 'parent_not_found', message: err.message });
    }
    if (err instanceof HasChildrenError) {
      return reply.code(409).send({ error: 'has_children', message: err.message });
    }
    // Per-namespace external-id uniqueness conflict (issue #577, ADR-019): a
    // machine-readable 409 with reason `external_id_conflict` naming the
    // conflicting asset id so the caller can resolve the collision. Only raised
    // when the operator has enabled enforcement (EXTERNAL_ID_UNIQUENESS=enforced);
    // the advisory default never reaches this branch.
    if (err instanceof ExternalIdConflictError) {
      return reply.code(409).send({
        error: 'external_id_conflict',
        message: err.message,
        reason: 'external_id_conflict',
        namespace: err.namespace,
        externalId: err.externalId,
        conflictingAssetId: err.conflictingAssetId
      });
    }
    // Explicit delete-lock (ADR-020 decision 1, issue #568): the shared
    // `delete_blocked` envelope with reason `delete_protected` and EMPTY
    // blockedBy arrays (the block is intrinsic to the document, not a foreign
    // reference).
    if (err instanceof DeleteProtectedError) {
      return reply.code(409).send({
        error: 'delete_blocked',
        message: err.message,
        reason: 'delete_protected',
        blockedBy: { jobIds: [], collectionIds: [] }
      });
    }
    // Member-of-collection block (issue #570): the SAME shared `delete_blocked`
    // envelope (ADR-020 decision 1), reason `member_of_collection`, with the
    // blocking collection ids in `blockedBy.collectionIds`. Soft/overridable via
    // `?force=true` (handled at the route before this throws).
    if (err instanceof AssetMemberOfCollectionError) {
      return reply.code(409).send({
        error: 'delete_blocked',
        message: err.message,
        reason: 'member_of_collection',
        blockedBy: { jobIds: [], collectionIds: [...err.collectionIds] }
      });
    }
    // In-flight job reference (ADR-020 decision 1, issue #569): the same shared
    // `delete_blocked` envelope, reason `referenced_by_job`, with the
    // referencing job ids named in `blockedBy.jobIds` so the caller can wait
    // for or cancel them. An active reference is a hard block (decision 2), so
    // `?force=true` never reaches this branch as a bypass.
    if (err instanceof ReferencedByJobError) {
      return reply.code(409).send({
        error: 'delete_blocked',
        message: err.message,
        reason: 'referenced_by_job',
        blockedBy: { jobIds: err.jobIds, collectionIds: [] }
      });
    }
    if (err instanceof SourceValidationError) {
      return reply.code(400).send({ error: 'invalid_source', message: err.message });
    }
    if (err instanceof SourceTooLargeError) {
      return reply.code(413).send({ error: 'source_too_large', message: err.message });
    }
    if (err instanceof UnsupportedFormatError) {
      return reply.code(400).send({ error: 'unsupported_format', message: err.message });
    }
    throw err;
  });


  app.post(
    '/',
    {
      schema: {
        // Forwarded-identity headers (issue #1371): documented here because this
        // is the path whose `createdBy` they determine.
        headers: creatorHeadersSchema,
        body: createSchema,
        response: { 201: assetSchema }
      }
    },
    async (request, reply) => {
      // Per-tag provenance (issue #1360). Creation-time tags are NEW on the
      // asset by definition, so they record the acting principal and the write
      // time — the same actor POST /:id/tags and PATCH /:id record. The field is
      // added ONLY when `tags` is present, so a create without tags produces a
      // byte-identical document to before. CONTRACT: `CreateAssetInput.tagsAddedBy`
      // (`string | null | undefined`), src/data/asset-repo.ts:872.
      //
      // Immutable creator (issue #1369). Recorded from the acting principal —
      // NOT from the request body, which has no `createdBy` member (plain
      // `z.object` createSchema strips one) — so a client cannot claim to be
      // someone else. `null` when no principal is resolvable, which stores
      // nothing and reads back as `null`. CONTRACT: `CreateAssetInput.createdBy`
      // (`CreatedBy | null | undefined`), src/data/asset-repo.ts.
      const asset = await repo.create({
        ...request.body,
        ...(request.body.tags !== undefined
          ? { tagsAddedBy: tagActorFrom(request) }
          : {}),
        createdBy: createdByFrom(request)
      });
      // Audit: asset created (issue #564). One entry, targetId = new asset id.
      emitAudit(
        audit,
        {
          actor: originActor('user'),
          action: 'asset.created',
          targetType: 'asset',
          targetId: asset.id,
          detail: { name: asset.name, status: asset.status }
        },
        request.log
      );
      // `tagInfo` for creation-time tags (issue #1362): a create that carried
      // `tags` has just stamped provenance for every one of them, so the 201
      // body publishes it from the same seam the reads use.
      return reply.code(201).send(assetRead(asset));
    }
  );

  // URL-pull ingest (issue #5). Validates the source (scheme + SSRF guard for
  // HTTP/S), creates an asset (uploading) + an ingest job (pending), and kicks
  // off the in-process pull worker. Returns both ids immediately; the caller
  // polls GET /api/v1/jobs/:id for progress. The asset advances to processing
  // on success or failed on terminal error — all handled by the worker.
  app.post(
    '/ingest-url',
    {
      schema: {
        // Same forwarded-identity headers as POST / (issue #1371): ingest by URL
        // is the other creation path that records a creator.
        headers: creatorHeadersSchema,
        body: ingestUrlSchema,
        response: { 202: ingestAcceptedSchema, 400: errorSchema, 413: errorSchema, 501: errorSchema }
      }
    },
    async (request, reply) => {
      if (!storageFor) {
        return reply
          .code(501)
          .send({ error: 'not_configured', message: 'object storage is not configured' });
      }
      const { sourceUrl, name, title, description, tags, sourceBackend } = request.body;

      // --- External-backend source (issue #548, ADR-017 D4) --------------
      // When the request references a registered external backend, we source the
      // bytes FROM that bucket instead of the OSC-managed default. Rather than
      // pulling into OSC-managed storage (which would need the literal secret the
      // registry never returns — see osc-feedback/incoming-issue548-…), the
      // downstream probe/transcode jobs read `s3://<bucket>/<key>` in place using
      // the registered endpoint + `{{secrets.<name>}}` references (ADR-017 C3).
      // No external credential is ever placed inline in the request or in the
      // stored job record (the job's sourceUrl is `s3://bucket/key`, credential-
      // free) — issue #548 acceptance.
      if (sourceBackend !== undefined) {
        if (!opts.storageBackendRegistry) {
          return reply.code(501).send({
            error: 'not_configured',
            message: 'storage-backend registry is not configured'
          });
        }
        let source: ExternalProbeSource;
        try {
          const creds = await opts.storageBackendRegistry.resolveSourceCredentials(
            STACK_CONFIG_NAMESPACE,
            sourceBackend
          );
          const objectKeyInBucket = externalObjectKeyFromSourceUrl(sourceUrl, creds.bucket);
          source = {
            bucket: creds.bucket,
            objectKey: objectKeyInBucket,
            awsAccessKeyId: creds.awsAccessKeyId,
            awsSecretAccessKey: creds.awsSecretAccessKey,
            ...(creds.s3EndpointUrl ? { s3EndpointUrl: creds.s3EndpointUrl } : {}),
            ...(creds.awsRegion ? { awsRegion: creds.awsRegion } : {}),
            ...(creds.awsSessionToken ? { awsSessionToken: creds.awsSessionToken } : {})
          };
        } catch (err) {
          if (err instanceof UnknownSourceBackendError) {
            return reply.code(err.statusCode).send({ error: 'bad_request', message: err.message });
          }
          throw err;
        }

        const extFallbackName =
          decodeURIComponent(source.objectKey.split('/').filter(Boolean).pop() ?? '') ||
          source.bucket;
        // Per-tag provenance (issue #1360). DECISION: this ingest-by-URL branch
        // is a normal authenticated operator request — the tags come from the
        // request body, not from a background worker — so it records the SAME
        // actor as POST / and POST /:id/tags rather than leaving `addedBy: null`.
        // Added only when `tags` was supplied, so a tagless ingest is unchanged.
        // CONTRACT: `CreateAssetInput.tagsAddedBy`, src/data/asset-repo.ts:872.
        //
        // Immutable creator (issue #1370, completing #1369). URL-pull ingest is a
        // request-bound asset-creating path, so it records the creator through the
        // SAME single mechanism `POST /` uses — `createdByFrom` -> the ONE
        // `getActingPrincipal` helper (src/auth/principal.ts) — rather than a
        // second one. Nothing is read from the request body: `ingestUrlSchema`
        // has no `createdBy` member, so a caller still cannot claim to be someone
        // else. `null` when no principal is resolvable, which stores nothing and
        // reads back as `null`. CONTRACT: `CreateAssetInput.createdBy`
        // (`CreatedBy | null | undefined`), src/data/asset-repo.ts.
        const extAsset = await repo.create({
          name: title ?? name ?? extFallbackName,
          description,
          tags,
          ...(tags !== undefined ? { tagsAddedBy: tagActorFrom(request) } : {}),
          createdBy: createdByFrom(request)
        });
        // Audit: asset created (issue #999, instrumentation convention of #564).
        // Same shape as POST / (assets.ts:2762-2772) — one entry, targetId = the
        // new asset id, `detail.name`/`detail.status` read off the asset as
        // created — plus `sourceUrl`, so an ingest-by-URL creation is
        // distinguishable from a plain POST / in the queryable trail
        // (GET /api/v1/audit). Emitted here, directly after repo.create and
        // BEFORE the objectKey/status update below, for the same reason the
        // default branch does: the asset exists from this point on, so a failure
        // in any later step must not swallow the creation record. `detail.status`
        // is therefore the status at creation, not the post-update one.
        //
        // `sourceUrl` here is the credential-free `s3://bucket/key` locator built
        // below — the exact value the ingest job records (`sourceUrl`, CONTRACT:
        // src/data/job-repo.ts:100) — never the registered external credential,
        // which this path never holds as a literal anyway (#548).
        const extObjectKey = `s3://${source.bucket}/${source.objectKey}`;
        emitAudit(
          audit,
          {
            actor: originActor('user'),
            action: 'asset.created',
            targetType: 'asset',
            targetId: extAsset.id,
            detail: { name: extAsset.name, status: extAsset.status, sourceUrl: extObjectKey }
          },
          request.log
        );
        // The recorded source is the credential-free `s3://bucket/key` locator;
        // the object already lives in the external bucket, so no byte-pull runs
        // and the asset advances straight to `processing`.
        await repo.update(extAsset.id, { objectKey: extObjectKey, status: 'processing' });
        const extJob = await jobs.create({
          type: 'ingest-url',
          assetId: extAsset.id,
          sourceUrl: extObjectKey
        });
        // Audit: ingest-url job submitted (issue #1000). One entry, targetId = the
        // new job id, emitted right after the durable job record exists — the same
        // moment and the same shape the transcode submission uses
        // (src/pipeline/transcode.ts:104-114). `system` origin matches every other
        // `job.*` entry (transcode + package), so the job lifecycle reads as one
        // consistent origin regardless of which surface triggered it.
        emitAudit(
          audit,
          {
            actor: originActor('system'),
            action: 'job.submitted',
            targetType: 'job',
            targetId: extJob.id,
            detail: { jobType: 'ingest-url', assetId: extAsset.id }
          },
          request.log
        );
        await jobs.update(extJob.id, { status: 'running' });
        await jobs.update(extJob.id, { status: 'done', progress: 100 });
        // Audit: this branch settles the job terminally INLINE (the bytes already
        // live in the external bucket, so no pull worker runs and nothing else can
        // ever emit the terminal entry for it). Same shape as the pull worker's
        // success entry (src/pipeline/url-pull-worker.ts) minus `bytesTransferred`,
        // which is meaningless when no bytes were transferred.
        emitAudit(
          audit,
          {
            actor: originActor('system'),
            action: 'job.completed',
            targetType: 'job',
            targetId: extJob.id,
            detail: { jobType: 'ingest-url', assetId: extAsset.id }
          },
          request.log
        );
        // Fire-and-forget probe against the external source (job reads in place).
        // Carries the job's persisted stack (issue #1097) so the detached probe's
        // asset write resolves this stack and not the first-listed one.
        triggerExtraction(extAsset.id, extObjectKey, source, undefined, extJob.stackName, request);
        return reply.code(202).send({ assetId: extAsset.id, jobId: extJob.id });
      }

      // Validate synchronously so a bad URL is a 400, not a background failure.
      const parsed = parseSource(sourceUrl);
      if (parsed.scheme === 'http' || parsed.scheme === 'https') {
        await assertPublicHost(parsed.url.hostname);
      }

      // Derive a default asset name from the URL's last path segment.
      const fallbackName =
        decodeURIComponent(parsed.url.pathname.split('/').filter(Boolean).pop() ?? '') ||
        parsed.url.hostname;

      // Persist editorial title + tags to the user-writable `descriptive`
      // namespace at creation time (issue #343). `title` (preferred) or the
      // legacy `name` alias becomes `descriptive.title`; `tags` becomes
      // `descriptive.tags` — the repository normalizes tags identically to
      // POST /:id/tags, so a later GET returns the submitted values verbatim.
      // Per-tag provenance (issue #1360). DECISION: same as the external-backend
      // branch above — an operator-initiated pull with body-supplied tags records
      // the acting principal, so provenance does not depend on which ingest
      // branch served the request. CONTRACT: `CreateAssetInput.tagsAddedBy`,
      // src/data/asset-repo.ts:872.
      //
      // Immutable creator (issue #1370): recorded here for the SAME reason and by
      // the SAME `createdByFrom` -> `getActingPrincipal` mechanism as the
      // external-backend branch above and `POST /`, so which ingest branch served
      // the request cannot change who the asset says created it. CONTRACT:
      // `CreateAssetInput.createdBy`, src/data/asset-repo.ts.
      const asset = await repo.create({
        name: title ?? name ?? fallbackName,
        description,
        tags,
        ...(tags !== undefined ? { tagsAddedBy: tagActorFrom(request) } : {}),
        createdBy: createdByFrom(request)
      });
      // Audit: asset created (issue #999). Identical shape + placement to the
      // external-backend branch above and to POST / (assets.ts:2762-2772), so an
      // ingest-by-URL creation produces one `asset.created` entry no matter which
      // branch served the request. The recorded `sourceUrl` is the request's own
      // pull URL — the same value already persisted on the ingest job below
      // (`sourceUrl`, CONTRACT: src/data/job-repo.ts:100), so this adds no value
      // the API did not already store.
      emitAudit(
        audit,
        {
          actor: originActor('user'),
          action: 'asset.created',
          targetType: 'asset',
          targetId: asset.id,
          detail: { name: asset.name, status: asset.status, sourceUrl }
        },
        request.log
      );
      const objectKey = `ingest/${asset.id}`;
      await repo.update(asset.id, { objectKey });

      const job = await jobs.create({
        type: 'ingest-url',
        assetId: asset.id,
        sourceUrl
      });

      // Resolved ONCE, here, while the request is still in flight — and reused
      // for both the pull and the extraction that follows it (issue #1058
      // review). `storageFor()` is a cache read keyed on this request's stack
      // name, and a large pull can outlive the resolver TTL; resolving again
      // from the `.then()` below would throw inside a detached promise (silent
      // loss of the extraction plus an unhandled rejection) rather than return
      // the right stack. The handle itself is a plain client wrapper with no
      // TTL of its own, so holding it across the pull is safe.
      const pullStorage = storageFor();

      // Audit: ingest-url job submitted (issue #1000). See the external-backend
      // branch above for the shape rationale. Emitted BEFORE the detached pull
      // runner starts, so the audit trail records the submission regardless of the
      // pull outcome — and the asset's history no longer starts mid-pipeline.
      // `sourceUrl` is deliberately NOT in the detail bag: a pull source may be a
      // pre-signed URL carrying credentials in its query string.
      // This submission and the terminal job.completed/job.failed the worker emits
      // can land in the same millisecond (equal `at`); the audit store mints
      // monotonic ULID ids so GET /api/v1/audit's equal-`at` tiebreak resolves to
      // true write order and never renders the lifecycle inverted (issue #1000
      // review; CONTRACT: monotonic id minting in src/data/audit-repo.ts record()).
      emitAudit(
        audit,
        {
          actor: originActor('system'),
          action: 'job.submitted',
          targetType: 'job',
          targetId: job.id,
          detail: { jobType: 'ingest-url', assetId: asset.id }
        },
        request.log
      );

      // Detached, non-blocking. runPull never throws (records failures on the
      // job), so an unhandled rejection cannot crash the process. Once the pull
      // reaches a terminal state we fire-and-forget technical metadata
      // extraction AND poster-frame extraction against the now-stored object
      // (issues #6, #1050); we only run either if the asset actually advanced to
      // `processing` (pull succeeded).
      //
      // issue #1050: this branch previously ran extraction only, so a
      // URL-ingested asset never got a `thumbnails` entry while an uploaded one
      // did (main.ts onObjectStored runs both). The pull lands the bytes in
      // OSC-managed storage under our own `ingest/<id>` key, so the thumbnail
      // runner's presignedGet of that key resolves exactly as it does for an
      // upload — the two paths are now at parity.
      //
      // Deliberately NOT applied to the external-backend branch above: there
      // objectKey is `s3://<foreign-bucket>/<key>`, and the thumbnail runner
      // resolves its source via deps.storage.presignedGet (thumbnail.ts:119),
      // which cannot presign a bucket this deployment's storage does not own.
      // triggerExtraction takes an externalSource for that case; triggerThumbnail
      // has no equivalent, so calling it there would fail silently. Giving the
      // thumbnail path the same external-source treatment is a separate change.
      void runner(
        {
          jobId: job.id,
          assetId: asset.id,
          objectKey,
          sourceUrl,
          // The stack the job was just created against (issue #1097). The pull
          // is detached and can be re-driven after a process restart, so the
          // worker re-enters this persisted identity rather than depending on
          // the ambient context it inherits from this request.
          stackName: job.stackName
        },
        {
          jobs,
          assets: repo,
          storage: pullStorage,
          quota: opts.quota,
          ...opts.pullDeps,
          // Operational log for the `ingest` stage (issue #995). Threaded after
          // the `pullDeps` spread because `PullDeps` carries no log sink of its
          // own — the worker's start/success/failure entries are the only record
          // the Logs tab gets of a URL-pull ingest, which runs detached and
          // therefore outlives this request.
          pipelineLog,
          pipelineLogErrors: request.log,
          stackLog: request.log,
          // Terminal `job.completed` / `job.failed` emission for this job happens
          // inside the worker, where the pull actually settles (issue #1000).
          // Threaded after the `pullDeps` spread so an injected test dep bag can
          // never silently drop the emitter.
          audit,
          auditLog: request.log
        }
      )
        // The read-back runs in the job's PERSISTED stack (issue #1097) rather
        // than relying on the ambient context this continuation inherited, so it
        // resolves the same repository the pull just wrote to.
        .then(() =>
          runWithPersistedStack(job.stackName, async () => {
            const settled = await repo.get(asset.id);
            if (settled?.status === 'processing') {
              triggerExtraction(asset.id, objectKey, undefined, pullStorage, job.stackName, request);
              // Same `pullStorage` handle, for the same reason (issue #1051
              // review): this runs AFTER the request's work has settled, so
              // `storageFor()` can have aged past the resolver TTL and would throw
              // inside this detached continuation. Passing the handle resolved at
              // request time keeps the thumbnail path symmetric with the
              // extraction path immediately above instead of silently depending on
              // the ambient request-stack context.
              triggerThumbnail(asset.id, objectKey, request, pullStorage);
            }
          })
        )
        // This continuation outlives the request, so nothing is left to surface
        // a rejection: `repo.get` resolves the stack through the ambient context
        // and can fail on its own (a dead CouchDB, a stack de-provisioned mid
        // pull). Logged rather than swallowed, and never rethrown, so an ingest
        // whose extraction could not be kicked off is visible in the operational
        // log instead of arriving as an unhandled rejection (issue #1058 review).
        .catch((err: unknown) => {
          request.log.error(
            { err, assetId: asset.id, jobId: job.id },
            'post-pull metadata/thumbnail extraction could not be started'
          );
        });

      return reply.code(202).send({ assetId: asset.id, jobId: job.id });
    }
  );

  app.get(
    '/',
    {
      schema: {
        querystring: listQuerySchema,
        response: { 200: listSchema, 400: errorSchema }
      }
    },
    async (request, reply) => {
      const { from, to, ...rest } = request.query;
      // An inverted range is a caller mistake, not an empty page (issue #833).
      const created = resolveCreatedRange({ from, to });
      if (!created.ok) {
        return reply.code(400).send({ error: 'invalid_created_range', message: created.message });
      }
      const page = await repo.list({ ...rest, ...created.range });
      // Same derived `retention` member as GET /:id (issue #1034), so a client
      // listing `?status=archived` reads the window from the same contract
      // instead of re-deriving it per row. Non-archived items are untouched.
      return { ...page, items: page.items.map(assetRead) };
    }
  );

  // DEPRECATED free-text alias (issue #346). The canonical, fully-featured search
  // contract is `GET /api/v1/search/` (routes/search.ts) — it exposes the tiered
  // exact-filter + free-text surface (`q`, `tags`, `mimeType`, `metadata.<key>`,
  // TAMS address lookup, pagination) over the wired search projection (#345).
  //
  // This endpoint predates that contract and only ever accepted `q` (a free-text
  // term matched over name/description via AssetRepository.search). For an
  // ALL-ASCII query its match semantics equal the canonical endpoint's `q` tier
  // (the #345 parity regression, test/search-parity.test.ts, covers that case),
  // so it does not return silently-empty where the canonical one would answer.
  //
  // They are NOT identical for an accented query. Since issue #1406 the canonical
  // `q` tier folds accents on both sides (search-repo.ts foldForSearch, except
  // `å ä ö`), while this alias still resolves `q` through a plain lower-cased
  // substring match over the raw stored strings (asset-repo.ts search() /
  // couch-asset-repo.ts search()) — so `cafe` finds `Café` on `GET
  // /api/v1/search/` but NOT here. That is deliberate: #1406 scoped the change to
  // the canonical endpoint, and this alias is frozen for backward compatibility.
  // It is marked `deprecated` in the OpenAPI spec; callers should migrate to
  // `GET /api/v1/search/?q=<term>`, which additionally returns `{ total, page }`
  // and is the accent-insensitive one.
  app.get(
    '/search',
    {
      schema: {
        tags: ['search'],
        summary: 'DEPRECATED — use GET /api/v1/search/',
        description:
          'Deprecated free-text alias. Use the canonical `GET /api/v1/search/?q=<term>` ' +
          'endpoint instead, which answers the same asset set for an all-ASCII query and ' +
          'adds tag, mimeType, metadata, and TAMS filters with `total`/`page` pagination. ' +
          'The two differ on accents: the canonical endpoint ignores them (`cafe` finds ' +
          '`Café`, except for `å ä ö` — issue #1406), while this alias matches the stored ' +
          'text literally and is case-insensitive only. This alias accepts just `q` and ' +
          'returns `{ items }`; it is retained for backward compatibility and will be ' +
          'removed in a future major version.',
        deprecated: true,
        querystring: z.object({
          q: z
            .string()
            .min(1)
            .describe(
              'Case-insensitive free-text query matched against the asset ' +
                'title (the canonical `name` field, persisted at ' +
                '`descriptive.title`) and description — regardless of whether ' +
                'the client set the title through the ingest `title` field or ' +
                'the legacy `name` alias (issue #347). Accents must be typed ' +
                'as stored: this alias is NOT accent-insensitive, so `cafe` ' +
                'does not match `Café` here. Use `GET /api/v1/search/?q=` for ' +
                'accent-insensitive matching (issue #1406).'
            )
        }),
        response: { 200: z.object({ items: z.array(assetSchema) }) }
      }
    },
    async (request, reply) => {
      // Advertise the canonical replacement on every response (RFC 8594 style),
      // so clients can discover the migration target without reading the spec.
      reply.header('deprecation', 'true');
      reply.header('link', '</api/v1/search/>; rel="successor-version"');
      const items = await repo.search(request.query.q);
      // Map through the shared helper like every other existing-asset response
      // (issue #1034): this alias has no status filter, so archived assets DO
      // come back through it, and the response schema is the same `assetSchema`
      // that advertises `retention` for them.
      return { items: items.map(assetRead) };
    }
  );

  // TAMS-addressed lookup resolution (issue #175). Resolves a TAMS flow id (and,
  // optionally, a TAI timerange) to AT MOST ONE ready asset, per the ADR-010 /
  // #174 contract cardinality:
  //   - flowId            -> the single asset whose `tamsFlowIds` INCLUDES it.
  //   - flowId + timerange -> that same asset, additionally requiring its stored
  //     `tamsTimerange` to equal the requested one (v1: exact match; overlap /
  //     containment slicing is deferred).
  //
  // RESOLUTION SOURCE (temporary): the #168 TAMS search index is not on main yet,
  // so this scans the asset REPOSITORY client-side — it pages through the READY
  // assets via `repo.list` (limit/offset up to `total`) and selects the match.
  // -------------------------------------------------------------------------
  // TODO(#168): when the TAMS search index lands, replace this client-side scan
  // with the indexed `tamsFlowId` search query for efficiency (O(1) index hit
  // instead of a full ready-asset page walk). Do NOT widen `ListOptions` here —
  // that field belongs to #168 and adding it now would collide.
  // -------------------------------------------------------------------------
  // Returns:
  //   - the resolved asset when exactly one matches,
  //   - undefined when none matches (unknown / not-yet-indexed / timerange miss),
  //   - the sentinel 'ambiguous' when more than one ready asset carries the flow
  //     (unreachable in v1 since a flow id is deterministic per asset, but the
  //     contract reserves 409 for it, so it is mapped rather than swallowed).
  async function resolveByTamsAddress(
    tamsFlowId: string,
    tamsTimerange: string | undefined
  ): Promise<Asset | undefined | 'ambiguous'> {
    const matches: Asset[] = [];
    // Only READY assets are addressable (uploading/processing/failed/archived are
    // not resolvable media). Page through them with the shared list contract.
    let offset = 0;
    // Guard against an unbounded loop if `total` ever misbehaves.
    for (;;) {
      const page = await repo.list({ status: 'ready', limit: MAX_LIMIT, offset });
      for (const asset of page.items) {
        if (!asset.tamsFlowIds?.includes(tamsFlowId)) {
          continue;
        }
        // flowId + timerange mode: additionally require an exact stored-timerange
        // match (v1 keeps it simple — no partial/overlap slicing yet).
        if (tamsTimerange !== undefined && asset.tamsTimerange !== tamsTimerange) {
          continue;
        }
        matches.push(asset);
        if (matches.length > 1) {
          return 'ambiguous';
        }
      }
      offset += page.limit;
      if (offset >= page.total || page.items.length === 0) {
        break;
      }
    }
    return matches[0];
  }

  // TAMS-addressed lookup route (issue #175, contract ADR-010 / #174).
  //
  // A DEDICATED route (not an overload of `GET /`), because its single-match,
  // 404-on-unknown semantics differ from list semantics. Registered BEFORE the
  // `/:id` param route so the static `/by-tams-address` segment is never shadowed
  // by the param (Fastify's radix router prefers the static segment, and the
  // registration order makes that explicit).
  //
  // Cardinality/pagination: returns a `ListResult`-shaped envelope
  // (`{ items, limit, offset, total }`) for forward-compatibility even though v1
  // resolves to at most one asset.
  //
  // Error -> status mapping (per contract):
  //   - malformed `tamsFlowId` (bad UUID) / `tamsTimerange` (bad TAI) -> 400
  //     (enforced by `tamsLookupQuerySchema` validation before the handler runs).
  //   - unknown address (well-formed but no ready asset carries the flow) -> 404.
  //   - not-yet-indexed -> collapses to 404 (indistinguishable from unknown here).
  //   - ambiguous -> 409 (reserved; unreachable in v1 but mapped, not swallowed).
  app.get(
    '/by-tams-address',
    {
      schema: {
        querystring: tamsLookupQuerySchema,
        response: { 200: listSchema, 400: errorSchema, 404: errorSchema, 409: errorSchema }
      }
    },
    async (request, reply) => {
      const { tamsFlowId, tamsTimerange } = request.query;
      // Resolve the addressing MODE through the ADR-010 contract rather than
      // re-deriving it here. Map the wire params onto the contract's grammar and
      // let `resolveTamsQueryMode` narrow to a typed `flowId` / `flowIdWithTimerange`
      // address. Fastify's querystring validation already rejects malformed input
      // with 400 before this runs, so the catch is defensive (kept so the contract
      // grammar stays authoritative even if the wire schema and contract drift).
      let addr: TamsQueryAddress;
      try {
        addr = resolveTamsQueryMode({ flowId: tamsFlowId, timerange: tamsTimerange });
      } catch {
        const err = new TamsQueryError('malformed');
        return reply.code(err.status as 400 | 404 | 409).send({ error: 'invalid_tams_address' });
      }
      const timerange = addr.mode === 'flowIdWithTimerange' ? addr.timerange : undefined;
      const resolved = await resolveByTamsAddress(addr.flowId, timerange);
      if (resolved === 'ambiguous') {
        // Contract reserves 409 for ambiguity (unreachable in v1); status comes
        // from the contract's error->status map via TamsQueryError.
        const err = new TamsQueryError('ambiguous');
        return reply.code(err.status as 400 | 404 | 409).send({
          error: 'ambiguous_tams_address',
          message: `TAMS flow ${addr.flowId} resolves to more than one asset`
        });
      }
      if (!resolved) {
        // unknown OR not-yet-indexed OR timerange miss all collapse to 404 per
        // the contract taxonomy (both `unknown` and `notYetIndexed` map to 404).
        const err = new TamsQueryError('unknown');
        return reply.code(err.status as 400 | 404 | 409).send({ error: 'not_found' });
      }
      // Forward-compat paginated envelope even though v1 is single-match.
      // Through the composed read seam (issue #1362) so a TAMS-resolved asset
      // carries `tagInfo` like every other asset body; `retention` stays the
      // documented no-op here (this route resolves `ready` assets only).
      return reply
        .code(200)
        .send({ items: [assetRead(resolved)], limit: MAX_LIMIT, offset: 0, total: 1 });
    }
  );

  // External-identifier resolver route (issue #576, ADR-019). Resolves an
  // upstream `{ namespace, id }` correlation to AT MOST ONE asset, so a Media
  // Developer round-tripping with an upstream system of record can fetch the
  // open-videocore asset by their own foreign key.
  //
  // A DEDICATED resolver PATH (not a `GET /?externalId=…` query filter on the
  // list endpoint), mirroring the `/by-tams-address` precedent above: its
  // single-match, 404-on-unknown semantics differ from list semantics, and the
  // two-part composite key expresses cleanly as `/{namespace}/{id}` without the
  // colon-delimited `externalId=ns:id` ambiguity (an upstream id may itself
  // contain a colon, e.g. a URN). Registered BEFORE the `/:id` param route so the
  // static `/by-external-id` segment is never shadowed by the param (Fastify's
  // radix router prefers the static segment; the registration order makes it
  // explicit).
  //
  // Index-backed, NOT a linear scan: the resolution delegates to
  // AssetRepository.getByExternalId, which the CouchDB backend serves with a
  // Mango `$elemMatch` push-down over `administrative.externalIdentifiers`
  // (couch-asset-repo.ts) — the same array-index push-down as the TAMS flow
  // lookup — so CouchDB filters within the tenant database rather than the route
  // paging the whole asset set.
  //
  // Error -> status mapping:
  //   - empty `namespace` / `id` -> 400 (enforced by externalIdParamsSchema
  //     before the handler runs).
  //   - well-formed pair with no matching asset -> 404 (existence not leaked).
  app.get(
    '/by-external-id/:namespace/:id',
    {
      schema: {
        summary: 'Resolve an asset by an upstream external identifier',
        description:
          'Resolve a single asset by the `{ namespace, id }` external identifier ' +
          'correlated to it (ADR-019). `namespace` labels the upstream system of ' +
          'record; `id` is the opaque foreign key in that system. Returns the asset ' +
          'when exactly one carries the pair, or 404 when none does.',
        params: externalIdParamsSchema,
        response: { 200: assetSchema, 400: errorSchema, 404: errorSchema }
      }
    },
    async (request, reply) => {
      const { namespace, id } = request.params;
      const asset = await repo.getByExternalId(namespace, id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      return reply.code(200).send(assetRead(asset));
    }
  );

  // Attach (or change) an upstream external identifier on an asset (issue #577,
  // ADR-019). The write surface #576's lookup reads from — the dedicated system
  // write path for `administrative.externalIdentifiers`, distinct from PATCH /:id
  // (the editorial patch path never touches external ids), so it goes through the
  // repository's attachExternalId seam.
  //
  // PER-NAMESPACE UNIQUENESS: the mode is operator-configurable via the
  // EXTERNAL_ID_UNIQUENESS env var (advisory default vs enforced). It is read at
  // REQUEST time — 12-factor config-via-env, matching the watch-folder /
  // retention env conventions — and threaded down as `enforceUniqueness` so the
  // repository detects the conflict against the CANONICAL CouchDB store
  // (getByExternalId's Mango `$elemMatch`), NOT the disposable PG projection
  // (ADR-005). When enforced and the pair already resolves to a DIFFERENT asset,
  // the write is rejected with 409 `external_id_conflict` naming the conflicting
  // asset id; the advisory default allows the duplicate. Attach is idempotent.
  //
  // Error -> status mapping:
  //   - empty/oversized `namespace`/`id` -> 400 (attachExternalIdBodySchema).
  //   - unknown asset id -> 404.
  //   - duplicate pair on another asset, enforced mode -> 409 (error handler,
  //     ExternalIdConflictError).
  app.post(
    '/:id/external-ids',
    {
      schema: {
        summary: 'Attach an upstream external identifier to an asset',
        description:
          'Attach (or change) an upstream `{ namespace, id }` external identifier ' +
          'on the asset (ADR-019). When per-namespace uniqueness enforcement is ' +
          'enabled by the operator (EXTERNAL_ID_UNIQUENESS=enforced) and the pair ' +
          'already resolves to a different asset, the request is rejected with a ' +
          '409 `external_id_conflict` naming the conflicting asset id. Attaching a ' +
          'pair the asset already carries is a no-op.',
        params: z.object({ id: z.string() }),
        body: attachExternalIdBodySchema,
        response: {
          200: assetSchema,
          400: errorSchema,
          404: errorSchema,
          409: externalIdConflictSchema
        }
      }
    },
    async (request, reply) => {
      const updated = await repo.attachExternalId(request.params.id, {
        namespace: request.body.namespace,
        id: request.body.id,
        // Operator toggle, read per request (12-factor). Advisory default allows
        // duplicates; enforced surfaces ExternalIdConflictError -> 409 via the
        // router error handler.
        enforceUniqueness: externalIdUniquenessEnforced()
      });
      if (!updated) {
        return reply.code(404).send({ error: 'not_found' });
      }
      return reply.code(200).send(assetRead(updated));
    }
  );

  // Detach an upstream external identifier from an asset (issue #867, ADR-019).
  // The missing inverse of the attach route above: without it a mistyped
  // `{ namespace, id }` attached via POST /:id/external-ids was permanent, since
  // PATCH /:id cannot reach the set (UpdateAssetInput carries no
  // `externalIdentifiers` field, asset-repo.ts:613-674). Goes through the
  // dedicated repository seam AssetRepository.detachExternalId (asset-repo.ts:902)
  // for the same reason attach does — CouchDB routes it through updateWithRetry,
  // so the read-modify-write is conflict-safe.
  //
  // PATH SHAPE mirrors the `/by-external-id/:namespace/:id` resolver
  // (assets.ts:2718): the composite external key is addressed as two path
  // segments, so an upstream id containing a colon (e.g. a URN) stays
  // unambiguous. The second segment is named `:externalId` rather than a second
  // `:id` because Fastify's router (find-my-way) silently COLLAPSES duplicate
  // parameter names within one path — the last occurrence wins and the asset id
  // would be lost. The wire path is unchanged:
  // `/api/v1/assets/{id}/external-ids/{namespace}/{externalId}`.
  //
  // IDEMPOTENT by contract: 204 whether or not the asset carried the pair, so a
  // retried or duplicated DELETE is never an error. Detaching a pair that was
  // never attached is NOT a 404 — the asset, not the pair, is the addressed
  // resource, matching the `DELETE /:id/tags/:tag` precedent (assets.ts:4859)
  // where removing an absent tag is a no-op success rather than a 404. 204 (not
  // 200 with the asset) because `assetSchema` declares no `externalIdentifiers`
  // field, so a 200 body would be serialized WITHOUT the very field the caller
  // just changed — an empty success is the honest envelope.
  //
  // Enforcing `(namespace, id)` uniqueness across the array is explicitly OUT OF
  // SCOPE here (deferred to #577); the detach simply removes every entry equal to
  // the pair, so an asset that accumulated a duplicate in advisory mode is
  // cleared in one call.
  //
  // Error -> status mapping:
  //   - empty `namespace` / `externalId` -> 400 (params schema, before handler).
  //   - unknown asset id -> 404 (the ONLY 404 on this route).
  //   - pair not attached -> 204 (idempotent success, not an error).
  app.delete(
    '/:id/external-ids/:namespace/:externalId',
    {
      schema: {
        summary: 'Detach an upstream external identifier from an asset',
        description:
          'Remove the `{ namespace, id }` external identifier from the asset ' +
          '(ADR-019) — the inverse of `POST /assets/{id}/external-ids`, for ' +
          'correcting a mistyped or stale correlation. Idempotent: returns 204 ' +
          'whether or not the asset carried the pair, so a repeated call is never ' +
          'an error. 404 is returned only when the asset itself does not exist.',
        params: z.object({
          id: z.string().describe('Asset id.'),
          namespace: z
            .string()
            .min(1)
            .describe(
              'Upstream system-of-record label the external id belongs to (e.g. ' +
                '`ingest-mam`, `rights-registry`). Required, non-empty.'
            ),
          externalId: z
            .string()
            .min(1)
            .describe(
              'Opaque foreign-key value in that system (UUID / numeric id / slug). ' +
                'Required, non-empty.'
            )
        }),
        response: { 204: z.null(), 400: errorSchema, 404: errorSchema }
      }
    },
    async (request, reply) => {
      const updated = await repo.detachExternalId(request.params.id, {
        namespace: request.params.namespace,
        id: request.params.externalId
      });
      // undefined means the ASSET is unknown — the only not-found case. A pair
      // that was never attached comes back as the unchanged asset, i.e. 204.
      if (!updated) {
        return reply.code(404).send({ error: 'not_found' });
      }
      return reply.code(204).send(null);
    }
  );

  // List the external identifiers attached to an asset (issue #866, ADR-019).
  // The READ-BACK half of the POST route above: `administrative.externalIdentifiers[]`
  // (asset-document.ts:329) is system-owned and deliberately NOT projected onto the
  // asset response envelope (`assetSchema` declares no `externalIdentifiers`, so the
  // fastify-zod serializer strips it from the POST/GET `/:id` bodies), which left the
  // attached pairs unreadable over HTTP. This dedicated sub-resource exposes them
  // without widening the asset envelope.
  //
  // Returned AS STORED: the array mirrors the persisted order and contents of
  // `administrative.externalIdentifiers[]` element for element — no dedup, sort, or
  // reformatting — so a caller sees exactly what the attach path wrote. Each element
  // is the `{ namespace, id }` pair of ExternalIdentifierSchema
  // (asset-document.ts:173-186) / the `ExternalIdentifier` type (asset-repo.ts:281-286).
  //
  // Resolution goes through `repo.get` (id only), matching the sibling write path
  // `attachExternalId(request.params.id, …)` rather than GET `/:id`'s slug fallback,
  // so the id grammar accepted by attach and by this read-back is identical.
  //
  // Error -> status mapping:
  //   - unknown asset id -> 404 `{ error: 'not_found' }` (the same envelope the POST
  //     route and the `/by-external-id` resolver use).
  //   - known asset with no identifiers attached -> 200 `[]` (an empty set is a
  //     valid state, not a miss; the persisted field is optional/absent pre-#575).
  app.get(
    '/:id/external-ids',
    {
      schema: {
        summary: "List an asset's upstream external identifiers",
        description:
          'List the `{ namespace, id }` external identifiers attached to the asset ' +
          '(ADR-019), exactly as stored. `namespace` labels the upstream system of ' +
          'record; `id` is the opaque foreign key in that system. Returns an empty ' +
          'array when the asset carries none, and 404 when the asset id is unknown.',
        params: z.object({ id: z.string() }),
        response: {
          200: z
            .array(
              z.object({
                namespace: z
                  .string()
                  .describe(
                    'Upstream system-of-record label the external id belongs to ' +
                      '(e.g. `ingest-mam`, `rights-registry`).'
                  ),
                id: z
                  .string()
                  .describe(
                    'Opaque foreign-key value in that system (UUID / numeric id / slug).'
                  )
              })
            )
            .describe(
              'External identifiers attached to the asset, in persisted order. ' +
                'Empty when none are attached.'
            ),
          404: errorSchema
        }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // Absent (pre-#575 documents, or an asset that never had one attached) maps to
      // an empty array — `Asset.externalIdentifiers` is optional (asset-repo.ts:568)
      // and docToAsset collapses an empty persisted array to undefined
      // (asset-document.ts:712-715).
      return reply.code(200).send(asset.externalIdentifiers ?? []);
    }
  );

  // Media ID resolver route (ADR-028 D8/§6.6, issue #1368). Resolves the short,
  // human-quotable `<CODE>-<NUMBER>` identifier — the one a customer reads off a
  // purchase order or over the phone — to AT MOST ONE asset.
  //
  // A DEDICATED route, NOT an overload of `/:id`, for a concrete reason
  // (ADR-028 §6.6): `/:id` tells an id from a slug purely by character set
  // (resolveAsset below), and a lower-cased Media ID (`a7kd-000001`) is a
  // structurally VALID slug — `slugify` passes it through unchanged — so a
  // `/:id` fallback would silently shadow either a Media ID or a
  // caller-supplied slug of that shape. Registered BEFORE the `/:id` param
  // route so the static `/by-media-id` segment is never shadowed by the param,
  // exactly as `/by-tams-address` and `/by-external-id/:namespace/:id` above.
  //
  // CASE-INSENSITIVE input, canonical upper-case storage: the param is run
  // through `normaliseMediaId` (data/media-id.ts) first, which strips
  // whitespace, upper-cases, folds the Crockford homoglyphs `I`/`L`->`1` and
  // `O`->`0` on the code half, accepts the value with OR without the hyphen
  // (the code is fixed-width, so the split is unambiguous) and then validates
  // against `MEDIA_ID_PATTERN`. So `a7kd-000001`, `A7KD-000001`, `A7kd-000001`
  // and `a7kd000001` all resolve the same asset.
  //
  // WORKSPACE-SCOPED, with no cross-workspace leak: resolution goes through
  // `AssetRepository.getByMediaId`, and one workspace is one CouchDB database
  // here (ADR-003 structural isolation, per-workspace-repos.ts), so a Media ID
  // minted in another workspace is not reachable from this request at all. The
  // 404 below is therefore the SAME answer for "no such Media ID" and "someone
  // else's Media ID" — existence is never leaked by the status code or body.
  //
  // Error -> status mapping:
  //   - a value that is not a Media ID after normalisation -> 400
  //     `invalid_media_id` (a malformed identifier is a caller mistake, not a
  //     miss, and it never reaches the database).
  //   - a well-formed Media ID no asset in THIS workspace carries -> 404
  //     `not_found`, the same envelope `/by-external-id` returns.
  app.get(
    '/by-media-id/:mediaId',
    {
      schema: {
        summary: 'Resolve an asset by its Media ID',
        description:
          'Resolve a single asset by its Media ID (ADR-028) — the short, ' +
          'human-quotable permanent identifier `<CODE>-<NUMBER>`, a ' +
          'four-character workspace code (Crockford base32, no I/L/O/U) plus a ' +
          'per-workspace running number zero-padded to six digits and widening ' +
          'past 999999, so do not assume a fixed total length. Matching is ' +
          'CASE-INSENSITIVE and the hyphen is optional: `A7KD-000001`, ' +
          '`a7kd-000001` and `a7kd000001` all resolve the same asset, and the ' +
          'code half additionally folds the Crockford homoglyphs `I`/`L` to `1` ' +
          'and `O` to `0`. The lookup is scoped to the caller’s workspace, so ' +
          'a Media ID belonging to another workspace is indistinguishable from ' +
          'an unknown one: both answer 404 `not_found`. A value that is not a ' +
          'Media ID at all is rejected with 400 `invalid_media_id`.',
        params: mediaIdParamsSchema,
        response: { 200: assetSchema, 400: errorSchema, 404: errorSchema }
      }
    },
    async (request, reply) => {
      const canonical = normaliseMediaId(request.params.mediaId);
      if (!canonical) {
        return reply.code(400).send({
          error: 'invalid_media_id',
          message:
            `"${request.params.mediaId}" is not a Media ID. The format is ` +
            '<CODE>-<NUMBER>: four Crockford base32 characters (0-9, A-Z ' +
            'excluding I, L, O, U) then at least six digits, e.g. A7KD-000001. ' +
            'Case does not matter and the hyphen may be omitted.'
        });
      }
      const asset = await repo.getByMediaId(canonical);
      if (!asset) {
        // Unknown in this workspace OR owned by another workspace — the same
        // 404, deliberately: the repository is scoped to this workspace's
        // database, so the route cannot tell the two apart and must not try.
        return reply.code(404).send({ error: 'not_found' });
      }
      return reply.code(200).send(assetRead(asset));
    }
  );

  // Resolve a path `:id` that may be either the ULID id or the human-readable
  // slug (issue #132), scoped to the caller's workspace. A value shaped like a
  // ULID resolves by id; otherwise (or when the id lookup misses) it falls back
  // to a slug lookup. Both lookups go through the workspace-scoped repository, so
  // the 404 semantics are preserved when neither matches. Slugs and ULIDs use
  // disjoint character sets (lowercase-hyphen vs. Crockford base32), so there is
  // no ambiguity between the two.
  async function resolveAsset(
    idOrSlug: string
  ): Promise<Awaited<ReturnType<AssetRepository['get']>>> {
    if (isUlid(idOrSlug)) {
      return repo.get(idOrSlug);
    }
    return repo.getBySlug(idOrSlug);
  }

  app.get(
    '/:id',
    {

      schema: {
        params: z.object({ id: z.string() }),
        response: { 200: assetSchema, 404: errorSchema, 410: errorSchema }
      }
    },
    async (request, reply) => {
      const idOrSlug = request.params.id;
      // Tombstone semantics (issue #326): a purged archived asset's document is
      // replaced in place by a tombstone. A read by its former id must return
      // 410 Gone (the resource existed and was intentionally removed), NOT 404.
      // getState() surfaces that distinction only for the ULID id path; slugs
      // fall through to the ordinary slug lookup (a purged asset drops out of the
      // slug index, so a former slug resolves to 404 as before).
      if (isUlid(idOrSlug)) {
        const state = await repo.getState(idOrSlug);
        if (state.kind === 'tombstone') {
          return reply.code(410).send({ error: 'gone', message: 'asset has been purged' });
        }
        if (state.kind === 'asset') {
          // `retention` (issue #1034) is attached here, not persisted: an
          // archived asset reports its earliest-possible purge time derived from
          // the live retention policy; any other asset is unchanged.
          return reply.code(200).send(assetRead(state.asset));
        }
        return reply.code(404).send({ error: 'not_found' });
      }
      const asset = await resolveAsset(idOrSlug);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      return reply.code(200).send(assetRead(asset));
    }
  );

  // Enumerate every version in an asset's version chain (issue #118; contract
  // documented by ADR-024, issue #905).
  //
  // Workspace-scoped and behind `authenticate`. Returns all assets sharing the
  // target's `versionGroupId`, oldest first, so a client can "show all versions
  // of this asset", compare, or roll back. An asset that has never participated
  // in a clip/export/rewrap version chain returns just itself (single-member
  // chain). DISTINCT from ?parentId= listing, which enumerates rendition/child
  // hierarchy, not edit versions.
  //
  // Envelope (ADR-024):
  //   - assetId          the id that was queried (echoed; always a member)
  //   - versionGroupId   the lineage id shared by every member. Absent only for
  //                      a never-versioned asset, which has no group yet.
  //   - currentVersionId the current version, chosen SERVER-SIDE (see
  //                      currentVersionId() in asset-repo.ts). Always names a
  //                      member of `versions`. Clients must read this field and
  //                      must NOT re-derive it as "the last array element" —
  //                      the newest `ready` member wins, so archived, failed
  //                      and still-in-flight members are skipped whenever a
  //                      usable one exists, and the two differ. It names the
  //                      head of the lineage, NOT a guarantee of `ready`:
  //                      check the named member's own `status` before
  //                      dereferencing it.
  //   - versions         the whole chain, oldest first (createdAt, then id).
  //                      Includes `archived` members: this is lineage history,
  //                      not a live-asset listing. Each member carries
  //                      `versionOfAssetId`, so the chain's TREE topology is
  //                      reconstructible client-side (ADR-024: chains branch).
  //
  //   200 — the version chain (always includes the target); 404 — unknown asset
  app.get(
    '/:id/versions',
    {
      schema: {
        params: z.object({ id: z.string() }),
        response: {
          200: z.object({
            assetId: z.string(),
            versionGroupId: z.string().optional(),
            currentVersionId: z.string(),
            versions: z.array(assetSchema)
          }),
          404: errorSchema
        }
      }
    },
    async (request, reply) => {
      const versions = await repo.listVersions(request.params.id);
      if (!versions) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // Read the group off the TARGET asset rather than searching the returned
      // page for it. The page is capped at MAX_LIMIT (couch-asset-repo.ts:624-627,
      // ADR-024 D6), so on a truncated lineage the target can be absent from
      // `versions` and a search would falsely report `versionGroupId: undefined`
      // — i.e. "never versioned" — for an asset that is demonstrably versioned.
      const target = await repo.get(request.params.id);
      // listVersions always includes the target itself, so the chain is
      // non-empty here and currentVersionId() cannot return undefined. The
      // fallback keeps the field non-optional in the contract regardless.
      const current = currentVersionId(versions) ?? request.params.id;
      return reply.code(200).send({
        assetId: request.params.id,
        versionGroupId: target?.versionGroupId,
        currentVersionId: current,
        // The chain deliberately includes `archived` members (lineage history),
        // so each one carries the same derived `retention` window GET /:id
        // reports (issue #1034); live members carry none.
        versions: versions.map(assetRead)
      });
    }
  );

  // Delivery URL generation (issue #14). Closes the pipeline loop: ingest ->
  // transcode -> package -> deliver. Workspace-scoped and behind `authenticate`.
  // Resolution order:
  //   - If the asset has packaged HLS/DASH output (`manifestUrls` from issue #9)
  //     those URLs are returned directly (they are already public CMAF
  //     manifests served from the packaged bucket / CDN).
  //   - Otherwise, if the asset has a stored source object (`objectKey`) we mint
  //     a presigned GET URL so the raw source can be downloaded/played.
  //   - If neither is available the asset has nothing to deliver -> 404.
  // Presigned source URLs expire after DELIVERY_URL_TTL_SECONDS (default 1h).
  // On the source-only path the body's `status` reflects the asset's lifecycle
  // status: a `failed` asset is reported as `status: 'failed'`, never `ready`
  // (issue #810).
  //   200 — delivery URLs returned
  //   404 — unknown/foreign asset, or asset has no deliverable output
  //   501 — a source-only asset but object storage is not configured here
  app.get(
    '/:id/delivery',
    {
      
      schema: {
        params: z.object({ id: z.string() }),
        response: { 200: deliverySchema, 404: errorSchema, 501: errorSchema }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }

      const ttl = deliveryUrlTtlSeconds();
      const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();

      // Protection signalling for a protected asset (ADR-008 §9, issue #1266).
      // Resolved ONCE and spread into every PACKAGED-output response below, so
      // the block travels with the manifests it describes. Deliberately NOT
      // added to the source-object fallback further down: that path advertises
      // the stored, UNENCRYPTED source object, and signalling key systems for
      // clear bytes would make a player fail where it would otherwise play.
      // `{}` when DRM is off or the asset is not protected, so `...drmBlock`
      // adds no key at all (never `drm: null`, never `drm: {}`).
      const drm = deliveryDrmFor(asset);
      const drmBlock = drm ? { drm } : {};

      // Resolve the per-role storage backend metadata for this asset's stack
      // (issue #211/#213), carried on the resolved connections so no extra
      // parameter-store read is needed here. When absent (stack predates #211,
      // env-override path, or in-memory) both roles behave as the default
      // per-stack MinIO backend and delivery keeps its proxied behaviour.
      const stackStorage = request.connections?.storage;
      // For 'external' backends we emit URLs against the operator's public/CDN
      // origin (publicBaseUrl) or an endpointUrl-derived object URL. For 'minio'
      // (or unset) these resolve to undefined and the MinIO delivery-mode path
      // (proxy/public, #200/#201/#859) handles the per-stack backend below.
      const packagedBase = externalPublicBaseUrl(stackStorage?.packaged);
      const sourceBase = externalPublicBaseUrl(stackStorage?.source);
      // Public origin for the DEFAULT per-stack MinIO backend (issue #859).
      // PACKAGED_PUBLIC_BASE_URL wins when set; otherwise a PROVISIONED stack's
      // OWN MinIO endpoint (StackConfig.minioEndpoint) IS the public origin for
      // its packaged bucket, so a zero-config stack advertises absolute,
      // anonymously fetchable manifest URLs instead of falling through to the
      // authorized stream proxy below. That is sound precisely because this
      // codebase applies the anonymous-read policy to the packaged bucket when it
      // provisions the stack (routes/provision.ts, issue #199).
      //
      // The endpoint comes from `stackResolvedMinioEndpoint`, NOT from
      // `s3Config.endpoint` directly: on the env-override path (COUCHDB_URL /
      // MINIO_URL) that same field carries MINIO_URL verbatim for a MinIO we never
      // policy-configured, so deriving an origin there would swap a working
      // authorized proxy URL for one that 403s. It returns undefined for the
      // env-override and in-memory paths, keeping their pre-#859
      // relative-then-proxy behaviour unchanged.
      const packagedPublicBase = packagedPublicOrigin(
        stackResolvedMinioEndpoint(request.connections)
      );

      // Preferred: packaged streaming manifests (issue #9 / #200 / #201 / #213).
      if (asset.manifestUrls && (asset.manifestUrls.hls || asset.manifestUrls.dash)) {
        // Destination-aware URLs (issue #210). With a per-execution destination
        // override (#207), the packager's output is relocated (#208) to a
        // different bucket/prefix and the resolved location is recorded on the
        // execution as `resolvedOutputLocation`. When present, the delivery URLs
        // must point at THAT location, not the instance-default one baked into
        // `asset.manifestUrls`. We reuse the same execution lookup the pipeline
        // routes use (`listByAsset`) and pick the most recent execution that
        // actually relocated (has a `resolvedOutputLocation`). This is the most
        // caller-explicit signal, so it takes precedence over the backend-derived
        // delivery paths below. When none relocated, fall through to those.
        const relocated = opts.pipelineRepository
          ? await latestRelocatedLocation(opts.pipelineRepository, asset.id)
          : undefined;
        if (relocated) {
          const urls = manifestUrlsForLocation(relocated, packagedRelocationOrigin());
          return reply.code(200).send({
            assetId: asset.id,
            status: 'ready',
            // Keep the same per-manifest presence as the default output: only
            // advertise the manifests the packaged output actually produced.
            urls: {
              ...(asset.manifestUrls.hls ? { hls: urls.hls } : {}),
              ...(asset.manifestUrls.dash ? { dash: urls.dash } : {})
            },
            ...drmBlock,
            expiresAt
          });
        }
        // External storage backend (#213): the object store / CDN is itself the
        // public origin, so re-host the stored manifest object-key path against
        // it (deterministic manifest names — index.m3u8 / manifest.mpd — are
        // preserved by reusing the stored path). This supersedes the MinIO
        // proxy/public delivery modes below, which only apply to the per-stack
        // MinIO backend that blocks external GETs.
        if (packagedBase) {
          const rehostBucket = request.connections?.packagedBucket ?? packagedBucket();
          const rehost = (manifestUrl: string | undefined): string | undefined => {
            if (!manifestUrl) return undefined;
            return externalObjectUrl(packagedBase, objectKeyFromManifest(manifestUrl, rehostBucket));
          };
          return reply.code(200).send({
            assetId: asset.id,
            status: 'ready',
            urls: { hls: rehost(asset.manifestUrls.hls), dash: rehost(asset.manifestUrls.dash) },
            ...drmBlock,
            expiresAt
          });
        }
        // Default per-stack MinIO backend — apply the delivery-mode logic (#201).
        // PRECEDENCE (issue #201): the delivery mode is a single mutually-exclusive
        // config flag (DELIVERY_MODE), never both at once:
        //   - proxy  -> advertise proxy URLs that stream packaged objects back
        //               through the authorized `/:id/stream/*` route below. The
        //               packaged bucket stays private (no anonymous read).
        //   - public -> advertise the CMAF manifest URLs recorded on the asset,
        //               resolved to the public-facing MinIO/CDN origin at read
        //               time (issue #200); a missing/invalid public origin is
        //               surfaced as an explicit 501, not a relative/internal path.
        // The two modes have deliberately DIFFERENT security postures — an
        // anonymously readable bucket versus a bearer-authorized API route — and
        // `src/pipeline/packaging.ts DELIVERY_MODES` documents them as never both
        // active. So neither branch may borrow the other's URLs to satisfy a
        // resolvability requirement (issue #860): an unresolvable origin is a
        // CONFIGURATION problem, reported as `not_configured` naming the missing
        // variable, not a routing problem to be silently worked around. Until
        // #860 the `public` branch fell back to proxy URLs, which left a
        // deployment nominally `public` while behaving as `proxy` and hid the
        // unset origin behind a ready-looking 200.
        if (deliveryMode() === 'proxy') {
          const proxyBase = assetsBaseUrl(request.url);
          // A proxy URL is only fully resolvable when the API's public origin is
          // configured (PUBLIC_BASE_URL). Without it `assetsBaseUrl` yields a
          // relative path, so `proxyManifestUrlsFor` would produce a bare,
          // non-resolvable URL — exactly what issue #506 forbids advertising as
          // ready. In that case public delivery is NOT configured: return an
          // unambiguous `not_configured` response (no playback URL) plus the
          // packaged-location metadata for deterministic client-side resolution.
          if (!isAbsoluteUrl(proxyBase)) {
            return reply.code(200).send({
              ...notConfiguredDelivery(asset, expiresAt, MISSING_API_ORIGIN),
              ...drmBlock
            });
          }
          const proxied = proxyManifestUrlsFor(asset.id, proxyBase);
          return reply.code(200).send({
            assetId: asset.id,
            status: 'ready',
            // Only advertise a proxy URL for a format the asset actually produced.
            urls: {
              hls: asset.manifestUrls.hls ? proxied.hls : undefined,
              dash: asset.manifestUrls.dash ? proxied.dash : undefined
            },
            ...drmBlock,
            expiresAt
          });
        }
        try {
          // In the default `public` mode, `resolvePublicManifestUrl` resolves the
          // stored manifest path against `packagedPublicBase` — the explicit
          // PACKAGED_PUBLIC_BASE_URL when set, else the resolved stack's own
          // MinIO origin (issue #859). The stored value itself is a bucket-
          // prefixed object-key path (e.g.
          // `/openvideocore-packaged/<id>/<uuid>/index.m3u8`) with no
          // scheme/host, so it only becomes fetchable once joined onto that
          // origin. When NO origin is resolvable at all the stored value comes
          // back verbatim (issue #320) and is still non-absolute.
          //
          // That case is a MISSING PUBLIC ORIGIN, and it is reported as such
          // (issue #860). This branch deliberately never touches
          // `assetsBaseUrl` / `proxyManifestUrlsFor`: borrowing the proxy
          // mode's authorized `/stream/*` URLs here would put the deployment in
          // both delivery postures at once — the state
          // `src/pipeline/packaging.ts DELIVERY_MODES` says cannot occur — and,
          // worse, would conceal the very misconfiguration that triggered it
          // behind a ready-looking 200 whose URL then 401s for the caller. A
          // deployment that WANTS proxy delivery selects it with
          // DELIVERY_MODE=proxy, which is handled above.
          const toPublicUrl = (stored: string | undefined): string | undefined => {
            if (!stored) return undefined;
            const resolved = resolvePublicManifestUrl(stored, packagedPublicBase);
            return isAbsoluteUrl(resolved) ? resolved : undefined;
          };
          const hls = toPublicUrl(asset.manifestUrls.hls);
          const dash = toPublicUrl(asset.manifestUrls.dash);
          // Neither format resolved to a playable URL although packaged output
          // exists → the packaged bucket's public origin is not configured.
          // Never advertise a 200 that looks ready with no resolvable URL
          // (issue #506): emit the explicit `not_configured` signal, the
          // resolution metadata, and the name of the setting that is missing
          // (issue #860) so the operator can fix it instead of debugging a 401.
          if (!hls && !dash) {
            return reply.code(200).send({
              ...notConfiguredDelivery(asset, expiresAt, MISSING_PUBLIC_ORIGIN),
              ...drmBlock
            });
          }
          return reply.code(200).send({
            assetId: asset.id,
            status: 'ready',
            urls: { hls, dash },
            ...drmBlock,
            expiresAt
          });
        } catch (err) {
          if (err instanceof PublicManifestBaseUrlError) {
            return reply.code(501).send({
              error: 'not_configured',
              message: err.message
            });
          }
          throw err;
        }
      }

      // Fallback: the raw source object. For an external source backend emit a
      // public/derived object URL (never credential-bearing) against the source
      // public base. For the MinIO backend keep the presigned-GET proxy path,
      // which requires object storage to be configured.
      //
      // Readiness on this path is the asset's OWN lifecycle status (issue
      // #810), not merely "a source object exists". Reaching here means the
      // asset produced NO packaged HLS/DASH output; if its lifecycle ended in
      // `failed` (`AssetStatus`, src/data/asset-repo.ts:25-29) then there is no
      // playable output at all, and `ready` — documented above as "a
      // fully-resolvable playback or download URL" — would tell a consumer the
      // opposite of the truth. Such an asset is reported as `failed`: the
      // source URL is still emitted (useful for diagnosing the failure or
      // re-ingesting), but no consumer keying off `status` can mistake it for
      // playable. A `failed` asset that DOES have packaged manifests is handled
      // by the branch above and stays `ready` — that output really is playable.
      if (asset.objectKey) {
        const sourceStatus = asset.status === 'failed' ? 'failed' : 'ready';
        if (sourceBase) {
          const source = externalObjectUrl(sourceBase, asset.objectKey);
          return reply
            .code(200)
            .send({ assetId: asset.id, status: sourceStatus, urls: { source }, expiresAt });
        }
        if (!storageFor) {
          return reply.code(501).send({
            error: 'not_configured',
            message: 'object storage is not configured'
          });
        }
        const source = await storageFor().presignedGet(asset.objectKey, ttl);
        return reply
          .code(200)
          .send({ assetId: asset.id, status: sourceStatus, urls: { source }, expiresAt });
      }

      // Nothing to deliver yet (no packaged output and no stored source object).
      return reply.code(404).send({
        error: 'no_delivery',
        message: 'asset has no packaged output or stored source object to deliver'
      });
    }
  );

  // DRM state of one asset (ADR-008 §9 `GET /api/v1/assets/{id}/drm`, issue
  // #1266). The full persisted `AssetDrm` block of §8 — the lifecycle view the
  // delivery route deliberately does NOT carry (it signals only a `protected`
  // package, see `deliveryDrmFor`), so a client that needs to know a protection
  // is `pending` or why it `failed` reads it here.
  //
  // NO KEY MATERIAL (ADR-008 D4/§10, src/drm/key-provider.ts:107-109): the
  // response is the persisted block, which has no `key` member, sent through
  // the closed `assetDrmSchema`.
  //   200 — the asset's DRM block
  //   404 — unknown/foreign asset (existence is not leaked), or the asset has
  //         no DRM record (it was never requested for protection)
  //   501 — `not_configured`: DRM is off on this deployment (ADR-008 D9)
  app.get(
    '/:id/drm',
    {
      schema: {
        params: z.object({ id: z.string() }),
        response: {
          200: assetDrmSchema,
          404: errorSchema,
          [DRM_NOT_CONFIGURED_STATUS]: errorSchema
        }
      }
    },
    async (request, reply) => {
      // Flag gate FIRST and with NO I/O (`drmGateClosed`, src/drm/drm-config.ts):
      // a flag-off deployment answers the uniform 501 every DRM route answers
      // without reading the asset at all, so the kill switch is total rather
      // than cosmetic.
      if (drmGateClosed(reply)) return;
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // No protection was ever requested for this asset, so there is no state
      // to report. A 404 rather than an empty 200: "no DRM record" is not a DRM
      // record with empty fields.
      if (!asset.drm) {
        return reply.code(404).send({
          error: 'not_found',
          message: 'asset has no DRM record'
        });
      }
      return reply.code(200).send(asset.drm);
    }
  );

  // Proxy delivery of packaged output (issue #201). The alternative to the
  // anonymous-public bucket: instead of exposing the packaged bucket for
  // anonymous GET, packaged objects (manifests + CMAF segments) are streamed
  // back through THIS authorized route, so the bucket stays private (desirable
  // for multi-tenant deployments). `GET /:id/delivery` advertises these URLs
  // when DELIVERY_MODE=proxy; a player fetches the manifest here and, because
  // manifest segment references are relative, resolves each segment back through
  // this same prefix (`.../:id/stream/<relative>`).
  //
  // The wildcard `*` is the object path RELATIVE to the asset's packaged prefix
  // (e.g. `index.m3u8`, `manifest.mpd`, `seg-00001.m4s`). It maps to the key
  // `outputPrefix(assetId)/<relative>` inside the PACKAGED bucket. The SOURCE
  // bucket is never touched here — only packaged output is proxied.
  //   200 — object stream
  //   404 — unknown asset, or the packaged object does not exist
  //   501 — object storage is not configured here
  app.get(
    '/:id/stream/*',
    {
      schema: { params: z.object({ id: z.string(), '*': z.string() }) }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }

      const storageClient = request.connections?.storageClient;
      if (!storageClient) {
        return reply.code(501).send({
          error: 'not_configured',
          message: 'object storage is not configured'
        });
      }

      // Reject empty / traversal paths early; WorkspaceStorage.scopedKey also
      // rejects `..`, but returning a clean 404 avoids leaking a 500.
      const relative = request.params['*'].replace(/^\/+/, '');
      if (relative.length === 0 || relative.includes('..')) {
        return reply.code(404).send({ error: 'not_found' });
      }

      // Bind storage to the private PACKAGED bucket (mirrors the /:id/files
      // rendition handling, which builds a WorkspaceStorage per target bucket).
      const bucket = request.connections?.packagedBucket ?? packagedBucket();
      const packagedStorage = new WorkspaceStorage(storageClient, bucket);
      // Resolve the REAL packaged prefix the packager wrote under (issue #503):
      // the persisted job-nested `<assetId>/<packagerJobId>` (#502), or the lazy
      // list fallback, or the historical flat `packaged/<id>`. The master
      // manifests (`index.m3u8`/`manifest.mpd`) and every relatively-referenced
      // child playlist/segment all live under this prefix, so the SAME prefix is
      // used both for the object key AND the manifest-rewrite context — keeping
      // the rewritten child references (which resolve back through this route)
      // consistent with the objects they map to.
      const streamPrefix = await resolveStreamPrefix(asset, storageClient, bucket);
      const objectKey = `${streamPrefix}/${relative}`;
      const contentType = contentTypeForPackagedObject(relative);

      // stat first so we can (a) return a clean 404 for a missing object without
      // opening a body stream, (b) advertise Accept-Ranges + Content-Length, and
      // (c) resolve a Range header against the real object size. statObject
      // returns undefined for a missing key (mapped to 404 below).
      let stat: Awaited<ReturnType<WorkspaceStorage['statObject']>>;
      try {
        stat = await packagedStorage.statObject(objectKey);
      } catch (err) {
        if (
          (err as { code?: string }).code === 'NoSuchKey' ||
          (err as { code?: string }).code === 'NotFound'
        ) {
          return reply.code(404).send({ error: 'not_found' });
        }
        throw err;
      }
      if (!stat) {
        return reply.code(404).send({ error: 'not_found' });
      }

      // Honor a single HTTP Range request for segment fetches. Manifests are
      // small and typically fetched whole, but players routinely issue ranged
      // GETs for CMAF media segments; supporting them keeps byte-range addressed
      // playback working through the proxy (issue #339). A malformed/multi-range
      // header falls through to a full 200 response (a valid outcome per RFC 7233).
      const parsed = parseByteRange(request.headers['range'], stat.size);
      if (parsed && 'unsatisfiable' in parsed) {
        return reply
          .code(416)
          .header('Content-Range', `bytes */${stat.size}`)
          .send({ error: 'range_not_satisfiable' });
      }

      // Manifests (.m3u8/.mpd) are rewritten so their child references — variant
      // playlists, the audio group, CMAF init + media segments, DASH
      // BaseURL/SegmentTemplate — resolve back through THIS proxy prefix instead
      // of escaping to a bare object-store host or an unsigned URL (issue #340,
      // building on #333). The rewrite is a text transform applied ONLY to the
      // proxied response: the stored bytes are never mutated. Because the
      // transform changes the body length, a manifest is served whole (200) and
      // never as a Range slice — Range remains for the (untouched) segment bytes.
      if (isManifestPath(relative)) {
        let manifestBody: string;
        try {
          const stream = await packagedStorage.getObject(objectKey);
          manifestBody = await readStreamToString(stream);
        } catch (err) {
          if (
            (err as { code?: string }).code === 'NoSuchKey' ||
            (err as { code?: string }).code === 'NotFound'
          ) {
            return reply.code(404).send({ error: 'not_found' });
          }
          throw err;
        }

        // Proxy base up to and including `<id>/stream` (no trailing slash), so
        // `<proxyBase>/<relative>` is a proxy URL for a packaged object. Derived
        // from the request path (minus the wildcard tail), PUBLIC_BASE_URL-aware
        // so the rewritten URLs share the origin the delivery endpoint advertises.
        const proxyBase = streamProxyBaseUrl(request.url, request.params['*']);
        const rewriteCtx: ManifestRewriteContext = {
          proxyBase,
          manifestRelativePath: relative,
          packagedPrefix: streamPrefix,
          packagedBucket: bucket
        };
        const rewritten = rewriteManifest(relative, manifestBody, rewriteCtx);

        return reply
          .header('Content-Type', contentType)
          .header('Cache-Control', 'no-cache')
          .send(rewritten);
      }

      // Segments are immutable so may be cached; manifests handled above. Keep it
      // conservative and let a fronting CDN/proxy override if desired.
      // Accept-Ranges advertises range support so a player knows it can issue
      // ranged segment GETs.
      reply
        .header('Content-Type', contentType)
        .header('Cache-Control', 'no-cache')
        .header('Accept-Ranges', 'bytes');

      try {
        if (parsed) {
          const length = parsed.end - parsed.start + 1;
          const stream = await packagedStorage.getPartialObject(
            objectKey,
            parsed.start,
            length
          );
          return reply
            .code(206)
            .header('Content-Range', `bytes ${parsed.start}-${parsed.end}/${stat.size}`)
            .header('Content-Length', String(length))
            .send(stream);
        }
        const stream = await packagedStorage.getObject(objectKey);
        return reply
          .header('Content-Length', String(stat.size))
          .send(stream);
      } catch (err) {
        // A key that vanished between stat and read (or a backend NoSuchKey) is a
        // 404 rather than a 500 so a racing purge does not leak an error.
        if (
          (err as { code?: string }).code === 'NoSuchKey' ||
          (err as { code?: string }).code === 'NotFound'
        ) {
          return reply.code(404).send({ error: 'not_found' });
        }
        throw err;
      }
    }
  );

  // Unified files view (issue #119). A DERIVED / additive read model that folds
  // the asset's three separate storage fields into one shape callers can consume
  // without reassembling it themselves:
  //   - `objectKey`   (the stored source)      -> one `file` of type `source`
  //   - each `renditions[]` entry (issue #8)   -> a `file` of type `rendition`
  //   - `manifestUrls` (HLS/DASH, issue #9)    -> `fileGroups`
  // The legacy fields on the asset are UNCHANGED — this endpoint never writes.
  // Each `file` carries a PRESIGNED GET `url` (minted the same way as the
  // /:id/delivery source fallback above) so a caller downloads without MinIO
  // creds. Package manifests are already public CMAF URLs, so `fileGroups` carry
  // the manifest URL directly (no per-segment signing).
  //   200 — the projection (files / fileGroups may each be empty)
  //   404 — unknown/foreign asset (existence not leaked; matches sibling routes)
  //   501 — one or more files need presigning but object storage is not
  //         configured here (same not_configured convention as /:id/delivery)
  app.get(
    '/:id/files',
    {
      schema: {
        params: z.object({ id: z.string() }),
        response: { 200: assetFilesSchema, 404: errorSchema, 501: errorSchema }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }

      // Collect the object keys that must be presigned (source + renditions).
      // Groups (manifests) are already-public URLs and need no signing.
      const sourceKey = asset.objectKey;
      const renditions = asset.renditions ?? [];
      const needsPresign = Boolean(sourceKey) || renditions.length > 0;

      // Match /:id/delivery: only 501 when we actually have a key to sign and no
      // storage is configured to sign it. An asset with only manifests (or no
      // files at all) still returns 200 with an empty/group-only projection.
      if (needsPresign && !storageFor) {
        return reply.code(501).send({
          error: 'not_configured',
          message: 'object storage is not configured'
        });
      }

      const ttl = deliveryUrlTtlSeconds();
      const storage = storageFor ? storageFor() : undefined;

      const files: z.infer<typeof assetFileSchema>[] = [];

      // Source object -> one `source` file. `id` is the fixed literal "source"
      // (an asset has at most one source object), giving a stable, addressable id.
      if (sourceKey) {
        files.push({
          id: 'source',
          type: 'source',
          name: fileNameFromKey(sourceKey),
          format: formatFromKey(sourceKey),
          objectKey: sourceKey,
          // storage is defined here: needsPresign is true so the 501 guard above
          // already returned if storageFor was absent.
          url: await storage!.presignedGet(sourceKey, ttl)
        });
      }

      // Each rendition -> a `rendition` file. The rendition already carries a
      // stable ULID `id` (asset-repo Rendition.id), so the file id is derived
      // deterministically as `rendition:<renditionId>` — stable across calls and
      // unique even if two rungs share a label.
      //
      // Renditions from Encore store their objectKey as an S3 URI
      // (s3://openvideocore-packaged/transcode/<id>/rendition.mp4) because Encore
      // writes to a separate packaged bucket. Parse the URI to get the actual
      // bucket + key and presign from the right storage.
      const storageClient = request.connections?.storageClient;
      for (const r of renditions) {
        const s3Uri = parseS3Uri(r.objectKey);
        let url: string;
        let exposedKey: string;
        if (s3Uri && storageClient) {
          const rendStorage = new WorkspaceStorage(storageClient, s3Uri.bucket);
          url = await rendStorage.presignedGet(s3Uri.key, ttl);
          exposedKey = s3Uri.key;
        } else {
          url = await storage!.presignedGet(r.objectKey, ttl);
          exposedKey = r.objectKey;
        }
        files.push({
          id: `rendition:${r.id}`,
          type: 'rendition',
          name: fileNameFromKey(exposedKey),
          format: formatFromKey(exposedKey),
          objectKey: exposedKey,
          url,
          label: r.label,
          width: r.width,
          height: r.height,
          bitrateBps: r.bitrateBps,
          codec: r.codec
        });
      }

      // manifestUrls -> streaming fileGroups. `id` is the fixed package type so
      // each format yields at most one stable group id ("hls"/"dash"). The
      // objectKeyPrefix is derived from the manifest's path and normalized to
      // EXCLUDE the packaged bucket (issue #342) so it follows the same
      // bucket-excluded convention as rendition objectKey and the proxy route —
      // callers construct segment keys without special-casing an embedded bucket.
      // Passing the effective packaged bucket also strips the bucket from prefixes
      // persisted before #342 (back-compat on read).
      const packagedBucketName = request.connections?.packagedBucket ?? packagedBucket();
      const fileGroups: z.infer<typeof assetFileGroupSchema>[] = [];
      const manifests = asset.manifestUrls;

      // Resolve each manifest to an absolute, fetchable URL the same way
      // /:id/delivery does (issue #341 fix, previously applied only there): on
      // the zero-config MinIO backend `manifestUrls.hls`/`.dash` is stored as a
      // bare bucket-relative object-key path (e.g.
      // `/openvideocore-packaged/<id>/<uuid>/index.m3u8`) with no scheme/host,
      // so the ops UI's "Open" link (public/app.js) was unclickable. Route
      // through the authorized stream proxy when the stored value doesn't
      // already resolve to something absolute.
      //
      // The origin resolved against is the SAME one /:id/delivery uses
      // (issue #859): PACKAGED_PUBLIC_BASE_URL when set, else a PROVISIONED
      // stack's own MinIO endpoint via `stackResolvedMinioEndpoint` (undefined on
      // the env-override / in-memory paths, which therefore keep proxying).
      // Keeping the two call sites on one origin — and on the same
      // stack-only restriction — is what makes `manifestUrl` here match the
      // `urls.hls`/`urls.dash` delivery advertises, as this endpoint's contract
      // documents above.
      const packagedPublicBase = packagedPublicOrigin(
        stackResolvedMinioEndpoint(request.connections)
      );
      const proxied = proxyManifestUrlsFor(asset.id, assetsBaseUrl(request.url));
      const toAbsoluteManifestUrl = (stored: string, proxyUrl: string | undefined): string => {
        const resolved = resolvePublicManifestUrl(stored, packagedPublicBase);
        return isAbsoluteUrl(resolved) ? resolved : proxyUrl ?? resolved;
      };

      try {
        if (manifests?.hls) {
          fileGroups.push({
            id: 'hls',
            type: 'hls-package',
            name: 'HLS',
            manifestUrl: toAbsoluteManifestUrl(manifests.hls, proxied.hls),
            objectKeyPrefix: objectKeyPrefixFromManifest(manifests.hls, packagedBucketName)
          });
        }
        if (manifests?.dash) {
          fileGroups.push({
            id: 'dash',
            type: 'dash-package',
            name: 'DASH',
            manifestUrl: toAbsoluteManifestUrl(manifests.dash, proxied.dash),
            objectKeyPrefix: objectKeyPrefixFromManifest(manifests.dash, packagedBucketName)
          });
        }
      } catch (err) {
        if (err instanceof PublicManifestBaseUrlError) {
          return reply.code(501).send({
            error: 'not_configured',
            message: err.message
          });
        }
        throw err;
      }

      return reply.code(200).send({ files, fileGroups });
    }
  );

  // Per-asset storage usage of the current output set (issue #1242).
  //
  // Answers "what does this asset's existing output set cost in storage" —
  // the transcoded renditions plus the packaged (HLS/DASH) object set — so an
  // operator can judge a re-encode before paying for it. The deployment-wide
  // counters (`GET /api/v1/usage`) report the same bytes in aggregate; this is
  // the per-asset attribution of them and adds no counter of its own: every
  // number is measured against the object store at request time.
  //
  // Measurement, per part:
  //   - renditions: `statObject().size` per `renditions[].objectKey`
  //     (src/data/storage.ts:146). An `s3://bucket/key` rendition key (Encore
  //     writes to its own output bucket) is resolved through `parseS3Uri` and
  //     measured in THAT bucket, exactly as /:id/files presigns it.
  //   - packaged output: a recursive prefix listing summed over the SAME prefix
  //     the stream proxy serves from (`resolveStreamPrefix`), so the measured
  //     object set is the one a player would actually fetch. Manifests and CMAF
  //     segments are many small objects, so they are summed by prefix rather
  //     than stat'ed one by one (src/data/storage.ts
  //     `sumObjectSizesUnderPrefix`).
  //
  // A rendition whose object sits inside the measured packaged prefix is listed
  // with its size but NOT counted again (`counted: false`) — the packaged sum
  // already includes those bytes. An unmeasurable object reports
  // `sizeBytes: null` and flips `complete` to false, so a partial read is never
  // mistaken for a cheap asset.
  //
  //   200 — the usage projection
  //   404 — unknown/foreign asset (existence not leaked; matches sibling routes)
  //   501 — there is an output set to measure but object storage is not
  //         configured here (same not_configured convention as /:id/files)
  app.get(
    '/:id/storage-usage',
    {
      schema: {
        params: z.object({ id: z.string() }),
        response: { 200: assetStorageUsageSchema, 404: errorSchema, 501: errorSchema }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }

      const renditions = asset.renditions ?? [];
      // Does this asset have packaged output at all? Either the durable
      // packaged-output block (#502) or the manifest URLs the packager callback
      // records. Both absent means it was never packaged, so there is no prefix
      // worth listing and `packagedOutput` is reported as null without touching
      // the store.
      const packaged = asset.packagedOutput;
      const hasPackagedOutput = Boolean(
        packaged?.prefix ||
          packaged?.masterHlsKey ||
          packaged?.masterDashKey ||
          asset.manifestUrls?.hls ||
          asset.manifestUrls?.dash
      );

      const storageClient = request.connections?.storageClient;
      const hasOutputs = renditions.length > 0 || hasPackagedOutput;
      // Mirror /:id/files: only 501 when there is something to measure and no
      // storage at all to measure it with. An asset with no outputs yet is a
      // legitimate 200 with zero bytes.
      if (hasOutputs && !storageFor && !storageClient) {
        return reply.code(501).send({
          error: 'not_configured',
          message: 'object storage is not configured'
        });
      }

      let complete = true;

      // --- Packaged output -----------------------------------------------
      // Listed first so a rendition object that lives under the packaged
      // prefix can be recognised and excluded from the total below.
      //
      // The bucket is the ambient packaged bucket (per-stack connection, else
      // the env default) — the same resolution `/:id/stream/*` and `/:id/files`
      // use, so this measures the bucket playback is actually served from, and
      // it is echoed in the response so an operator can see which one that was.
      let packagedUsage: z.infer<typeof assetStorageUsagePackagedSchema> | null = null;
      let packagedPrefix: string | undefined;
      let packagedBucketName: string | undefined;
      if (hasPackagedOutput) {
        if (storageClient) {
          packagedBucketName = request.connections?.packagedBucket ?? packagedBucket();
          // resolveStreamPrefix returns the prefix WITHOUT a trailing slash
          // (it composes as `<prefix>/<relative>`); the listing and the
          // double-count check below both want it slash-terminated.
          const resolved = await resolveStreamPrefix(asset, storageClient, packagedBucketName);
          packagedPrefix = `${resolved.replace(/\/+$/, '')}/`;
          try {
            const sum = await new WorkspaceStorage(
              storageClient,
              packagedBucketName
            ).sumObjectSizesUnderPrefix(packagedPrefix);
            packagedUsage = {
              bucket: packagedBucketName,
              prefix: packagedPrefix,
              objectCount: sum.objectCount,
              bytes: sum.totalBytes
            };
          } catch (err) {
            // A listing failure must not 500 a read-only usage projection: the
            // asset still has packaged output, we just cannot size it. Report
            // it as unmeasured (null + complete:false) and log the cause.
            request.log.warn(
              { err, assetId: asset.id, bucket: packagedBucketName, prefix: packagedPrefix },
              'storage-usage: failed to list packaged output prefix'
            );
            complete = false;
            packagedPrefix = undefined;
          }
        } else {
          // No object-store connection on this request: the prefix cannot be
          // listed (a presigning-only storage factory has no listing surface).
          complete = false;
        }
      }

      // --- Renditions ------------------------------------------------------
      const storage = storageFor ? storageFor() : undefined;
      const items: z.infer<typeof assetStorageUsageRenditionSchema>[] = [];
      // Two renditions can point at the same object (e.g. a re-transcode that
      // reused a key); each object's bytes are counted ONCE.
      const countedObjects = new Set<string>();
      let renditionBytes = 0;

      for (const r of renditions) {
        const s3Uri = parseS3Uri(r.objectKey);
        let bucket: string | undefined;
        let key: string;
        let objectStorage: WorkspaceStorage | undefined;
        if (s3Uri && storageClient) {
          bucket = s3Uri.bucket;
          key = s3Uri.key;
          objectStorage = new WorkspaceStorage(storageClient, bucket);
        } else {
          // A plain object key lives in the workspace source bucket, reached
          // through the same factory /:id/files presigns with. An s3:// key with
          // no client is NOT measurable: its bucket is not the factory's bucket,
          // so measuring it there would report another object's size.
          key = s3Uri ? s3Uri.key : r.objectKey;
          objectStorage = s3Uri ? undefined : storage;
        }

        let sizeBytes: number | null = null;
        if (objectStorage) {
          try {
            const stat = await objectStorage.statObject(key);
            // statObject resolves undefined for a missing key (storage.ts:151).
            sizeBytes = stat ? stat.size : null;
          } catch (err) {
            request.log.warn(
              { err, assetId: asset.id, bucket, objectKey: key },
              'storage-usage: failed to stat rendition object'
            );
            sizeBytes = null;
          }
        }

        // Already inside the packaged prefix we summed? Then its bytes are in
        // `packagedOutput.bytes` and must not be added again.
        const insidePackaged =
          packagedUsage !== null &&
          packagedPrefix !== undefined &&
          (bucket ?? packagedBucketName) === packagedUsage.bucket &&
          key.startsWith(packagedPrefix);

        const duplicate = countedObjects.has(`${bucket ?? ''}/${key}`);
        const counted = sizeBytes !== null && !insidePackaged && !duplicate;
        if (counted && sizeBytes !== null) {
          countedObjects.add(`${bucket ?? ''}/${key}`);
          renditionBytes += sizeBytes;
        }
        if (sizeBytes === null) {
          complete = false;
        }

        items.push({
          id: r.id,
          label: r.label,
          objectKey: key,
          bucket,
          sizeBytes,
          counted
        });
      }

      return reply.code(200).send({
        assetId: asset.id,
        totalBytes: renditionBytes + (packagedUsage?.bytes ?? 0),
        complete,
        renditions: {
          count: renditions.length,
          countedCount: items.filter((i) => i.counted).length,
          bytes: renditionBytes,
          items
        },
        packagedOutput: packagedUsage
      });
    }
  );

  // On-demand (re-)extraction of technical metadata (issues #6, #281).
  // Workspace-scoped and behind `authenticate`. Two modes:
  //
  //   RE-DRIVE (issue #281): when the asset is WEDGED — stuck in `processing`
  //   with a `technicalMetadataError` set (typically after a prior conflict or
  //   probe failure) — this runs the extraction SYNCHRONOUSLY and reports the
  //   settled outcome (200). On success the extractor clears
  //   `technicalMetadataError`, populates `technicalMetadata`, and advances the
  //   lifecycle `processing -> ready`. This gives an operator a reliable, single
  //   call to recover a wedged asset. Idempotent: re-driving an already-`ready`
  //   asset simply re-runs extraction and stays `ready` (safe no-op). The
  //   extractor never throws (it records failures on the asset); the resolved
  //   status is read back and returned so a persistent failure is observable.
  //
  //   FIRE-AND-FORGET (issue #6): for a non-wedged asset the extraction is kicked
  //   off detached and the route returns 202 immediately; the caller polls
  //   GET /:id to observe `technicalMetadata` / `technicalMetadataError`.
  //
  //   200 — re-drive completed synchronously; body reports the resolved status
  //   202 — extraction accepted (fire-and-forget)
  //   404 — unknown/foreign asset (existence not leaked)
  //   409 — the asset has no stored object yet (nothing to probe)
  //   501 — extraction is not configured on this deployment
  app.post(
    '/:id/extract-metadata',
    {

      schema: {
        params: z.object({ id: z.string() }),
        response: {
          200: z.object({ assetId: z.string(), status: z.string() }),
          202: z.object({ assetId: z.string(), status: z.string() }),
          404: errorSchema,
          409: errorSchema,
          501: errorSchema
        }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // Unified source-object resolution (issue #612): every source-consuming
      // operation resolves the source through this ONE code path so a missing
      // source fails identically (409 no_object) everywhere.
      const source = requireSourceObject(asset, reply);
      if (!source) return reply;
      if (!opts.probe || !storageFor) {
        return reply.code(501).send({
          error: 'not_configured',
          message: 'technical metadata extraction is not configured'
        });
      }
      // A wedged asset (issue #281): stuck in `processing` with a recorded
      // extraction error. Re-drive synchronously so the caller learns whether
      // the asset recovered to `ready`.
      const wedged = asset.status === 'processing' && asset.technicalMetadataError !== undefined;
      if (wedged) {
        await runExtractionSync(asset.id, source.objectKey, asset.stackName, request);
        const settled = await repo.get(asset.id);
        return reply.code(200).send({
          assetId: asset.id,
          status: settled?.status ?? asset.status
        });
      }
      triggerExtraction(asset.id, source.objectKey, undefined, undefined, asset.stackName, request);
      return reply.code(202).send({ assetId: asset.id, status: 'extracting' });
    }
  );

  // Submit an ABR transcoding job to Encore (issue #8). Workspace-scoped and
  // behind `authenticate`. Resolves the named profile (default
  // DEFAULT_PROFILE_NAME), creates a TranscodeJob, advances the source asset to
  // `processing`, and submits to Encore. Returns the job id + Encore job id
  // immediately; the caller polls GET /api/v1/jobs/:id and the Encore callback
  // finishes the work. The recorded `Job.profile` is the profile actually
  // submitted (issue #1022).
  //   202 — accepted, transcode submitted
  //   400 — `unknown_profile` — the named profile is not registered on this
  //         deployment, so it could never resolve on the transcoding side
  //         (issue #1022); `unknown_profile_params` — a profileParams key the
  //         profile does not declare; a body carrying the REMOVED
  //         `customProfile` field (issue #1022 — an encoding ladder cannot be
  //         supplied inline; register a profile and name it)
  //   404 — unknown/foreign source asset (existence not leaked)
  //   409 — `no_object` — the source asset has no stored object to transcode
  //         (pipeline/source-object.ts NO_SOURCE_OBJECT_ERROR);
  //         `burn_in_source_not_ready` / `burn_in_source_not_available` — a
  //         burn-in was asked for but its caption source has no key yet, or the
  //         key's bytes have not landed (issues #388 / #389);
  //         `stack_routing_mismatch` — the source bytes and the transcoder would
  //         resolve DIFFERENT stacks, so the transcode would fail with an
  //         indistinguishable 404 (issue #1058), or the object-store credential
  //         the transcoder would be spawned with belongs to another stack than
  //         this request routes to (issue #1093). Refused rather than
  //         submitted; retry naming one stack consistently via `X-Stack-Name`.
  //   501 — transcoding is not configured on this deployment
  //   502 — Encore rejected the submission
  app.post(
    '/:id/transcode',
    {
      
      schema: {
        params: z.object({ id: z.string() }),
        body: transcodeBodySchema,
        response: {
          202: transcodeAcceptedSchema,
          400: errorSchema,
          404: errorSchema,
          409: errorSchema,
          422: errorSchema,
          429: jobThroughputCapSchema,
          501: errorSchema,
          502: errorSchema,
          504: dependencyUnreachableSchema
        }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // Unified source-object resolution (issue #612).
      const source = requireSourceObject(asset, reply);
      if (!source) return reply;
      if (!opts.encore || !opts.sourceBucket || !opts.outputBucket) {
        return reply.code(501).send({
          error: 'not_configured',
          message: 'transcoding is not configured'
        });
      }
      // Non-fatal warning surfaced in the 202 response when profileParams
      // validation was SKIPPED (profile YAML unresolvable) — issue #394. Set
      // inside the skipped branch below; spread into the accepted response only
      // when present. Undefined when validation ran (passed) or there were no
      // profileParams.
      let profileParamsWarning:
        | { code: 'profile_params_unvalidated'; message: string; profile: string; unvalidatedKeys: string[] }
        | undefined;
      // Reject a caller-supplied profile name this deployment does not hold
      // (issue #1022) BEFORE any other profile check: an unknown name can only
      // fail on the transcoding side ("Could not find location for profile …"),
      // and that failure arrives after dispatch, long after the 202.
      const unknownProfile = await unknownProfileReason(request.body.profile, request.log);
      if (unknownProfile) {
        return reply.code(400).send({ error: 'unknown_profile', message: unknownProfile });
      }
      // Reject a named GPU-only (NVENC/CUDA) profile that cannot execute on this
      // platform tier (issue #286) before submitting to Encore.
      const unrunnable = await unrunnableProfileReason(request.body.profile);
      if (unrunnable) {
        return reply.code(422).send({ error: 'profile_unrunnable', message: unrunnable });
      }
      // Reject a profile whose colour signalling is not carriable at its pixel
      // format (issue #377) before submitting to Encore, so a mistagged output
      // (e.g. an 8-bit stream tagged PQ) is never encoded and paid for.
      const uncarriable = await uncarriableColourReason(request.body.profile);
      if (uncarriable) {
        return reply.code(422).send({ error: 'profile_colour_uncarriable', message: uncarriable });
      }
      // Validate profileParams keys against the SpEL params the chosen profile
      // actually declares (issue #290). We resolve the profile YAML from the
      // operator-managed profile store — the same profiles GET /api/v1/profiles
      // serves and Encore loads — and reject keys that profile does not declare
      // with a descriptive 400, so a mistyped SpEL param name is an actionable
      // error rather than a silently-ignored value. Degrades gracefully: an
      // unresolvable profile YAML is treated permissively (validateProfileParams
      // passes an undefined YAML through), so a store outage — or an unseeded
      // store on the default-profile path — never falsely rejects. An
      // empty/absent map always passes. Since issue #1022 a CALLER-NAMED profile
      // missing from a reachable store is already a 400 above, so the
      // unresolvable case reaching here is the store outage or the unnamed
      // default.
      if (request.body.profileParams) {
        const profileName = request.body.profile ?? DEFAULT_PROFILE_NAME;
        // Resolve the profile YAML while distinguishing a genuine not-found from
        // an unreachable profile store (issue #392). A store outage makes
        // ProfileRepository.get() THROW (couch-profile-repo does not catch); the
        // resolver captures that so a store outage no longer turns a transcode
        // submit into an uncaught 500. Behaviour stays PERMISSIVE: in BOTH the
        // not-found and store-unreachable cases we pass an undefined YAML into
        // validateProfileParams exactly as before, so the request still submits.
        const resolution = await resolveProfileYaml(opts.profileRepository, profileName);
        // The resolved status is kept as a local so the sibling issues can
        // consume the distinction: #393 (logging the store-unreachable case) and
        // #394 (a response warning field). Neither is implemented here.
        const check = validateProfileParams({
          profileName,
          profileYaml: resolution.status === 'found' ? resolution.yaml : undefined,
          profileParams: request.body.profileParams
        });
        // When validation was SKIPPED (the profile YAML could not be resolved),
        // the request still succeeds permissively — but a mistyped profile name
        // plus a mistyped param name would otherwise pass silently, and a store
        // outage would silently skip validation for its whole duration. Emit ONE
        // log line so an operator gets feedback (issue #393). No behavioural
        // change: the request is still accepted regardless. The same skipped
        // signal will be surfaced in the response by #394. We distinguish a
        // store outage (warn — an operator should notice; carry the captured
        // error) from an ordinary profile-not-found / custom-profile use (info)
        // via a machine-readable `reason` field.
        if (check.ok && !check.validated) {
          const skipped = {
            profileName: check.profileName,
            unvalidatedKeys: check.unvalidatedKeys
          };
          // Surface the skipped validation as a non-fatal warning in the 202
          // response (issue #394). The request is still accepted; these keys
          // were forwarded to Encore unchecked.
          profileParamsWarning = {
            code: 'profile_params_unvalidated',
            message:
              `profileParams validation was skipped: profile '${check.profileName}' could not be ` +
              `resolved, so the following keys were forwarded to Encore unchecked: ` +
              `${check.unvalidatedKeys.join(', ')}.`,
            profile: check.profileName,
            unvalidatedKeys: check.unvalidatedKeys
          };
          if (resolution.status === 'store-unreachable') {
            request.log.warn(
              { ...skipped, reason: 'store-unreachable' as const, err: resolution.error },
              'profileParams validation skipped: profile store unreachable'
            );
          } else {
            request.log.info(
              { ...skipped, reason: 'profile-not-found' as const },
              'profileParams validation skipped: profile not found'
            );
          }
        }
        // Only a hard reject (`ok: false`) turns into a 400. Both a genuine
        // pass and the explicit skipped/permissive result (`validated: false`,
        // profile YAML unresolvable) keep `ok: true` and are request-accepted;
        // richer handling of the skipped result (logging, response warning) is
        // deferred to sibling issues #392/#393/#394. (issue #391)
        if (!check.ok) {
          return reply.code(400).send({
            error: 'unknown_profile_params',
            message: check.message
          });
        }
      }
      // Burn-in caption source (issue #388, ADR-014). Optional + additive:
      // resolve the requested source to ONE concrete workspace-local S3 object
      // key and build the FFmpeg `subtitles=` filter that gets threaded into the
      // selected profile's VideoEncode filters via profileParams (D3). Format
      // gating (srt/vtt only) rejects ttml at request time (D4); a referenced
      // track with no stored file yet is a distinct "not ready" outcome whose
      // wait/queue policy #389 owns — here we surface it as a 409 so the caller
      // learns the source is not yet burnable (this issue does not implement the
      // wait). Absent `burnIn` => no filter, clean rendition (unchanged).
      let burnInSubtitlesFilter: string | undefined;
      if (request.body.burnIn) {
        // Styling override (issue #390): validate the caller's `forceStyle` against
        // the allowlist + safe charset BEFORE resolving/dispatching. This CLOSES
        // the filter-injection hole #388 left (raw forwarding into
        // force_style='...'): a quote/comma/colon/backslash/newline — anything that
        // could escape the quoting and inject filtergraph content — is rejected
        // here with a 422 and never reaches buildSubtitlesFilter. Only the
        // canonical, allowlisted string is composed into the filter.
        let canonicalForceStyle: string | undefined;
        if (request.body.burnIn.forceStyle !== undefined && request.body.burnIn.forceStyle.trim() !== '') {
          const styleCheck = validateForceStyle(request.body.burnIn.forceStyle);
          if (!styleCheck.ok) {
            return reply.code(422).send({ error: 'burn_in_invalid_force_style', message: styleCheck.message });
          }
          canonicalForceStyle = styleCheck.canonical;
        }
        const resolved = resolveBurnInSource(
          request.body.burnIn.source,
          asset.subtitleTracks
        );
        if (!resolved.ok) {
          if (resolved.reason === 'track_not_found') {
            return reply.code(404).send({ error: 'subtitle_track_not_found', message: resolved.message });
          }
          if (resolved.reason === 'unsupported_format') {
            return reply.code(422).send({ error: 'burn_in_unsupported_format', message: resolved.message });
          }
          // not_ready: the referenced track exists but its objectKey is still
          // undefined (asset-repo says the file has not landed). Distinct from
          // the object-existence race below (#389) — here we have no key at all.
          return reply.code(409).send({ error: 'burn_in_source_not_ready', message: resolved.message });
        }
        // #389: CLOSE the generation race. `resolveBurnInSource` proved the
        // request NAMES a concrete key; now verify the key's BYTES have actually
        // landed in the workspace object store BEFORE dispatch. Subtitle
        // generation is fire-and-forget (subtitle-generator.ts), so a resolved
        // key — a caller-supplied `sidecarKey`, or a `subtitleTrack.objectKey`
        // set before the generation callback landed — can point at an object that
        // does not yet exist or is still zero-length. Either would silently burn
        // NO captions, so we FAIL the submission with a specific 409
        // (`burn_in_source_not_available`, distinct from #388's
        // `burn_in_source_not_ready` no-objectKey case) and never dispatch. The
        // check reuses WorkspaceStorage.statObject (src/data/storage.ts:92-102),
        // the same presence plumbing the rest of the routes use, against the
        // workspace/source bucket where generated sidecars land
        // (subtitle-generator.ts:101-103 destinationKey). ADR-014 D1/D2 chose the
        // explicit-source model, so a clear error at submit time is the natural
        // guarantee (no open-ended wait).
        if (!storageFor) {
          // No object store wired on this deployment — we cannot verify the
          // sidecar exists, so we MUST NOT dispatch a possibly-captionless burn.
          return reply.code(501).send({
            error: 'burn_in_storage_unavailable',
            message: 'burn-in requires object storage to verify the caption source exists, but object storage is not configured on this deployment'
          });
        }
        const availability = await checkBurnInObjectAvailable(resolved.objectKey, storageFor());
        if (!availability.available) {
          return reply.code(409).send({
            error: 'burn_in_source_not_available',
            message: availability.message
          });
        }
        burnInSubtitlesFilter = buildSubtitlesFilter(resolved.objectKey, canonicalForceStyle);
      }
      // Resolve the transcode output bucket from the caller's per-stack packaged
      // bucket (issue #638). request.connections.packagedBucket is the stack's
      // persisted `packagedStorage.bucket` (workspace-stack.ts config.packagedBucket,
      // from the parameter store at provision time per ADR-002); fall back to the
      // deployment-wide opts.outputBucket (MINIO_PACKAGED_BUCKET) only when no
      // per-stack value exists. Output PATH template is unchanged.
      const resolvedOutputBucket =
        request.connections?.packagedBucket ?? opts.outputBucket;

      // Data-plane / control-plane stack agreement (issue #1058). Resolved once
      // here and reused as the scaler context below, so the identity we verified
      // is the identity we submit with.
      const controlPlane = await transcodeStackIdentity(request);
      // Both routing splits: documents (#1058) and the object-store credential
      // the source read would actually use (#1093). Asserted BEFORE the
      // reachability preflight below, so a mis-routed credential is named as
      // such rather than probing the wrong instance first.
      const refusal = transcodeRoutingRefusal(request, controlPlane.resolved);
      if (refusal) {
        request.log.error(
          { assetId: asset.id, objectKey: source.objectKey, ...refusal.logFields },
          refusal.logMessage
        );
        return reply.code(409).send({
          error: 'stack_routing_mismatch',
          message: refusal.message
        });
      }
      try {
        // FAST reachability preflight (issue #617): before enqueuing work, probe
        // the stack's dependencies (queue/Valkey via the shared IORedis ping,
        // storage via the per-stack MinioClient bucketExists) under the SAME
        // bounded deadline the submit writes use (#616). An unhealthy stack is
        // rejected promptly with the SAME named-dependency 504 the submit-path
        // catch below already maps — turning a silent ~50s socket-drop into an
        // up-front, actionable signal. Coordinates are per-stack (redis client
        // options + request.connections), never process-global. The guard is
        // opt-in: a dependency with no wired probe client is reported
        // not_configured and does NOT trip the guard, so deployments/tests
        // without a live queue/storage submit exactly as before.
        const packagingRedis = await packagingRedisForStack(opts);
        const queueEndpoint = packagingRedis
          ? `redis://${packagingRedis.options.host ?? 'localhost'}:${
              packagingRedis.options.port ?? 6379
            }`
          : undefined;
        const preflight = await checkStackReachability(
          {
            stackName: DEPLOYMENT_CONTEXT,
            ...(queueEndpoint ? { redisUrl: queueEndpoint } : {}),
            ...(request.connections?.s3Config
              ? { minioEndpoint: request.connections.s3Config.endpoint }
              : {}),
            // Probe the bucket the transcode will actually read — the resolved
            // stack's source bucket (issue #639/#1058) — not the deployment-wide
            // boot default.
            bucket: request.connections?.sourceBucket ?? opts.sourceBucket
          },
          {
            ...(packagingRedis ? { queueClient: packagingRedis } : {}),
            ...(request.connections?.storageClient
              ? { storageClient: request.connections.storageClient }
              : {})
          }
        );
        const unreachable = firstUnreachable(preflight);
        if (unreachable) throw unreachable;

        const result = await submitTranscode(
          {
            // Key the scaler pool/queue/S3 endpoint by the EFFECTIVE stack this
            // request routes to (issue #615), resolved from X-Stack-Name, not
            // the fixed deployment context — so a transcode against a healthy
            // named stack reaches that stack regardless of provisioning order.
            workspaceId: controlPlane.contextId,
            sourceAssetId: asset.id,
            sourceObjectKey: source.objectKey,
            preset: request.body.profile,
            profileParams: request.body.profileParams,
            burnInSubtitlesFilter,
            // Read the transcode INPUT from the resolved stack's per-stack
            // source bucket (StackConfig.sourceBucket, param-store key
            // `sourceBucket` per ADR-002; carried on WorkspaceConnections.
            // sourceBucket) rather than the deployment-wide boot default
            // (opts.sourceBucket from MINIO_SOURCE_BUCKET) — issue #639. The
            // fallback preserves the env-override / single-stack deployments
            // where request.connections is absent. Output/packaged resolution
            // (resolvedOutputBucket) is issue #638.
            sourceBucket: request.connections?.sourceBucket ?? opts.sourceBucket,
            outputBucket: resolvedOutputBucket
          },
          { jobs, assets: repo, encore: opts.encore, audit, auditLog: request.log, pipelineLog }
        );
        return reply
          .code(202)
          .send({ ...result, ...(profileParamsWarning ? { warning: profileParamsWarning } : {}) });
      } catch (err) {
        // A stack dependency (queue/Valkey, Encore, storage) was unreachable or
        // did not respond within the bounded deadline (#616). Fail fast with a
        // 504 that NAMES the dependency + endpoint, and log server-side with
        // enough detail (stack, dependency, endpoint, cause) to diagnose without
        // a live repro — never let the connection drop silently.
        if (isDependencyUnreachableError(err)) {
          request.log.error(
            {
              err,
              dependency: err.dependency,
              endpoint: err.endpoint,
              stackName: err.stackName,
              operation: err.operation,
              reason: err.reason,
              timeoutMs: err.timeoutMs
            },
            'transcode submit failed: stack dependency unreachable'
          );
          return reply.code(504).send(err.toResponseBody());
        }
        // Optional operator-configured job-throughput cap exceeded (issue #580):
        // accepting this job would push the deployment past its outstanding-job
        // ceiling. Return the documented machine-readable 429 + reason code so a
        // client can back off, rather than silently queueing unboundedly.
        if (isJobThroughputCapExceededError(err)) {
          return reply.code(err.statusCode).send(err.toResponseBody());
        }
        // The credential the TRANSCODER would be spawned with belongs to a
        // different stack than this request routes to (issue #1093). Resolved
        // deep in the scaler's `resolveS3Config` callback
        // (services/encore-s3-config.ts), which refuses rather than silently
        // substituting the first-provisioned stack's object store. Answer the
        // SAME 409 `stack_routing_mismatch` the edge checks above answer — it
        // is the same class of fault, and a client must not have to distinguish
        // "mis-routed, retry naming one stack" from a 502 transcoder failure.
        // The error carries two stack ids and an endpoint host; it has no
        // credential field, so nothing secret can reach the body or the log.
        if (isObjectStoreStackMismatchError(err)) {
          request.log.error(
            {
              assetId: asset.id,
              objectKey: source.objectKey,
              reason: 'transcoder-object-store-credential',
              expectedStack: err.expectedStack,
              actualStack: err.actualStack,
              actualEndpointHost: err.actualEndpointHost
            },
            'refusing to dispatch a transcode: the object-store credential the transcoder would be spawned with belongs to a different stack than the request routes to (issue #1093)'
          );
          return reply.code(409).send({
            error: 'stack_routing_mismatch',
            message: err.message
          });
        }
        const message = err instanceof Error ? err.message : String(err);
        return reply.code(502).send({ error: 'encore_submit_failed', message });
      }
    }
  );

  // HLS/DASH packaging (issue #9). Workspace-scoped and behind `authenticate`.
  // `encoreJobId` is optional:
  //   - Provided: enqueues that specific Encore job for CMAF packaging directly.
  //   - Omitted: "pipeline mode" — starts an abr-vod PipelineExecution
  //     (transcode then package) and tracks progress there. Equivalent to
  //     POST /:id/execute { pipeline: 'abr-vod' }.
  //
  //   202 — packaging enqueued (or pipeline started)
  //   404 — unknown/foreign asset (existence not leaked)
  //   409 — pipeline already running / job not found / instance unavailable /
  //         `stack_routing_mismatch` (issue #1058, pipeline mode only — it shares
  //         `startPipelineExecution` with POST /:id/execute, whose abr-vod
  //         pipeline contains a transcode step),
  //         (pipeline mode, issue #1059) `source_unreadable` — the source object
  //         is missing from the bucket the transcode step would read. The #1058
  //         stack-routing gate runs FIRST (is this the right stack at all?), then
  //         the #1059 readiness gate (are the bytes actually there?),
  //         (issue #1266) `drm_unsupported` — the deployment's packaging runner
  //         cannot satisfy the `drm` request, OR `drm` was combined with
  //         `encoreJobId`, whose direct enqueue cannot carry encryption
  //         parameters and would otherwise produce CLEAR output
  //   422 — (pipeline mode, issue #1280) `destination_unreachable` — the named
  //         `destination` is registered at an object-storage endpoint this stack
  //         cannot write job output to, so the job is refused rather than
  //         relocated to a same-named bucket on this stack's own store
  //   501 — required service not configured on this deployment
  //   502 — Encore submission failed, or (pipeline mode, issue #1059)
  //         `source_verification_failed` — the object store could not be asked
  app.post(
    '/:id/package',
    {
      schema: {
        params: z.object({ id: z.string() }),
        body: z.object({
          encoreJobId: z.string().min(1).optional(),
          // Per-execution destination override (issue #207/#208), pipeline-mode
          // only (ignored when an explicit encoreJobId is enqueued directly).
          // Validated + trailing-slash-normalized at the edge.
          destinationBucket: destinationBucketSchema.optional(),
          // Named export-destination reference (issue #573): the stable id OR
          // name of a registered output-role destination. Resolved server-side
          // to the SAME `destinationBucket` the relocation consumes. Mutually
          // exclusive with the inline `destinationBucket` override.
          destination: z.string().min(1).max(256).optional(),
          // Optional DRM request (ADR-008 §9, issue #1266). Refused with
          // `409 drm_unsupported` when the packaging runner cannot encrypt, and
          // with `501 not_configured` while `DRM_ENABLED` is off — see
          // `drmRequestRefused`. Also refused `409 drm_unsupported` when
          // combined with `encoreJobId`: that enqueue path cannot carry
          // encryption parameters (`DRM_DIRECT_ENQUEUE_UNSUPPORTED_REFUSAL`).
          // Omitted => the clear path, unchanged.
          drm: drmRequestSchema.optional()
        }),
        response: {
          202: z.object({ ok: z.literal(true), jobId: z.string().optional(), pipelineMode: z.boolean().optional() }),
          400: z.object({ error: z.string(), message: z.string() }),
          404: z.object({ error: z.string() }),
          409: z.object({ error: z.string(), message: z.string() }),
          // Issue #1280: the named destination is registered at an endpoint this
          // stack cannot write job output to. Same envelope every other 422 on
          // this router uses.
          422: z.object({ error: z.string(), message: z.string() }),
          501: z.object({ error: z.string(), message: z.string() }),
          502: z.object({ error: z.string(), message: z.string() })
        }
      }
    },
    async (request, reply) => {
      if (!opts.packaging) {
        return reply.code(501).send({ error: 'not_configured', message: 'packaging is not configured' });
      }
      const asset = await repo.get((request.params as { id: string }).id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }

      // Optional DRM request (issue #1266). Gated here — after the 404, so
      // existence is still not leaked, and before either packaging mode below,
      // so a request that cannot be honoured never enqueues a job or creates an
      // execution that would quietly produce CLEAR output under a protected
      // request. Applies to BOTH modes: the capability answer and the
      // `DRM_ENABLED` flag are properties of the deployment, not of the mode.
      if (await drmRequestRefused(request.body.drm, reply)) return reply;

      const { encoreJobId } = request.body;

      // ...but passing that gate is NOT sufficient on the direct `encoreJobId`
      // path, which is refused outright for a `drm` request. The gate above only
      // establishes that the RUNNER could encrypt; this path cannot hand it the
      // parameters to do so. `PackagingTrigger.triggerPackaging(assetId,
      // encoreJobUrl)` (src/pipeline/packaging.ts) enqueues the fixed
      // `PackagingJob = { jobId, url }` envelope with no `encryption` member,
      // and unlike pipeline mode there is no execution record to persist
      // `request.body.drm` on and no `asset.drm` written — so an accepted
      // request would return `202 { ok: true }` for protection that is never
      // applied and nowhere recorded (`GET /:id/drm` would still 404). That is
      // the false protection claim `correlatesWithRun` already guards the
      // callbacks against, precisely because `triggerPackaging` is CLEAR.
      // Refused the same way `clearPackagingRunner.enqueue` refuses to run an
      // encrypted job clear (src/pipeline/packaging.ts), with the same
      // `409 drm_unsupported` class the capability refusals use. Runs BEFORE the
      // job lookup / instance resolution, so a refused request does no I/O.
      if (request.body.drm && encoreJobId !== undefined) {
        request.log.warn(
          { assetId: asset.id, reason: 'drm-on-direct-enqueue' },
          'refusing a DRM-requesting package: the direct encoreJobId enqueue cannot carry encryption parameters, so accepting it would publish clear output under a protected request (issue #1266)'
        );
        return reply.code(DRM_DIRECT_ENQUEUE_UNSUPPORTED_REFUSAL.status).send({
          error: DRM_DIRECT_ENQUEUE_UNSUPPORTED_REFUSAL.error,
          message: DRM_DIRECT_ENQUEUE_UNSUPPORTED_REFUSAL.message
        });
      }

      // Pipeline mode: auto-transcode then package. Tracked as a first-class
      // PipelineExecution (abr-vod = [transcode, package]) rather than ad-hoc
      // fields on the asset.
      if (!encoreJobId) {
        if (!opts.encore) {
          return reply.code(501).send({ error: 'not_configured', message: 'transcode not configured — cannot start pipeline' });
        }
        if (!opts.pipelineRepository) {
          return reply.code(501).send({ error: 'not_configured', message: 'pipeline execution not configured' });
        }
        // Resolve a named export-destination reference OR the inline override
        // into the single `destinationBucket` string the relocation consumes
        // (issue #573). Rejects an ambiguous both-supplied request with 400.
        const resolvedDestination = await resolveJobDestination(
          {
            destination: request.body.destination,
            destinationBucket: request.body.destinationBucket,
            assetId: asset.id,
            // Issue #1280: refuse a destination registered at an endpoint this
            // stack cannot write job output to, before the pipeline starts.
            stackStorageEndpoint: stackStorageEndpointFor(request)
          },
          reply
        );
        if (!resolvedDestination.ok) return reply; // error already sent
        const started = await startPipelineExecution(
          asset,
          'abr-vod',
          request,
          reply,
          undefined,
          resolvedDestination.destinationBucket,
          request.body.drm
        );
        if (!started) return reply; // startPipelineExecution already sent the error
        return reply.code(202).send({ ok: true, jobId: started.steps.find((s) => s.name === 'transcode')?.jobId, pipelineMode: true });
      }

      // Explicit encoreJobId: enqueue for packaging immediately.
      const found = await jobs.findByEncoreJobId(encoreJobId);
      if (!found || found.job.assetId !== asset.id) {
        return reply.code(409).send({ error: 'job_not_found', message: 'encoreJobId not found for this asset' });
      }
      // Resolve the Encore instance URL + UUID from Redis. Both must be present
      // (stored at dispatch time). If the instance has been scaled down, packaging
      // cannot proceed — the Encore job data is only accessible while the instance runs.
      const resolvedPackagingTarget = await resolveEncoreJobUrlForPackaging(
        encoreJobId,
        await packagingRedisForJob(opts, encoreJobId)
      );
      if (!resolvedPackagingTarget) {
        return reply.code(409).send({ error: 'instance_not_found', message: 'Encore instance no longer in pool — cannot resolve job URL for packaging' });
      }
      const encoreJobUrl = resolvedPackagingTarget.url;
      // On-demand packager provisioning (epic #226, issue #244): the direct
      // package path also ensures the packager is live before enqueueing, so a
      // job is never dropped onto an unconsumed queue. Idempotent/concurrency-
      // safe (#245). A provisioning failure surfaces as 502.
      if (opts.ensurePackaging) {
        try {
          await opts.ensurePackaging();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return reply.code(502).send({ error: 'packager_provisioning_failed', message });
        }
      }
      void opts.packaging.triggerPackaging(asset.id, encoreJobUrl);
      return reply.code(202).send({ ok: true });
    }
  );

  // Execute a named built-in pipeline against an asset (PipelineExecution).
  // The primary way to process an asset: runs the pipeline's steps, tracking
  // progress as a first-class PipelineExecution. The first step runs immediately;
  // asynchronous steps (transcode/package) advance via OSC callbacks.
  //   202 — pipeline execution created
  //   400 — `unknown_profile` (issue #1022) — for a pipeline containing a
  //         transcode step, the named profile is not registered on this
  //         deployment; or the body carries the REMOVED `customProfile` field
  //   404 — unknown asset
  //   409 — a pipeline is already running / asset has no stored object /
  //         (package-only, issue #739) `no_renditions` — nothing to package,
  //         `no_transcode_job` — no recorded completed transcode to package from,
  //         `instance_not_found` — the transcode's Encore instance is no longer
  //         pooled, so the job URL the packager needs cannot be resolved /
  //         `stack_routing_mismatch` (issue #1058) — for any pipeline CONTAINING
  //         a transcode step, the source bytes and the transcoder would resolve
  //         different stacks; refused before the execution record is created /
  //         `source_unreadable` (issue #1059) — the asset records a source key but
  //         the object is missing / empty / the wrong size in the bucket the
  //         transcode step would read. The two gates run in that order: #1058
  //         settles WHICH stack, then #1059 checks the bytes are there on it
  //   501 — pipeline execution or the required OSC service is not configured
  //   502 — the first step's submission failed, or (issue #1059)
  //         `source_verification_failed` — the object store could not be asked
  //         whether the transcode source exists
  app.post(
    '/:id/execute',
    {
      schema: {
        params: z.object({ id: z.string() }),
        body: z.object({
          pipeline: z.enum(PIPELINE_NAMES as [string, ...string[]]),
          profile: z.string().min(1).optional(),
          customProfile: removedCustomProfileSchema,
          // profileParams (issue #288): reuses the same flat string map validated
          // on POST /:id/transcode (profileParamsSchema, issue #287) and forwards
          // it into the shared transcode submission path so SpEL-parametrised
          // profiles (x264-crf-parametrized, program-kf) work from execute too.
          // Omitted -> execute behaviour unchanged.
          profileParams: profileParamsSchema.optional(),
          // Optional per-execution destination override (issue #207). Validated
          // and trailing-slash-normalized at the edge; persisted on the
          // execution record for #208 (packager relocation) / #210 (delivery).
          destinationBucket: destinationBucketSchema.optional(),
          // Optional named export-destination reference (issue #573): the stable
          // id OR name of a registered output-role destination
          // (/api/v1/export-destinations). Resolved server-side to the SAME
          // `destinationBucket` the relocation consumes. Mutually exclusive with
          // both `externalBackend` and the inline `destinationBucket` override
          // (more than one output destination -> 400).
          destination: z.string().min(1).max(256).optional(),
          // Optional reference (id OR name) to a registered external storage
          // backend (issue #549, ADR-017 D4). When set, this execution's
          // transcode/package OUTPUT is written to that backend's bucket instead
          // of OSC-managed default storage, resolved to the backend's NON-SECRET
          // coordinates at job time (credentials stay in OSC secrets). Mutually
          // exclusive with `destination` and the inline `destinationBucket`
          // override (all name an output destination).
          externalBackend: z.string().trim().min(1).max(256).optional(),
          // Optional per-execution DRM request (ADR-008 §9, issue #1266),
          // persisted on the execution record exactly like `destinationBucket`.
          // Refused with `409 drm_unsupported` when the packaging runner cannot
          // encrypt and with `501 not_configured` while `DRM_ENABLED` is off
          // (`drmRequestRefused`). Omitted => the clear path, unchanged.
          drm: drmRequestSchema.optional()
        }),
        response: {
          202: pipelineExecutionSchema,
          400: errorSchema,
          404: z.object({ error: z.string() }),
          409: errorSchema,
          422: errorSchema,
          501: errorSchema,
          502: errorSchema
        }
      }
    },
    async (request, reply) => {
      if (!opts.pipelineRepository) {
        return reply.code(501).send({ error: 'not_configured', message: 'pipeline execution is not configured' });
      }
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // Optional per-execution DRM request (issue #1266). Gated before the
      // destination resolution and before the execution record is created, so a
      // request the runner cannot satisfy never leaves a running execution
      // behind — the same placement the #1058/#1059 pre-flight gates use.
      if (await drmRequestRefused(request.body.drm, reply)) return reply;
      // Resolve the requested output destination (at most one of the named
      // export-destination reference #573, the external-backend reference #549,
      // or the inline override) into the single `destinationBucket` string the
      // relocation consumes. Done here (before startPipelineExecution) so a
      // dangling/unconfigured/ambiguous reference is a clean synchronous error and
      // the downstream path stays destination-only. Each path keeps its own error
      // semantics (#573: 400/501; #549: 400/501/422).
      const resolvedDestination = await resolveJobDestination(
        {
          destination: request.body.destination,
          externalBackend: request.body.externalBackend,
          destinationBucket: request.body.destinationBucket,
          assetId: asset.id,
          // Issue #1280: refuse a destination/backend registered at an endpoint
          // this stack cannot write job output to, before the execution starts.
          stackStorageEndpoint: stackStorageEndpointFor(request)
        },
        reply
      );
      if (!resolvedDestination.ok) return reply; // error already sent
      const started = await startPipelineExecution(
        asset,
        request.body.pipeline as keyof typeof BUILT_IN_PIPELINES,
        request,
        reply,
        {
          profile: request.body.profile,
          profileParams: request.body.profileParams
        },
        resolvedDestination.destinationBucket,
        request.body.drm
      );
      if (!started) return reply; // error already sent
      return reply.code(202).send(started);
    }
  );

  // List all pipeline executions for an asset.
  //   200 — array of executions (possibly empty); 404 — unknown asset
  app.get(
    '/:id/executions',
    {
      schema: {
        params: z.object({ id: z.string() }),
        response: { 200: z.array(pipelineExecutionSchema), 404: z.object({ error: z.string() }) }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const executions = opts.pipelineRepository ? await opts.pipelineRepository.listByAsset(asset.id) : [];
      return reply.code(200).send(executions);
    }
  );

  // Get a single pipeline execution.
  //   200 — the execution; 404 — unknown asset or execution
  app.get(
    '/:id/executions/:execId',
    {
      schema: {
        params: z.object({ id: z.string(), execId: z.string() }),
        response: { 200: pipelineExecutionSchema, 404: z.object({ error: z.string() }) }
      }
    },
    async (request, reply) => {
      if (!opts.pipelineRepository) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const execution = await opts.pipelineRepository.get(request.params.execId);
      if (!execution || execution.assetId !== request.params.id) {
        return reply.code(404).send({ error: 'not_found' });
      }
      return reply.code(200).send(execution);
    }
  );

  // GET /:id/pipelines — alias for /:id/executions (issue #161).
  app.get(
    '/:id/pipelines',
    {
      schema: {
        params: z.object({ id: z.string() }),
        response: { 200: z.array(pipelineExecutionSchema), 404: z.object({ error: z.string() }) }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const executions = opts.pipelineRepository ? await opts.pipelineRepository.listByAsset(asset.id) : [];
      return reply.code(200).send(executions);
    }
  );

  // Asset comments (issue #135). Workspace-scoped and behind `authenticate`.
  // Free-text notes attached to an asset; frame-accurate / time-based comments
  // are a later iteration. Matches sibling sub-resources: the parent asset is
  // resolved first and an unknown/foreign asset returns 404 (existence not
  // leaked).
  //
  // POST /:id/comments — create a comment.
  //   201 — the created comment
  //   400 — empty / invalid body (rejected by commentBodySchema)
  //   404 — unknown/foreign asset
  app.post(
    '/:id/comments',
    {
      schema: {
        params: z.object({ id: z.string() }),
        body: commentBodySchema,
        response: { 201: commentSchema, 404: errorSchema }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const comment = await comments.create({ assetId: asset.id, body: request.body.body });
      return reply.code(201).send(comment);
    }
  );

  // GET /:id/comments — list comments for an asset, oldest first.
  //   200 — array of comments (possibly empty)
  //   404 — unknown/foreign asset
  app.get(
    '/:id/comments',
    {
      schema: {
        params: z.object({ id: z.string() }),
        response: { 200: z.array(commentSchema), 404: errorSchema }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const items = await comments.listByAsset(asset.id);
      return reply.code(200).send(items);
    }
  );

  // Thumbnail / poster-frame extraction (issue #7). Workspace-scoped and behind
  // `authenticate`. Unlike metadata extraction this is AWAITED: the caller gets
  // back the stored thumbnail keys (or an error) synchronously. Re-running for
  // the same timecodes overwrites the same keys (idempotent).
  //   200 — frames extracted, thumbnail keys returned
  //   404 — unknown/foreign asset (existence not leaked)
  //   409 — the asset has no stored object to extract frames from
  //   501 — thumbnail extraction is not configured on this deployment
  //   502 — the OSC ffmpeg job failed
  app.post(
    '/:id/thumbnails',
    {
      
      schema: {
        params: z.object({ id: z.string() }),
        body: thumbnailsBodySchema,
        response: {
          200: thumbnailsResultSchema,
          404: errorSchema,
          409: errorSchema,
          501: errorSchema,
          502: errorSchema
        }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // Unified source-object resolution (issue #612).
      const source = requireSourceObject(asset, reply);
      if (!source) return reply;
      if (!opts.thumbnailExtractor || !storageFor) {
        return reply.code(501).send({
          error: 'not_configured',
          message: 'thumbnail extraction is not configured'
        });
      }
      // Resolve the extractor: if it's a tagged factory, build it from the
      // workspace's s3Config so the ffmpeg job can write to the right MinIO
      // bucket; if it's a plain runner, use it directly. A factory with no
      // s3Config is a 501, sent by the helper (issue #838).
      const resolvedExtractor = resolveConfiguredRunner(
        opts.thumbnailExtractor,
        'thumbnailExtractor',
        request,
        reply
      );
      if (!resolvedExtractor) return reply; // 501 already sent
      try {
        const thumbnails = await thumbnailRunner(
          {
            assetId: asset.id,
            objectKey: source.objectKey,
            timecodes: request.body.timecodes
          },
          {
            assets: repo,
            storage: storageFor(),
            extractor: resolvedExtractor,
            ...opts.thumbnailDeps
          }
        );
        return reply.code(200).send({ assetId: asset.id, thumbnails });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return reply.code(502).send({ error: 'thumbnail_extraction_failed', message });
      }
    }
  );

// Export / re-wrap (remux) an asset into a different container (issue #19).
  // Workspace-scoped and behind `authenticate`. Copies every stream verbatim
  // (`-c copy`) into a new container chosen by `targetFormat`, producing a NEW
  // child asset (parentId = source). Like thumbnails this is AWAITED: the caller
  // gets back the new child asset synchronously (201). The source is unchanged.
  //   201 — re-wrapped, the new child asset returned
  //   400 — unsupported target format (validated by the enum / pipeline guard)
  //   404 — unknown/foreign source asset (existence not leaked)
  //   409 — the source asset has no stored object to re-wrap
  //   501 — export / re-wrap is not configured on this deployment
  //   502 — the OSC ffmpeg job failed, ended on a status that is not
  //         known-good, or produced no (or a zero-byte) output object
  //
  // OUTCOME CONTRACT (issue #944, the precondition #796 asked for before an
  // export UI is built on this): a 201 is only ever returned for an export whose
  // output object has been confirmed present and non-empty in storage. Three
  // layers hold that up, and a client needs none of them to be true to read the
  // status code correctly — 201 means "the object is there", every other code
  // means "it is not":
  //   1. the runner succeeds only on an ALLOW-list of job statuses
  //      (osc-rewrap.ts:SUCCESS_STATUSES), so an unanticipated terminal value is
  //      a failure rather than a success;
  //   2. the orchestrator HEADs the written key and rejects a missing or 0-byte
  //      object (rewrap.ts, via storage.ts:WorkspaceStorage.statObject), because
  //      the OSC job status reports the container lifecycle and not the ffmpeg
  //      outcome;
  //   3. a failed export leaves the child asset `failed` with NO objectKey, so
  //      it never serves a `/files` URL for an object that does not exist.
  // Documented in docs/findings/export-truthful-status-944.md.
  app.post(
    '/:id/export',
    {
      
      schema: {
        params: z.object({ id: z.string() }),
        body: exportBodySchema,
        response: {
          201: assetSchema,
          400: errorSchema,
          404: errorSchema,
          409: errorSchema,
          501: errorSchema,
          502: errorSchema
        }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // Unified source-object resolution (issue #612).
      const source = requireSourceObject(asset, reply);
      if (!source) return reply;
      if (!opts.rewrapRunner || !storageFor) {
        return reply.code(501).send({
          error: 'not_configured',
          message: 'export / re-wrap is not configured'
        });
      }
      // Resolve the injected runner. In production it is a tagged factory that
      // needs the workspace's s3Config + bucket so the OSC ffmpeg job writes the
      // output to `s3://bucket/key` natively (issue #316); tests inject a plain
      // RewrapRunner and no s3Config, which passes through untouched. Same
      // helper as the thumbnail and clip routes (issue #838).
      const resolvedRewrapRunner = resolveConfiguredRunner(
        opts.rewrapRunner,
        'rewrapRunner',
        request,
        reply
      );
      if (!resolvedRewrapRunner) return reply; // 501 already sent
      try {
        const child = await rewrapRunner(
          {
            sourceAssetId: asset.id,
            objectKey: source.objectKey,
            targetFormat: request.body.targetFormat,
            outputName: request.body.outputName,
            asVersion: request.body.asVersion
          },
          {
            assets: repo,
            storage: storageFor(),
            runner: resolvedRewrapRunner,
            ...opts.rewrapDeps
          }
        );
        // Same composed read seam as every other asset body (issue #1362).
        return reply.code(201).send(assetRead(child));
      } catch (err) {
        // Same split as the clip route (issue #786, applied to export in #944):
        // the ffmpeg log is what makes an export failure diagnosable, but it is
        // output from a service we do not control and can carry storage
        // endpoints, bucket names and container paths. It is logged
        // SERVER-SIDE ONLY (osc-rewrap.ts:OscRewrapJobError carries it as data,
        // not in `message`), and the caller gets just the status-bearing
        // sentence.
        request.log.warn(
          { err, assetId: asset.id, oscJobLog: oscJobLog(err) },
          'export/re-wrap job failed'
        );
        const message = err instanceof Error ? err.message : String(err);
        return reply.code(502).send({ error: 'rewrap_failed', message });
      }
    }
  );

  // -------------------------------------------------------------------------
  // Deliver an EXISTING asset to a registered export destination (issue #1131).
  //
  // Prerequisite for #945 (and the #910/#911 export-from-detail UI): the caller
  // supplies `(assetId, destination)` and gets back a terminal, truthful answer
  // about whether the asset's source object is now AT that destination.
  //
  // WHY A NEW ENDPOINT AND NOT A `destination` FIELD ON POST /:id/export.
  // `/:id/export` is a container re-wrap/transmux: it dispatches an OSC ffmpeg
  // `-c copy` job via `rewrapRunner` and answers 201 with a NEW CHILD ASSET
  // (`exportBodySchema` = `{ targetFormat, outputName?, asVersion? }`, handler
  // above). Its output location is the workspace's own bucket, fixed by the
  // runner's `s3Config` (`requestRunnerS3Config`), and the ffmpeg-s3 job body
  // carries exactly ONE S3 identity (`ffmpegS3CredentialMapping`,
  // src/services/external-storage-credentials.ts:155-180) — so that job cannot
  // be pointed at a separately-credentialed destination, and a `destination`
  // field there would have to mean "transmux, then relocate", i.e. two
  // operations with two failure modes behind one 201-with-an-asset contract.
  // Delivery has a different terminal condition ("the object is present at the
  // destination"), so it gets its own endpoint and its own 200 body, and
  // `/:id/export` keeps its current meaning unchanged.
  //
  // COMPOSITION (all pre-existing contracts, nothing new invented):
  //   - the destination reference is resolved by `resolveJobDestination`
  //     (above) — the SAME #573/#574 path POST /:id/package and
  //     POST /:id/execute use, so a destination's optional path template
  //     (`StorageBackendRegistry.resolveDestinationBucket`,
  //     src/services/storage-backend-registry.ts:982-998) keys a delivered
  //     object exactly as it keys packaged output;
  //   - the resolved string is split by `parseDestination`
  //     (src/pipeline/output-relocation.ts:57-80) into { bucket, prefix };
  //   - the bytes move by server-side CopyObject and the landing is VERIFIED by
  //     re-reading the destination object (src/pipeline/asset-delivery.ts).
  //
  // TRUTHFUL TERMINAL STATUS. 200 `{ status: 'delivered' }` is sent only after
  // the object has been re-read at the destination with the source's byte
  // count. Everything else is an error naming what went wrong:
  //   400 — the reference names no registered export destination (or names the
  //         OSC-managed default, which is where the asset already is)
  //   404 — unknown/foreign asset (existence is not leaked)
  //   409 — the asset has no stored source object (`no_object`, the shared
  //         source-resolution contract), or its bytes are gone from the source
  //         bucket (`source_missing`) so there was nothing to copy
  //   422 — the destination is registered for a non-output role, or is not
  //         writable/verifiable with the credentials this API holds
  //   501 — no storage-backend registry, or no object storage, on this
  //         deployment
  //   502 — the copy failed, or the store reported success but the object is
  //         not actually at the destination
  //   504 — the delivery did not settle within the bound, so its outcome could
  //         not be confirmed
  app.post(
    '/:id/deliver',
    {
      schema: {
        params: z.object({ id: z.string() }),
        body: deliverBodySchema,
        response: {
          200: deliverResultSchema,
          400: errorSchema,
          404: errorSchema,
          409: errorSchema,
          422: errorSchema,
          501: errorSchema,
          502: errorSchema,
          504: errorSchema
        }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // Unified source-object resolution (issue #612): a source-less asset
      // fails here the same way it fails for every other source-consuming
      // operation (409 `no_object`).
      const source = requireSourceObject(asset, reply);
      if (!source) return reply;

      const registry = opts.storageBackendRegistry;
      if (!registry) {
        return reply.code(501).send({
          error: 'not_configured',
          message: 'storage-backend registry is not configured'
        });
      }

      const ref = request.body.destination;
      // The implicit OSC-managed default (ADR-017 D3) is the store the asset
      // already lives in, not somewhere to deliver TO. `resolveForOutput`
      // answers undefined for it by design
      // (storage-backend-registry.ts:1040-1042), so name it explicitly rather
      // than reporting it as an unknown destination.
      if (ref === DEFAULT_BACKEND_ID) {
        return reply.code(400).send({
          error: 'bad_request',
          message: `"${DEFAULT_BACKEND_ID}" is the platform-managed default store the asset already lives in, not an export destination; name a destination registered via POST /api/v1/export-destinations`
        });
      }
      // Resolve the destination RECORD first, under the SAME workspace
      // namespace the export-destinations surface registers records in
      // (`workspaceId = STACK_CONFIG_NAMESPACE`,
      // src/routes/export-destinations.ts:187), so this endpoint addresses
      // exactly the destinations GET /api/v1/export-destinations lists.
      // Resolving the record up front (rather than going straight to
      // `resolveJobDestination`) is what lets a registered-but-wrong-role
      // backend get its own, accurate error: `resolveDestinationBucket` folds
      // that case into the generic "no destination matches" 400
      // (storage-backend-registry.ts:988-991), which would misreport a
      // destination that IS registered.
      const record = await registry.resolveForOutput(STACK_CONFIG_NAMESPACE, ref);
      if (!record) {
        return reply.code(400).send({
          error: 'bad_request',
          message: new UnknownDestinationBackendError(ref).message
        });
      }
      // Only output-role backends are export destinations (ADR-018 D1 —
      // `isExportDestination`, src/routes/export-destinations.ts:174-176). A
      // 'source'/'archive' backend is read/cold storage; delivering to it would
      // silently cross the two surfaces, so it is refused with the same
      // `backend_role`-style 422 the job path uses (`resolveJobDestination`
      // above).
      if (record.role !== 'packaged' && record.role !== 'both') {
        return reply.code(422).send({
          error: 'backend_role',
          message: `storage backend "${ref}" is registered for the "${record.role}" role and cannot receive a delivery; register it with role "packaged" or "both"`
        });
      }

      // Resolve the destination to the SAME `<bucket>/<prefix>/` string the
      // relocation path consumes, through the SAME resolver the package/execute
      // jobs use — so a #574 path template applies to a delivery identically.
      // An error (unknown reference, unrenderable template, no registry) has
      // already been sent by the resolver.
      const resolved = await resolveJobDestination(
        { destination: ref, assetId: asset.id },
        reply
      );
      if (!resolved.ok) return reply;
      const target =
        resolved.destinationBucket !== undefined
          ? parseDestination(resolved.destinationBucket)
          : undefined;
      if (!target) {
        // A named destination always resolves to a non-empty bucket string, so
        // this is defence in depth: refuse rather than copy to an unparseable
        // location.
        request.log.error(
          { assetId: asset.id, destinationId: record.id },
          'destination reference resolved to no usable bucket path'
        );
        return reply.code(422).send({
          error: 'destination_unresolved',
          message: `export destination "${ref}" did not resolve to a usable bucket path`
        });
      }

      // A destination that declares its OWN endpoint cannot be delivered to
      // from here: its secret access key lives write-only in OSC per-service
      // secrets, so this process holds no credential for that endpoint, and
      // copying to a same-named bucket on our own store would report a success
      // for bytes that never reached the operator (see
      // `destinationEndpointRefusal`, src/pipeline/asset-delivery.ts). Refuse
      // instead of producing a false success.
      const deploymentEndpoint = opts.deliveryEndpoint ?? request.connections?.s3Config?.endpoint;
      const endpointRefusal = destinationEndpointRefusal(record.endpointUrl, deploymentEndpoint);
      if (endpointRefusal) {
        request.log.warn(
          { assetId: asset.id, destinationId: record.id },
          'refusing delivery: the destination is registered at an endpoint this API holds no credentials for (issue #1131)'
        );
        return reply.code(422).send({
          error: 'destination_unreachable',
          message: endpointRefusal
        });
      }

      // The copy client: the per-request stack client in production, an
      // injected fake in tests (see the option docs).
      const client = opts.deliveryClient ?? request.connections?.storageClient;
      if (!client) {
        return reply.code(501).send({
          error: 'not_configured',
          message: 'object storage is not configured; asset delivery is unavailable'
        });
      }

      // Where the source bytes are now. A rendition/external source is stored
      // as an `s3://bucket/key` URI (`parseS3Uri`, above); a plain key lives in
      // THIS request's stack source bucket (`WorkspaceConnections.sourceBucket`,
      // src/services/workspace-stack.ts:150), falling back to the router's
      // configured bucket and finally the documented default.
      const s3Source = parseS3Uri(source.objectKey);
      const sourceLocation = s3Source
        ? { bucket: s3Source.bucket, key: s3Source.key }
        : {
            bucket:
              request.connections?.sourceBucket ?? opts.sourceBucket ?? DEFAULT_SOURCE_BUCKET,
            key: source.objectKey
          };

      const outcome = await deliverAssetObject(client, {
        source: sourceLocation,
        target
      });
      if (!outcome.ok) {
        const mapped = DELIVERY_FAILURE_RESPONSE[outcome.reason];
        request.log.warn(
          {
            assetId: asset.id,
            destinationId: record.id,
            reason: outcome.reason,
            bucket: target.bucket
          },
          'asset delivery did not land at the destination'
        );
        return reply.code(mapped.status).send({
          error: mapped.error,
          message: outcome.message
        });
      }

      // Audit the delivery (issue #564 emitter): emitted ONLY on a verified
      // landing, so the audit trail cannot claim a delivery that did not
      // happen. Fire-and-forget — a failed audit write never fails the request.
      emitAudit(
        audit,
        {
          actor: originActor('user'),
          action: 'asset.delivered',
          targetType: 'asset',
          targetId: asset.id,
          detail: {
            destinationId: record.id,
            destinationName: record.name,
            bucket: outcome.bucket,
            objectKey: outcome.objectKey,
            bytes: outcome.bytes
          }
        },
        request.log
      );
      return reply.code(200).send({
        assetId: asset.id,
        status: 'delivered' as const,
        destination: { id: record.id, name: record.name, role: record.role },
        bucket: outcome.bucket,
        objectKey: outcome.objectKey,
        bytes: outcome.bytes,
        etag: outcome.etag,
        deliveredAt: new Date().toISOString()
      });
    }
  );

  app.post(
    '/:id/clip',
    {
      schema: {
        params: z.object({ id: z.string() }),
        body: clipBodySchema,
        response: {
          201: assetSchema,
          400: errorSchema,
          404: errorSchema,
          409: errorSchema,
          501: errorSchema,
          502: errorSchema
        }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // Unified source-object resolution (issue #612).
      const source = requireSourceObject(asset, reply);
      if (!source) return reply;
      if (!opts.clipRunner || !storageFor) {
        return reply.code(501).send({
          error: 'not_configured',
          message: 'clip extraction is not configured'
        });
      }
      // Same resolution helper as thumbnail and re-wrap (issue #838). In
      // production the option is a tagged factory that needs the workspace's
      // s3Config + bucket so the OSC ffmpeg job writes the clip to
      // `s3://bucket/key` natively (issue #786); tests inject a plain ClipRunner,
      // which passes through untouched. A factory with no resolvable s3Config is
      // a 501 here rather than a call that dispatches no job at all.
      const resolvedClipRunner = resolveConfiguredRunner(
        opts.clipRunner,
        'clipRunner',
        request,
        reply
      );
      if (!resolvedClipRunner) return reply; // 501 already sent
      try {
        const child = await clipRunnerOrchestrator(
          {
            sourceAssetId: asset.id,
            objectKey: source.objectKey,
            startSeconds: request.body.startSeconds,
            endSeconds: request.body.endSeconds,
            outputName: request.body.outputName,
            asVersion: request.body.asVersion
          },
          {
            assets: repo,
            storage: storageFor(),
            runner: resolvedClipRunner,
            ...opts.clipDeps
          }
        );
        // Same composed read seam as every other asset body (issue #1362).
        return reply.code(201).send(assetRead(child));
      } catch (err) {
        // The ffmpeg log is what makes a clip failure diagnosable (issue #786),
        // but it is output from a service we do not control and can carry
        // storage endpoints, bucket names and container paths. So it is logged
        // SERVER-SIDE ONLY (osc-clip.ts:OscClipJobError carries it as data, not
        // in `message`), and the caller gets just the status-bearing sentence.
        request.log.warn(
          { err, assetId: asset.id, oscJobLog: oscJobLog(err) },
          'clip job failed'
        );
        const message = err instanceof Error ? err.message : String(err);
        return reply.code(502).send({ error: 'clip_failed', message });
      }
    }
  );

  // List an asset's thumbnail URLs (issue #7, #113). Returns API proxy URLs of
  // the form /api/v1/assets/:id/thumbnails/:index keyed by array position. The
  // proxy route below streams the object from MinIO using admin credentials, so
  // these URLs work without a public/presigned MinIO URL and match how the asset
  // list card renders thumbnails (public/app.js).
  //   200 — list of thumbnail proxy URLs (possibly empty)
  //   404 — unknown/foreign asset (existence not leaked)
  app.get(
    '/:id/thumbnails',
    {

      schema: {
        params: z.object({ id: z.string() }),
        response: {
          200: z.object({ assetId: z.string(), thumbnails: z.array(z.string()) }),
          404: errorSchema
        }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const keys = asset.thumbnails ?? [];
      const thumbnails = keys.map(
        (_k, i) => `/api/v1/assets/${asset.id}/thumbnails/${i}`
      );
      return reply.code(200).send({ assetId: asset.id, thumbnails });
    }
  );

  // Proxy a single thumbnail image through the API: fetches the object with the
  // deployment's storage credentials and streams it to a bearer-carrying caller.
  //
  // Originally this was the ONLY option, because anonymous presigned GETs
  // against the hosted object store were observed returning 403 from outside
  // the cluster (#113). That no longer reproduces — re-verified 2026-09-25 from
  // outside the cluster: presigned anonymous GET → 200 image/jpeg, unsigned →
  // 403 AccessDenied, tampered → 403 SignatureDoesNotMatch, expired → 403
  // AccessDenied (docs/osc-feedback/incoming-presigned-get-thumbnails.md). So
  // `/:id/thumbnails/:index/url` below is now the browser path (see #800), and
  // this route stays for server-to-server callers that already hold a token and
  // for deployments whose object store is not reachable from the client — it is
  // also the fallback the ops UI drops back to when a deployment cannot presign
  // (public/thumbnail-url.js, issue #801). Coverage:
  // test/thumbnail-unauthenticated-fetch.test.ts.
  //   200 — image/jpeg stream (X-Thumbnail-Size names the rendition served)
  //   400 — unrecognised `?size` value
  //   404 — unknown asset or out-of-range index
  //   501 — storage not configured
  app.get(
    '/:id/thumbnails/:index',
    {

      schema: {
        params: z.object({ id: z.string(), index: z.string() }),
        // Same `?size` selector as the URL-issuing sibling below (issue #1304).
        // Added here for consistency: the two routes serve the same object by
        // the same index, so a caller that can ask the signer for a small
        // rendition can ask the proxy for it too, and server-to-server callers
        // (the only users of this route) benefit from the same bandwidth saving.
        // Omitting the parameter serves the full frame exactly as before.
        querystring: thumbnailSizeQuerySchema
      }
    },
    async (request, reply) => {
      if (!storageFor) return reply.code(501).send({ error: 'not_configured' });
      const asset = await repo.get(request.params.id);
      if (!asset) return reply.code(404).send({ error: 'not_found' });
      const keys = asset.thumbnails ?? [];
      const idx = parseInt(request.params.index, 10);
      if (isNaN(idx) || idx < 0 || idx >= keys.length) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // A size that was never recorded falls back to the full frame (#1304) —
      // the index resolved, so this is a 200 with a bigger image, never a 404.
      const resolved = resolveThumbnailSizeKey(asset, keys[idx], request.query.size);
      const storage = storageFor();
      const stream = await storage.getObject(resolved.objectKey);
      return reply
        .header('Content-Type', 'image/jpeg')
        .header('Cache-Control', 'public, max-age=86400')
        // Which rendition the bytes actually are, since the body cannot say so.
        // Lets a caller detect the fallback without a second request.
        .header('X-Thumbnail-Size', resolved.size)
        .send(stream);
    }
  );

  // Issue a short-lived presigned GET URL for a single thumbnail (issue #800).
  //
  // Why a sibling route rather than changing the byte-streaming route above:
  // the proxy route serves image/jpeg to server-to-server callers that already
  // send a bearer token, and it remains the only option where anonymous GETs
  // against object storage are blocked (the #113 constraint that motivated the
  // proxy). What it CANNOT serve is a browser `<img src=...>`, because an <img>
  // GET carries no Authorization header and so cannot pass the bearer gate on
  // this router. This route closes that gap without changing an existing
  // response shape, and follows the router convention already established for
  // presigned uploads — a byte-transfer route plus a URL-issuing sibling
  // (`POST /:id/upload-url`, `GET /:id/multipart/:uploadId/part-url`,
  // src/routes/asset-upload.ts).
  //
  // Issuing the URL still requires a valid bearer token (the router-level
  // `authGate` preHandler); only the returned URL is unauthenticated, and it is
  // signed, scoped to one object and expires after THUMBNAIL_URL_TTL_SECONDS
  // (default 5 minutes). The bucket itself stays private — an unsigned or
  // expired request to the same object is refused by object storage.
  //   200 — { url, expiresAt, size, ... }
  //   400 — unrecognised `?size` value
  //   404 — unknown/foreign asset or out-of-range index (existence not leaked)
  //   501 — object storage is not configured on this deployment
  //   502 — object storage failed to sign the URL
  app.get(
    '/:id/thumbnails/:index/url',
    {
      schema: {
        params: z.object({ id: z.string(), index: z.string() }),
        // Optional size selector (issue #1304); default `full` = pre-#1304
        // behaviour. An unrecognised value is refused at the boundary with the
        // router's standard validation 400 before the handler runs.
        querystring: thumbnailSizeQuerySchema,
        response: {
          200: thumbnailUrlSchema,
          404: errorSchema,
          501: errorSchema,
          502: errorSchema
        }
      }
    },
    async (request, reply) => {
      if (!storageFor) {
        return reply.code(501).send({
          error: 'not_configured',
          message: 'object storage is not configured'
        });
      }
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const keys = asset.thumbnails ?? [];
      const idx = Number.parseInt(request.params.index, 10);
      const fullObjectKey = Number.isNaN(idx) ? undefined : keys[idx];
      if (idx < 0 || fullObjectKey === undefined) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // Size resolution happens AFTER the index check and can never turn a
      // resolvable index into a 404 (issue #1304): a size that was not recorded
      // for this frame degrades to the full-size key and still answers 200.
      const resolved = resolveThumbnailSizeKey(asset, fullObjectKey, request.query.size);
      const objectKey = resolved.objectKey;

      const ttl = thumbnailUrlTtlSeconds();
      // Signing can still reach the store (region lookup) and fails on bad
      // credentials, so it is an external call like any other: bounded by the
      // storage client's own timeouts and reported as a 502 rather than a 500.
      let url: string;
      try {
        url = await storageFor().presignedGet(objectKey, ttl);
      } catch (err) {
        request.log.error(
          { err, assetId: asset.id, index: idx },
          'failed to sign thumbnail URL'
        );
        return reply.code(502).send({
          error: 'storage_error',
          message: 'object storage failed to sign the thumbnail URL'
        });
      }

      // Derived from the same TTL that was signed into the URL, so the caller
      // never has to guess when to re-request it.
      const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
      return reply.code(200).send({
        assetId: asset.id,
        index: idx,
        objectKey,
        url,
        expiresAt,
        expiresInSeconds: ttl,
        size: resolved.size
      });
    }
  );

  // Replace an asset's free-form metadata wholesale (issue #12). Unlike PATCH
  // (which shallow-merges), this sets the entire metadata object to the request
  // body, dropping any keys not present. Workspace-scoped and behind
  // `authenticate`.
  //
  // Title is NOT part of this free-form `metadata`/`custom` bag (issue #347):
  // the canonical editorial title lives at `descriptive.title` and is exposed on
  // every response — including the full asset returned here — as the top-level
  // `name` property. This endpoint never reads or writes title; a `title` key
  // placed inside the `metadata` body is stored as free-form custom metadata and
  // has NO effect on the asset's title. Set title via the ingest `title` field.
  //   200 — metadata replaced, full asset returned (title is the `name` field)
  //   404 — unknown/foreign asset (existence not leaked)
  app.put(
    '/:id/metadata',
    {
      
      schema: {
        params: z.object({ id: z.string() }),
        body: metadataSchema,
        response: { 200: assetSchema, 404: errorSchema }
      }
    },
    async (request, reply) => {
      const updated = await repo.update(request.params.id, {
        metadata: request.body,
        replaceMetadata: true
      });
      if (!updated) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // Audit: asset metadata edited (issue #564). Emitted only on a real edit
      // (the asset resolved); a 404 is not a mutation and produces no entry.
      emitAudit(
        audit,
        {
          actor: originActor('user'),
          action: 'asset.metadata_updated',
          targetType: 'asset',
          targetId: updated.id,
          detail: { keys: Object.keys(request.body ?? {}) }
        },
        request.log
      );
      return reply.code(200).send(assetRead(updated));
    }
  );

  // -------------------------------------------------------------------------
  // Multi-language audio & subtitle tracks (issue #18).
  //
  // Tracks are EDITORIAL metadata stored as structured arrays on the asset, not
  // a processing-pipeline feature. All routes are workspace-scoped and behind
  // `authenticate`; a foreign/unknown asset resolves to 404 (existence is not
  // leaked). Track ids are server-generated (randomUUID) and used to address a
  // single track for removal. `language` is a free-form BCP-47 string.
  //
  // Subtitle files live in object storage at
  //   {workspaceId}/subtitles/{assetId}/{trackId}.{format}
  // When MinIO is configured, adding a subtitle track returns a short-lived
  // presigned PUT URL the client uploads the subtitle file to; the object key is
  // recorded on the track immediately so a later upload resolves to it. When
  // storage is not configured the track is still created but `uploadUrl` is
  // omitted from the response.
  // -------------------------------------------------------------------------

  // List an asset's video + audio + subtitle tracks.
  //   200 — { videoTracks, audioTracks, subtitleTracks } (each possibly empty)
  //   404 — unknown/foreign asset
  //
  // `videoTracks` (issue #978) is the machine-probed set, projected from the
  // persisted `technical.video[]` (asset-document.ts) onto `asset.videoTracks`;
  // the other two are editorial records managed through the POST/DELETE routes
  // below. Read-only: there is no write path for video tracks.
  app.get(
    '/:id/tracks',
    {
      
      schema: {
        params: z.object({ id: z.string() }),
        response: { 200: tracksSchema, 404: errorSchema }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      return reply.code(200).send({
        videoTracks: videoTracksOf(asset),
        audioTracks: asset.audioTracks ?? [],
        subtitleTracks: asset.subtitleTracks ?? []
      });
    }
  );

  // Add an audio track. Returns the updated full audio track list.
  //   201 — track added, updated list returned
  //   404 — unknown/foreign asset
  app.post(
    '/:id/audio-tracks',
    {
      
      schema: {
        params: z.object({ id: z.string() }),
        body: addAudioTrackSchema,
        response: {
          201: z.object({ audioTracks: z.array(audioTrackOutSchema) }),
          404: errorSchema
        }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const track: AssetAudioTrack = {
        id: randomUUID(),
        language: request.body.language,
        codec: request.body.codec,
        channels: request.body.channels,
        label: request.body.label,
        default: request.body.default
      };
      const audioTracks = [...(asset.audioTracks ?? []), track];
      await repo.update(asset.id, { audioTracks });
      return reply.code(201).send({ audioTracks });
    }
  );

  // Remove an audio track by id.
  //   204 — removed
  //   404 — unknown/foreign asset, or no track with that id
  app.delete(
    '/:id/audio-tracks/:trackId',
    {
      
      schema: {
        params: z.object({ id: z.string(), trackId: z.string() }),
        response: { 204: z.null(), 404: errorSchema }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const existing = asset.audioTracks ?? [];
      const audioTracks = existing.filter((t) => t.id !== request.params.trackId);
      if (audioTracks.length === existing.length) {
        return reply.code(404).send({ error: 'not_found', message: 'audio track not found' });
      }
      await repo.update(asset.id, { audioTracks });
      return reply.code(204).send(null);
    }
  );

  // Add a subtitle track. When object storage is configured the response also
  // carries a presigned PUT `uploadUrl` for the subtitle file at
  // {workspaceId}/subtitles/{assetId}/{trackId}.{format}; the object key is
  // recorded on the track immediately.
  //   201 — track added; { track, uploadUrl? }
  //   404 — unknown/foreign asset
  app.post(
    '/:id/subtitle-tracks',
    {
      
      schema: {
        params: z.object({ id: z.string() }),
        body: addSubtitleTrackSchema,
        response: {
          201: z.object({ track: subtitleTrackOutSchema, uploadUrl: z.string().optional() }),
          404: errorSchema
        }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const trackId = randomUUID();
      // Workspace-local object key (the storage layer namespaces by workspace,
      // so we do NOT prefix the workspaceId here — it is added on signing).
      const objectKey = `subtitles/${asset.id}/${trackId}.${request.body.format}`;

      let uploadUrl: string | undefined;
      if (storageFor) {
        uploadUrl = await storageFor().presignedPut(objectKey);
      }

      const track: SubtitleTrack = {
        id: trackId,
        language: request.body.language,
        format: request.body.format,
        // Record the key even before upload so a GET resolves it; the key is
        // only meaningful once the client PUTs the file to `uploadUrl`.
        objectKey: storageFor ? objectKey : undefined,
        label: request.body.label,
        default: request.body.default
      };
      const subtitleTracks = [...(asset.subtitleTracks ?? []), track];
      await repo.update(asset.id, { subtitleTracks });
      return reply.code(201).send(uploadUrl ? { track, uploadUrl } : { track });
    }
  );

  // Remove a subtitle track by id. Leaves the subtitle object (if any) in
  // storage; storage reclamation is a separate lifecycle concern.
  //   204 — removed
  //   404 — unknown/foreign asset, or no track with that id
  app.delete(
    '/:id/subtitle-tracks/:trackId',
    {
      
      schema: {
        params: z.object({ id: z.string(), trackId: z.string() }),
        response: { 204: z.null(), 404: errorSchema }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const existing = asset.subtitleTracks ?? [];
      const subtitleTracks = existing.filter((t) => t.id !== request.params.trackId);
      if (subtitleTracks.length === existing.length) {
        return reply.code(404).send({ error: 'not_found', message: 'subtitle track not found' });
      }
      await repo.update(asset.id, { subtitleTracks });
      return reply.code(204).send(null);
    }
  );

  // Append one or more tags to an asset (issue #11). Existing tags are kept and
  // the resulting list is deduplicated (first-seen order). Idempotent.
  //   200 — full asset with the updated tag list; 404 — unknown/foreign asset
  app.post(
    '/:id/tags',
    {

      schema: {
        description:
          'Attach one or more tags to the asset. Existing tags are kept and the ' +
          'resulting list is deduplicated (first-seen order), so the call is ' +
          'idempotent. Every tag that is NEW on the asset records who attached it ' +
          'and when; a tag that is already present keeps the provenance it has. ' +
          'The actor is the end-user id forwarded in `X-User-Id` by a trusted ' +
          'fronting service, or otherwise the authenticated deployment principal. ' +
          'Read the result back as `tagInfo` on any asset read.',
        params: z.object({ id: z.string() }),
        headers: tagWriteHeadersSchema,
        body: z.object({ tags: z.array(tagSchema).min(1).max(128) }),
        response: { 200: assetSchema, 404: errorSchema }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const merged = normalizeTags([...(asset.tags ?? []), ...request.body.tags]);
      // Per-tag provenance (issue #1360, acting principal since #1362): tags that
      // are new on this asset record the acting principal — the forwarded
      // `X-User-Id` end user when a trusted service caller asserted one, else the
      // authenticated principal — and the write time; a tag that is already
      // present keeps the provenance it has, so a repeat POST stays idempotent.
      const updated = await repo.update(request.params.id, {
        tags: merged,
        tagsAddedBy: tagActorFrom(request)
      });
      if (!updated) {
        return reply.code(404).send({ error: 'not_found' });
      }
      return reply.code(200).send(assetRead(updated));
    }
  );

  // Remove a single tag from an asset (issue #11). Removing an absent tag is a
  // no-op (still 200).
  //   200 — full asset with the updated tag list; 404 — unknown/foreign asset
  app.delete(
    '/:id/tags/:tag',
    {
      
      schema: {
        params: z.object({ id: z.string(), tag: z.string().min(1) }),
        response: { 200: assetSchema, 404: errorSchema }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const remaining = (asset.tags ?? []).filter((t) => t !== request.params.tag);
      // Per-tag provenance (issue #1360): the repository recomputes the map from
      // the surviving tags, so the removed tag's provenance goes with it and
      // every survivor keeps its own. No actor is passed — a removal can never
      // introduce a tag, so there is nothing for `addedBy` to describe.
      const updated = await repo.update(request.params.id, {
        tags: remaining
      });
      if (!updated) {
        return reply.code(404).send({ error: 'not_found' });
      }
      return reply.code(200).send(assetRead(updated));
    }
  );

  // GET /:id/review-state — read the asset's editorial review state together
  // with the moves that are legal from it (issue #897, prerequisite for the
  // "only legal transitions offered" criterion in #792). The read sits beside
  // the POST below so a client reads the state and its legal moves from the
  // same sub-resource it writes to.
  //
  // `allowedTransitions` is computed by allowedReviewTransitions()
  // (src/data/asset-repo.ts) from the SAME table the 422 gate validates
  // against, so what the API advertises and what it accepts cannot diverge.
  //   200 — current review state + allowed next states
  //   404 — unknown/foreign asset (existence not leaked)
  app.get(
    '/:id/review-state',
    {
      schema: {
        params: z.object({ id: z.string() }),
        response: { 200: reviewStateReadSchema, 404: errorSchema }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // Absent reviewState reads as `draft` (the same default applyReviewState
      // uses), so a pre-#134 asset reports a concrete state and its real moves
      // rather than an empty one.
      const current = asset.reviewState ?? 'draft';
      return reply
        .code(200)
        .send({ reviewState: current, allowedTransitions: allowedReviewTransitions(current) });
    }
  );

  // Transition an asset's editorial review state (issue #134, sub-task of #117).
  // DISTINCT from the lifecycle `status`: this drives a human approval workflow
  // (draft -> in-review -> approved | rejected, with re-review paths) and never
  // touches `status`. Forward-only transitions are validated by the review state
  // machine; an illegal move returns 422 (same mapping as the status machine).
  // A caller that wants to avoid the 422 reads the legal moves first from
  // GET /:id/review-state (issue #897) rather than re-deriving them.
  //   200 — review state transitioned, full asset returned
  //   404 — unknown/foreign asset (existence not leaked)
  //   422 — invalid review-state transition
  app.post(
    '/:id/review-state',
    {
      schema: {
        params: z.object({ id: z.string() }),
        body: z.object({ reviewState: reviewStateSchema }),
        response: { 200: assetSchema, 404: errorSchema, 422: errorSchema }
      }
    },
    async (request, reply) => {
      const updated = await repo.transitionReviewState(request.params.id, request.body.reviewState);
      if (!updated) {
        return reply.code(404).send({ error: 'not_found' });
      }
      return reply.code(200).send(assetRead(updated));
    }
  );

  app.patch(
    '/:id',
    {
      schema: {
        summary: 'Update an asset',
        // Published PATCH semantics for the immutable creator (issue #1371). The
        // behaviour itself is unchanged (#1369): `updateSchema` has no
        // `createdBy` member, `UpdateAssetInput` has nowhere for one to land,
        // and both repository tiers re-assert the stored value on every patch
        // (`next.createdBy = existing.createdBy`, src/data/asset-repo.ts). What
        // was missing was saying so on the endpoint a caller actually reads
        // before attempting it.
        description:
          'Partially update an asset. At least one updatable field is ' +
          'required; `metadata` is SHALLOW-MERGED into the existing metadata ' +
          '(use `PUT /api/v1/assets/{id}/metadata` to replace it wholesale) and ' +
          '`tags` REPLACES the tag list wholesale. ' +
          'CREATOR (`createdBy`, issue #1369): immutable and NOT updatable ' +
          'here. It is not a member of this request body, so a `createdBy` sent ' +
          'anyway is IGNORED — silently stripped, never a 4xx — and the asset ' +
          'keeps the creator recorded when it was created: the response carries ' +
          'the unchanged value, and a caller cannot reassign authorship or ' +
          'become the creator by patching. The same holds for the other ' +
          'system-owned fields absent from this body (`mediaId`, `createdAt`). ' +
          '`createdBy` is therefore always the CREATOR and never the last ' +
          'writer, which is what makes `GET /api/v1/search/?createdBy=` a ' +
          'stable answer to "what did this person create?".',
        params: z.object({ id: z.string() }),
        body: updateSchema,
        response: { 200: assetSchema, 404: errorSchema, 422: errorSchema }
      }
    },
    async (request, reply) => {
      // Capture the pre-patch status so a lifecycle transition can be audited
      // with an accurate `from` and only when the status actually changed. Read
      // ONCE here (before the write) so no extra read is added on the hot path
      // when no status field is present.
      const priorStatus =
        request.body.status !== undefined
          ? (await repo.get(request.params.id))?.status
          : undefined;
      // Per-tag provenance (issue #1360). A PATCH that carries `tags` REPLACES
      // the list wholesale, so the acting principal is attached for the tags
      // the replacement introduces; survivors keep their existing provenance and
      // dropped tags lose theirs (applyTagProvenance, src/data/asset-repo.ts).
      // The field is added ONLY when `tags` is present, so a PATCH that does not
      // touch tags is byte-identical to before.
      const updated = await repo.update(
        request.params.id,
        request.body.tags !== undefined
          ? { ...request.body, tagsAddedBy: tagActorFrom(request) }
          : request.body
      );
      if (!updated) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // Audit: lifecycle/status transition (issue #564). Exactly one entry, and
      // ONLY when the PATCH carried a `status` that moved the asset to a new
      // lifecycle state (a no-op same-status PATCH is not a transition).
      if (
        request.body.status !== undefined &&
        priorStatus !== undefined &&
        priorStatus !== updated.status
      ) {
        emitAudit(
          audit,
          {
            actor: originActor('user'),
            action: 'asset.status_changed',
            targetType: 'asset',
            targetId: updated.id,
            detail: { from: priorStatus, to: updated.status }
          },
          request.log
        );
      }
      return reply.code(200).send(assetRead(updated));
    }
  );

  app.delete(
    '/:id',
    {

      schema: {
        params: z.object({ id: z.string() }),
        // `?force=true` (ADR-020 decision 2) overrides the SOFT
        // member_of_collection block. It never defeats the HARD explicit lock or
        // the pre-existing has_children integrity block. `z.coerce.boolean()`
        // matches the established force convention (cf. profiles.ts POST /seed).
        querystring: z.object({ force: z.coerce.boolean().optional() }),
        // 409 covers BOTH the pre-existing `has_children` block (the base
        // `{ error, message? }` envelope) and the new explicit-lock
        // `delete_blocked` envelope (ADR-020). A union keeps the has_children
        // serialization unchanged while adding the richer lock shape.
        response: { 204: z.null(), 404: errorSchema, 409: z.union([deleteBlockedSchema, errorSchema]) }
      }
    },
    async (request, reply) => {
      // Explicit delete-lock (ADR-020 decisions 1 & 2, issue #568). A locked
      // asset is a HARD block: this guard is unconditional and runs BEFORE the
      // archive, so `?force=true` cannot bypass it (force is never consulted
      // here). Cleared only via DELETE /:id/lock. Surfaces the shared
      // `delete_blocked` envelope with reason `delete_protected` (empty
      // blockedBy) via DeleteProtectedError in the error handler.
      const existing = await repo.get(request.params.id);
      if (existing?.deleteLock?.locked) {
        throw new DeleteProtectedError(request.params.id);
      }
      // In-flight job reference (ADR-020 decision 1, issue #569). Block deletion
      // while any active (pending/queued/running) transcode or ingest job still
      // references this asset as its source `assetId` — deleting it would
      // corrupt an in-flight pipeline. This is a HARD block: it runs before the
      // archive and force is never consulted (ADR-020 decision 2 — only settled
      // jobs are forceable, and those are excluded by findActiveByAssetId). The
      // richer `delete_blocked` envelope names the blocking job ids so the
      // caller can wait for or cancel them. Ordered after the explicit lock per
      // the fixed reason precedence delete_protected > referenced_by_job.
      const activeJobs = await jobs.findActiveByAssetId(request.params.id);
      if (activeJobs.length > 0) {
        throw new ReferencedByJobError(
          request.params.id,
          activeJobs.map((j) => j.id)
        );
      }
      // Block deletion while children (renditions) still reference this asset.
      const childCount = await repo.countChildren(request.params.id);
      if (childCount > 0) {
        throw new HasChildrenError(request.params.id);
      }
      // Member-of-collection block (issue #570). If the asset is still a member
      // of one or more collections, block the archive with the shared
      // `delete_blocked` envelope (reason `member_of_collection`) rather than
      // silently orphaning the collection grouping. This is a SOFT block:
      // `?force=true` proceeds (ADR-020 decision 2 — membership is a loose,
      // non-authoritative grouping). Checked LAST (lowest ADR-020 precedence,
      // below delete_protected and has_children) and only when a collection
      // repo is wired; membership is queried non-mutatingly via
      // `collectionsContainingAsset`.
      if (!request.query.force && opts.collectionRepository) {
        const collectionIds = await opts.collectionRepository.collectionsContainingAsset(
          request.params.id
        );
        if (collectionIds.length > 0) {
          throw new AssetMemberOfCollectionError(request.params.id, collectionIds);
        }
      }
      // Soft delete: archive rather than destroy (see asset-repo / couch-asset-repo).
      const removed = await repo.remove(request.params.id);
      if (!removed) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // Audit: asset deleted/archived (issue #564). One entry on a real archive;
      // a blocked (409) or unknown (404) delete never reaches here, so no entry.
      emitAudit(
        audit,
        {
          actor: originActor('user'),
          action: 'asset.archived',
          targetType: 'asset',
          targetId: removed.id,
          detail: { status: removed.status }
        },
        request.log
      );
      return reply.code(204).send(null);
    }
  );

  // On-demand purge of ONE archived asset (issue #837).
  //
  // Before this route the only way to destroy an asset's bytes was the timed
  // retention sweep (src/pipeline/archived-asset-purge-sweep.ts), driven by the
  // instance-global window that defaults to 0 = never purge
  // (RETENTION_DISABLED_MS, src/routes/retention.ts) — so `archived` was
  // terminal unless an operator widened a GLOBAL policy to collect one asset.
  // This is the deliberate, per-asset alternative: it changes no policy and
  // sweeps nothing else.
  //
  // IT IS A SEPARATE, SECOND STEP, not a stronger DELETE. A `/purge`
  // sub-resource (rather than `DELETE /:id?purge=true`) is what keeps that true:
  // the asset must ALREADY be `archived`, so no single call can take a `ready`
  // asset to destroyed, and the destructive verb is not reachable by adding a
  // query parameter to the soft delete.
  //
  // IRREVERSIBLE. The source object, every rendition (including renditions in a
  // foreign bucket), the whole packaged-output prefix, subtitle objects and
  // thumbnails are removed, and the document is REPLACED by a tombstone — there
  // is no restore afterwards (POST /:id/restore answers 410 on a tombstone,
  // issue #326). The destruction itself is delegated to `purgeArchivedAsset`,
  // the SAME per-asset path the retention sweep runs, so the two can never drift.
  //
  // GUARDS, in order:
  //   410 — already purged (the id now resolves to a tombstone). Checked first so
  //         a repeat call reports `gone` rather than `not_found`, consistent with
  //         GET /:id and POST /:id/restore (issue #326).
  //   404 — unknown asset.
  //   409 — `delete_blocked` / `delete_protected`: an asset with
  //         `deleteLock.locked` is a HARD block, exactly as DELETE /:id treats
  //         it (ADR-020 decisions 1 & 2). There is no force override here —
  //         unlock via DELETE /:id/lock first.
  //   409 — `not_archived`: the asset is in any other lifecycle state. Archive it
  //         with DELETE /:id first.
  //   409 — `delete_blocked` / `referenced_by_job`: an active (pending/queued/
  //         running) job still names this asset as its source, exactly as
  //         DELETE /:id refuses (ADR-020 decision 1). Archiving does not cancel
  //         jobs, so an archived asset can still be referenced.
  //   409 — `has_children`: the asset still has a LIVE (non-archived) child.
  //         The same block DELETE /:id enforces and the route equivalent of the
  //         sweep's child-ordering deferral (anyLiveChild) — without it an
  //         archived parent could be purged out from under a live child, leaving
  //         the child pointing at a tombstone. Purge the children first.
  //   409 — `shared_objects`: one of the objects this purge would remove is also
  //         referenced by another live asset document. THE INVARIANT: a purge
  //         only ever destroys bytes no other live asset references. Needed
  //         because `objectKey` is client-settable (POST /assets, PATCH
  //         /assets/:id — accepted even while archived), so a document can be
  //         aimed at another asset's bytes; the delete-lock guard above protects
  //         the locked document, this one protects its bytes.
  //   501 — the resolved repository exposes no purge-to-tombstone write path, so
  //         this deployment cannot record the purge (same `not_configured`
  //         convention as the other capability-gated routes here).
  //   204 — purged.
  app.delete(
    '/:id/purge',
    {
      schema: {
        summary: 'Purge an archived asset on demand (IRREVERSIBLE)',
        description:
          'Permanently destroy ONE already-archived asset: its stored objects (source, renditions, ' +
          'packaged output, subtitles, thumbnails) are removed and its document is replaced by a ' +
          'tombstone. This is IRREVERSIBLE — the asset cannot be restored afterwards, and reads of ' +
          'its id return 410 Gone from then on. The asset must already be `archived` (archive it ' +
          'first with `DELETE /api/v1/assets/{id}`), and a delete-locked asset is refused with 409 ' +
          '`delete_blocked` / `delete_protected` just as archiving is. The same integrity blocks ' +
          '`DELETE /api/v1/assets/{id}` applies are enforced here: 409 `delete_blocked` / ' +
          '`referenced_by_job` while an active job still names the asset as its source, and 409 ' +
          '`has_children` while it still has a live (non-archived) child — purge the children ' +
          'first so no child is left pointing at a tombstone. A purge destroys only bytes no other ' +
          'asset references: if any object of this asset (source, rendition, subtitle, thumbnail) ' +
          'is also referenced by another asset, the purge is refused with 409 `shared_objects` and ' +
          'nothing is removed. Independent of the global ' +
          'archived-asset retention window (`GET /api/v1/retention/config`): purging one asset here ' +
          'changes no policy and affects no other asset. The purge is recorded in the audit log ' +
          '(`GET /api/v1/audit`) as `asset.purged`.',
        params: z.object({ id: z.string() }),
        response: {
          204: z.null(),
          404: errorSchema,
          409: z.union([deleteBlockedSchema, errorSchema]),
          410: errorSchema,
          501: errorSchema
        }
      }
    },
    async (request, reply) => {
      const id = request.params.id;

      // Already purged -> 410 Gone, never 404 (tombstone semantics, issue #326).
      // getState() surfaces the distinction on the ULID id path, as in GET /:id.
      if (isUlid(id)) {
        const state = await repo.getState(id);
        if (state.kind === 'tombstone') {
          return reply.code(410).send({ error: 'gone', message: 'asset has been purged' });
        }
      }

      const existing = await repo.get(id);
      if (!existing) {
        return reply.code(404).send({ error: 'not_found' });
      }

      // HARD delete-lock block, identical in effect to DELETE /:id: surfaced as
      // the shared `delete_blocked` envelope with reason `delete_protected` via
      // DeleteProtectedError in this router's error handler. Checked BEFORE the
      // archived-state check so a locked asset reports the lock (the actionable
      // block) whatever state it is in.
      if (existing.deleteLock?.locked) {
        throw new DeleteProtectedError(id);
      }

      // Purge is only ever the second step: refuse anything not already archived.
      if (existing.status !== 'archived') {
        return reply.code(409).send({
          error: 'not_archived',
          message:
            `asset is ${existing.status}, not archived; archive it with ` +
            'DELETE /api/v1/assets/{id} before purging'
        });
      }

      // In-flight job reference, the SAME hard block DELETE /:id applies (ADR-020
      // decision 1, issue #569). An asset can be archived while a job that names
      // it as source is still pending/queued/running — archiving does not cancel
      // jobs — so destroying its bytes here would corrupt that in-flight
      // pipeline. Same `delete_blocked` / `referenced_by_job` envelope, naming
      // the blocking job ids; no force override exists on this route.
      const activeJobs = await jobs.findActiveByAssetId(id);
      if (activeJobs.length > 0) {
        throw new ReferencedByJobError(
          id,
          activeJobs.map((j) => j.id)
        );
      }

      // Live-child block, the SAME check DELETE /:id applies and the route
      // equivalent of the sweep's child-ordering deferral (anyLiveChild,
      // src/pipeline/archived-asset-purge-sweep.ts). An archived PARENT with a
      // live child must not be purged: the child would be left pointing at a
      // tombstone. `countChildren` counts only non-archived children (both the
      // in-memory and Couch repos exclude `archived`), which is exactly the
      // sweep's "live child" notion — an archived child is itself purgeable and
      // never blocks. Where the sweep DEFERS (and retries on a later tick), the
      // on-demand route REFUSES with the pre-existing `has_children` envelope:
      // purge the children first.
      const childCount = await repo.countChildren(id);
      if (childCount > 0) {
        throw new HasChildrenError(id);
      }

      // The source bucket this purge's plain keys resolve in — resolved ONCE and
      // passed to both the ownership guard below and purgeArchivedAsset, so the
      // bytes checked are the bytes removed.
      const purgeSourceBucket =
        request.connections?.sourceBucket ?? opts.sourceBucket ?? DEFAULT_SOURCE_BUCKET;

      // OBJECT-OWNERSHIP INVARIANT (issue #837 review): a purge only ever
      // destroys bytes that NO other live asset document references.
      //
      // Why this guard has to exist: `objectKey` is a client-settable field on
      // POST /api/v1/assets and PATCH /api/v1/assets/{id}, and PATCH is accepted
      // on an already-archived asset. Without this check a caller could aim
      // their own archived asset (or a decoy) at another asset's source or
      // rendition key — including a key belonging to a delete-locked asset — and
      // destroy those bytes from here. The delete-lock guard above protects the
      // locked DOCUMENT; only this guard protects its BYTES.
      //
      // `objectKey` stays client-settable (ingest, the objectkey backfill and the
      // re-point flows all depend on writing it), so ownership is verified at
      // purge time instead: every object this purge would remove — source,
      // renditions (plain or `s3://bucket/key`), subtitles, thumbnails — is
      // compared, per bucket, against every other live document's objects. Any
      // overlap is refused with 409 `shared_objects` naming the other asset, and
      // nothing is removed. The packaged-output prefix is exempt by construction:
      // it is derived from the asset id (outputPrefix), not from a client field.
      const sharedWith = await findSharedObjectOwner(repo, existing, purgeSourceBucket);
      if (sharedWith) {
        return reply.code(409).send({
          error: 'shared_objects',
          message:
            `asset ${id} cannot be purged: its stored object ` +
            `${sharedWith.key} (bucket ${sharedWith.bucket}) is also referenced by ` +
            `asset ${sharedWith.assetId}, so destroying it would remove bytes that ` +
            'asset still points at'
        });
      }

      // Resolve the doc-replace write path. Preference order: the injected
      // callback, then the resolved stack's CONCRETE repo
      // (request.connections.assets), falling back to the router's own
      // `repo` — because purgeToTombstone is not on the AssetRepository
      // interface and the per-stack proxy does not forward it
      // (src/data/per-workspace-repos.ts).
      type PurgeCapable = {
        purgeToTombstone?: (assetId: string) => Promise<string | undefined> | boolean;
      };
      const concreteRepo = (request.connections?.assets ?? repo) as unknown as PurgeCapable;
      const purge =
        opts.purgeToTombstone ??
        (typeof concreteRepo.purgeToTombstone === 'function'
          ? concreteRepo.purgeToTombstone.bind(concreteRepo)
          : undefined);
      if (!purge) {
        return reply.code(501).send({
          error: 'not_configured',
          message: 'this deployment cannot purge assets (no purge-to-tombstone write path)'
        });
      }

      // Per-bucket storage handles, built from THIS request's stack client so the
      // bytes removed are the bytes this request's asset owns (mirrors the
      // per-bucket WorkspaceStorage construction in the stream route and
      // GET /:id/files). Undefined when the stack has no object storage: the
      // tombstone is still recorded, exactly as in the sweep.
      const storageForBucket =
        opts.purgeStorageForBucket ??
        ((bucket: string): PurgeStorage | undefined => {
          const client = request.connections?.storageClient;
          return client ? new WorkspaceStorage(client, bucket) : undefined;
        });

      await purgeArchivedAsset(
        {
          purge,
          storageForBucket,
          sourceBucket: purgeSourceBucket,
          // Adapter onto the request logger. The sweep logs printf-style
          // ('… %s: %o', id, err); here the format string becomes the message and
          // its arguments ride along as structured context, so a best-effort
          // object-removal failure is still visible per request.
          logger: {
            info: (...args: unknown[]) => {
              request.log.info({ purgeDetail: args.slice(1) }, String(args[0]));
            },
            warn: (...args: unknown[]) => {
              request.log.warn({ purgeDetail: args.slice(1) }, String(args[0]));
            }
          }
        },
        existing
      );

      // Audit: the purge (issue #837). `asset.archived` is already audited on
      // DELETE /:id and `asset.restored` on POST /:id/restore; a purge is the
      // more consequential, irreversible event, so it gets an entry on the SAME
      // fire-and-forget emitter (issue #564) — emitted only after a completed
      // purge, so a 404/409/410/501 never records one.
      emitAudit(
        audit,
        {
          actor: originActor('user'),
          action: 'asset.purged',
          targetType: 'asset',
          targetId: existing.id,
          detail: { from: 'archived', irreversible: true, onDemand: true }
        },
        request.log
      );

      return reply.code(204).send(null);
    }
  );

  // Explicit delete-lock set/clear (ADR-020 decision 3, issue #568). A DEDICATED
  // system write path for the `administrative.deleteLock` flag — chosen as a
  // `/:id/lock` sub-resource with PUT (set) / DELETE (clear), mirroring the
  // existing action-endpoint conventions in this router (cf. the `/:id/lock`
  // sibling to `/:id/review-state`, `/:id/restore`, and the PUT/DELETE
  // `/:id/audio-tracks` pattern). It is INTENTIONALLY separate from the
  // editorial PATCH `/:id` and PUT `/:id/metadata` paths so the system-owned
  // lock can never be set/cleared through ordinary metadata edits (ADR-005:
  // `administrative` is not user-writable). The repo appends a `lock`/`unlock`
  // provenance entry so the change is traceable.
  //   200 — lock set, full asset returned (deleteLock present + locked)
  //   404 — unknown/foreign asset (existence not leaked)
  app.put(
    '/:id/lock',
    {
      schema: {
        params: z.object({ id: z.string() }),
        // `reason` (operator note) and `lockedBy` (actor) are optional, matching
        // ADR-020 decision 3's optional sub-fields.
        body: z
          .object({
            reason: z.string().max(1024).optional(),
            lockedBy: z.string().max(256).optional()
          })
          .default({}),
        response: { 200: assetSchema, 404: errorSchema }
      }
    },
    async (request, reply) => {
      const updated = await repo.setDeleteLock(request.params.id, {
        locked: true,
        reason: request.body.reason,
        lockedBy: request.body.lockedBy
      });
      if (!updated) {
        return reply.code(404).send({ error: 'not_found' });
      }
      return reply.code(200).send(assetRead(updated));
    }
  );

  // Clear the explicit delete-lock (ADR-020 decision 3, issue #568). The ONLY
  // way to lift protection — `?force=true` on DELETE /:id does NOT (ADR-020
  // decision 2). Appends an `unlock` provenance entry.
  //   200 — lock cleared, full asset returned (deleteLock absent)
  //   404 — unknown/foreign asset
  app.delete(
    '/:id/lock',
    {
      schema: {
        params: z.object({ id: z.string() }),
        response: { 200: assetSchema, 404: errorSchema }
      }
    },
    async (request, reply) => {
      const updated = await repo.setDeleteLock(request.params.id, { locked: false });
      if (!updated) {
        return reply.code(404).send({ error: 'not_found' });
      }
      return reply.code(200).send(assetRead(updated));
    }
  );

  // Undo an archive within the retention window (issue #328, part of the purge
  // epic #323). Lets an operator revive a soft-deleted asset BEFORE the retention
  // sweep purges it. The repo's `restore(id)` (sibling to `remove(id)`) bypasses
  // the state machine — `archived` is otherwise terminal (ALLOWED_TRANSITIONS.
  // archived stays `[]`) so no ordinary PATCH can revive it — and appends an
  // audited `archived -> <target>` statusHistory entry (ADR-005: append, never
  // rewrite). Target status is the pre-archive status when it was `ready`,
  // otherwise `failed` (see restoreTargetStatus).
  //   200 — restored asset (now `ready` or `failed`), state persisted, one
  //         `asset.restored` audit entry emitted
  //   404 — unknown id, OR not currently `archived` (nothing to restore) — no
  //         state change and no audit entry
  //   410 — the asset was already purged (its document is now a tombstone) — the
  //         tombstone is NOT revived and no audit entry is emitted
  // Restore moves the LIFECYCLE status only. The orthogonal `storageTiering`
  // axis is untouched (see the storageTiering schema above: representation only,
  // this API does not relocate bytes), so a restored asset whose bytes were
  // relocated to the `archive` tier reports `ready` while those bytes are still
  // cold — the response never claims otherwise.
  // The 200 body likewise carries NO `retention` member (issue #1034): the
  // window is attached by the same uniform rule as everywhere else, and the
  // restored asset has just left `archived`, so there is no purge window left to
  // report. The pre-restore window is readable from `GET /:id` while the asset
  // is still archived.
  app.post(
    '/:id/restore',
    {
      schema: {
        params: z.object({ id: z.string() }),
        response: { 200: assetSchema, 404: errorSchema, 410: errorSchema }
      }
    },
    async (request, reply) => {
      const id = request.params.id;
      // Tombstone semantics (issue #326): a purged archived asset's document is
      // replaced in place by a tombstone. Restoring one must return 410 Gone (the
      // resource existed and was intentionally purged), NOT 404. getState()
      // surfaces that distinction for the ULID id path.
      if (isUlid(id)) {
        const state = await repo.getState(id);
        if (state.kind === 'tombstone') {
          return reply.code(410).send({ error: 'gone', message: 'asset has been purged' });
        }
      }
      const restored = await repo.restore(id);
      if (!restored) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // Audit: the restore lifecycle transition (issue #930, instrumentation
      // convention of #564). The inverse operation (DELETE -> `asset.archived`
      // above) and every ordinary PATCH transition (`asset.status_changed`) each
      // record one entry, so without this the queryable audit trail
      // (GET /api/v1/audit) showed the archive and NEVER the revival — the API
      // reported success for a state change nothing was accountable for. Emitted
      // only on a real restore: a 404 (unknown/not archived — no state change)
      // and a 410 (tombstoned) both return above and produce no entry.
      emitAudit(
        audit,
        {
          actor: originActor('user'),
          action: 'asset.restored',
          targetType: 'asset',
          targetId: restored.id,
          detail: { from: 'archived', to: restored.status }
        },
        request.log
      );
      return reply.code(200).send(assetRead(restored));
    }
  );

  // ---------------------------------------------------------------------
  // WAVEFORM READ ROUTES (issue #1388)
  //
  // The generator (#1387) stores ONE index object per asset at
  // `waveform/<assetId>/index.json` (waveformIndexObjectKey,
  // osc-waveform.ts:522-529) plus one payload per (stream, tier) at
  // `waveform/<assetId>/stream-<i>/f<tier>.json` — and waveform.ts states the
  // reader contract explicitly: "A reader lists/fetches the index for an asset
  // and follows `tiers[].objectKey`". These routes do exactly that and nothing
  // else: no key is rebuilt from the tier number, so a generator that changes
  // its layout cannot strand a reader on a stale guess.
  //
  // Auth and tenant scoping are the router's, not new code: `authGate` (401
  // presence gate — tenant isolation is structural, one stack per instance, per
  // ADR-018 decision 3 / src/auth/middleware.ts:1-13) and
  // `resourceAuthorizationPreHandler('asset')` (403) are plugin-scoped
  // preHandlers on EVERY route here, an id this stack's repository does not
  // hold is a 404 that leaks no existence, and `storageFor()` hands back
  // the handle for the stack THIS request resolved (the per-request factory
  // warmed by the onRequest hook, issue #1058) — so an index key is always read
  // out of the caller's own stack bucket. Note WorkspaceStorage.scopedKey
  // (src/data/storage.ts:125-131) normalises and refuses `..`; it adds no
  // prefix, the bucket IS the boundary.

  // Read the whole stored index for an asset, or `undefined` when there is none.
  //
  // ABSENT IS NOT AN ERROR. The object is missing whenever the step never ran
  // (flag off, no probed audio, asset predates #1387) or every stream failed —
  // all of which the index route answers with an empty index.
  //
  // A corrupt or oversized index object is treated the same way as an absent
  // one, deliberately: this is a derived, regenerable artefact (a re-probe
  // rewrites it), and failing a read with a 500 would tell a client to retry
  // something no retry can fix. The parse failure is logged so an operator can
  // still see it.
  async function readWaveformIndex(
    assetId: string,
    storage: WorkspaceStorage,
    log: { warn: (...a: never[]) => void } | import('fastify').FastifyBaseLogger
  ): Promise<WaveformIndex | undefined> {
    let indexKey: string;
    try {
      // Throws WaveformKeyError for an id that is not usable as a key segment
      // (assertKeySafeAssetId, osc-waveform.ts:498-507). Repository ids are
      // ULIDs so this is unreachable in practice; if it ever is reached, no
      // index can exist for that id, which is the empty-index answer.
      indexKey = waveformIndexObjectKey(assetId);
    } catch (err) {
      if (err instanceof WaveformKeyError) return undefined;
      throw err;
    }
    try {
      const raw = await readObjectBytes(storage, indexKey, WAVEFORM_MAX_INDEX_BYTES);
      if (!raw) return undefined;
      return JSON.parse(new TextDecoder().decode(raw)) as WaveformIndex;
    } catch (err) {
      (log as import('fastify').FastifyBaseLogger).warn(
        { err, assetId, indexKey },
        'waveform index unreadable; answering with an empty index'
      );
      return undefined;
    }
  }

  // GET /api/v1/assets/:id/waveform — the index.
  //   200 — { assetId, streams: [...] }; `streams: []` for an asset with no
  //         audio, with the step disabled, or probed before the step existed
  //   404 — unknown or foreign asset (existence is not leaked)
  //   501 — object storage is not configured on this deployment
  app.get(
    '/:id/waveform',
    {
      schema: {
        params: z.object({ id: z.string() }),
        response: { 200: waveformIndexSchema, 404: errorSchema, 501: errorSchema }
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) return reply.code(404).send({ error: 'not_found' });
      // Unlike the empty index, "no object store at all" is NOT an empty index:
      // the deployment cannot answer the question, which is the same 501 the
      // other object-reading routes on this router return.
      if (!storageFor) {
        return reply
          .code(501)
          .send({ error: 'not_configured', message: 'object storage is not configured' });
      }
      const index = await readWaveformIndex(asset.id, storageFor(), request.log);
      const streams = (index?.streams ?? []).map((stream) => ({
        index: stream.index,
        codec: stream.codec,
        channels: stream.channels,
        sampleRateHz: stream.sampleRateHz,
        ...(stream.channelLayout !== undefined ? { channelLayout: stream.channelLayout } : {}),
        frameRational: stream.frameRational,
        analysisRateHz: stream.analysisRateHz,
        samplesPerFrame: stream.samplesPerFrame,
        generatedAt: stream.generatedAt,
        tiers: (stream.tiers ?? []).map((tier) => ({
          tier: tier.tier,
          bucketCount: tier.bucketCount,
          url: `/api/v1/assets/${asset.id}/waveform/${stream.index}/${tier.tier}`
        }))
      }));
      return reply.code(200).send({ assetId: asset.id, streams });
    }
  );

  // GET /api/v1/assets/:id/waveform/:stream/:tier — one payload, as bytes.
  //
  // Proxied through the API with the deployment's storage credentials, like
  // `/:id/thumbnails/:index`: the bucket stays private and the caller is already
  // holding a bearer token for this router.
  //
  // Served as `application/octet-stream` (issue #1388's call). The bytes are the
  // payload object exactly as the generator wrote it (WaveformPayload,
  // osc-waveform.ts:361-375) — this route never re-encodes or re-shapes them.
  //   200 — the payload bytes
  //   404 — unknown/foreign asset, no index, unknown stream, unknown tier, or
  //         an index entry whose object is gone
  //   501 — object storage is not configured on this deployment
  app.get(
    '/:id/waveform/:stream/:tier',
    {
      schema: {
        // No `response` map, exactly like `/:id/thumbnails/:index`: the 200 body
        // is a byte stream, and declaring a response schema would put the zod
        // serializer in front of a Readable.
        params: z.object({ id: z.string(), stream: z.string(), tier: z.string() })
      }
    },
    async (request, reply) => {
      const asset = await repo.get(request.params.id);
      if (!asset) return reply.code(404).send({ error: 'not_found' });
      if (!storageFor) {
        return reply
          .code(501)
          .send({ error: 'not_configured', message: 'object storage is not configured' });
      }

      // Both path segments are plain integers. A non-numeric or unknown value is
      // a 404 (not a 400): the only thing the caller can conclude is that no
      // such payload exists, which is exactly what an out-of-range thumbnail
      // index answers too.
      const streamIndex = Number(request.params.stream);
      const tierValue = Number(request.params.tier);
      if (!Number.isInteger(streamIndex) || !Number.isInteger(tierValue)) {
        return reply.code(404).send({ error: 'not_found' });
      }
      if (!(WAVEFORM_TIERS as readonly number[]).includes(tierValue)) {
        return reply.code(404).send({ error: 'not_found' });
      }

      const storage = storageFor();
      const index = await readWaveformIndex(asset.id, storage, request.log);
      const stream = index?.streams?.find((s) => s.index === streamIndex);
      if (!stream) return reply.code(404).send({ error: 'not_found' });
      const tier = stream.tiers?.find((t) => t.tier === (tierValue as WaveformTier));
      if (!tier) return reply.code(404).send({ error: 'not_found' });

      // The index names the key; confirm the object is actually there before
      // streaming. statObject resolves undefined for a missing key
      // (src/data/storage.ts:146-156), so an index left pointing at a deleted
      // payload is a 404 rather than a 500 from getObject.
      const stat = await storage.statObject(tier.objectKey);
      if (!stat) {
        request.log.warn(
          { assetId: asset.id, streamIndex, tier: tier.tier, objectKey: tier.objectKey },
          'waveform index names a payload object that is missing'
        );
        return reply.code(404).send({ error: 'not_found' });
      }

      const body = await storage.getObject(tier.objectKey);
      return reply
        .header('Content-Type', 'application/octet-stream')
        .header('Content-Length', String(stat.size))
        // Deterministic per (asset, stream, tier) and only rewritten by a
        // re-probe, so a short private cache is safe and the etag lets a client
        // revalidate rather than re-download.
        .header('ETag', stat.etag)
        .header('Cache-Control', 'private, max-age=300')
        .send(body);
    }
  );
};
