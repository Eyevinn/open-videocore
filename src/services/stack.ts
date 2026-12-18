// Single source of truth for the set of OSC services that make up an
// open-videocore stack. Both provision (POST) and deprovision (DELETE) derive
// the instance set from this list.
//
// A stack has no separately persisted state: every instance in a stack shares
// the same instance name (the stack name). To enumerate a stack's instances we
// combine this service list with the stack name. To remove a stack we remove
// every instance with that name across these services.

// The stack's services in PROVISION (creation) order. Producers come first,
// consumers last — storage and the queue are created before the engines that
// depend on them.
//
// Roles (for documentation / friction logging):
//   storage    — MinIO (S3-compatible object storage)
//   database   — CouchDB (document metadata store)
//   queue      — Valkey (Redis-compatible coordination backbone)
//
// Encore and its paired callback listener are NOT part of the provisioned
// stack: the auto-scaler spawns each Encore instance together with a dedicated
// callback listener pointing at that exact instance, and tears both down on
// scale-down (ADR-006).
//
// The Encore packager (eyevinn-encore-packager) is ALSO no longer part of the
// provisioned stack (epic #226 / issue #243): it is provisioned LAZILY, on the
// first pipeline execution that includes a packaging step, and torn down on
// stack deprovision (and optionally when idle). See PACKAGER_SERVICE_ID and the
// on-demand ensure step (issues #244–#246). Removing it from STACK_SERVICES
// means a freshly provisioned stack creates NO packager instance and mints no
// packager secrets/tokens until packaging is actually used — the shared queue
// (valkey-io-valkey), database and storage are unaffected.

import {
  LEGACY_OBJECT_STORE_SERVICE_ID,
  resolveObjectStoreServiceId
} from './object-store-service-id.js';

// The object-store serviceId. Exported as its own constant (rather than only
// living inline in STACK_SERVICES below) because two other paths need to match
// on it by identity rather than by position: the deprovision ordering, and the
// #991 in-cluster endpoint lookup, which finds the stack's object-store
// instance name in `StackConfig.services` (services/param-store.ts) to call
// `getInternalEndpoint(context, serviceId, instanceName, token)`. On the
// platform the Kubernetes namespace an instance runs in is named after its
// serviceId, so this string is also the object store's namespace.
//
// @deprecated since #1403. The object store is a PER-STACK property now, not a
// deployment constant: read it with `resolveObjectStoreServiceId(stack)`
// (services/object-store-service-id.ts), which returns the stack's recorded
// `StackConfig.objectStoreServiceId` and falls back to this legacy id for a
// stack that has no record. This alias is kept — pointing at exactly the value
// it always had — so the consumers listed in #1401 keep compiling and behaving
// identically until their own tickets migrate them to the resolver; it is NOT a
// statement about any particular stack's object store.
export const OBJECT_STORE_SERVICE_ID = LEGACY_OBJECT_STORE_SERVICE_ID;

// The queue (Valkey) serviceId. Exported as its own constant for the same
// reason as OBJECT_STORE_SERVICE_ID above: paths that must match this service
// BY IDENTITY rather than by position in STACK_SERVICES. The teardown reporting
// in routes/provision.ts uses it to read what a run established about the
// stack's queue instance specifically (issue #1213) — the stack's scaler state,
// its callback completions and its packaging hand-off all live on this store,
// so "is it still there?" decides what background work may stay bound to it.
export const QUEUE_SERVICE_ID = 'valkey-io-valkey' as const;

// The storage entry's serviceId goes through the resolver (#1403) rather than
// reading the legacy constant directly, so this list has exactly ONE way of
// answering "which object store?" and it is the same function every consumer
// calls. STACK_SERVICES describes a stack that does not exist yet — the set of
// services a provision run creates — so there is no stack to resolve against
// and the resolver is called with `undefined`, which by contract yields the
// legacy id. That keeps today's provisioning byte-identical while removing the
// last place where the object-store serviceId is an inline literal. Pointing a
// NEW stack at a different object store is the configured default's job
// (resolveDefaultObjectStoreServiceId) and is wired up by the #1401 consumer
// tickets once the pgsty-silo provisioning mapping is verified
// (Eyevinn/agent-team-osc-dev#643) — it is deliberately not short-circuited
// here, because this constant is also read by teardown and readiness, which
// must describe what EXISTING stacks were built from.
export const STACK_SERVICES = [
  { serviceId: resolveObjectStoreServiceId(undefined), role: 'storage' },
  { serviceId: 'apache-couchdb', role: 'database' },
  { serviceId: QUEUE_SERVICE_ID, role: 'queue' }
] as const;

// The Encore packager consumes the shared Valkey queue and writes CMAF output
// to the packaged bucket. It is NOT in STACK_SERVICES (see above): it is
// provisioned on demand at first packaging execution (issue #244) and torn down
// on deprovision (issue #246). Exported here as the single source of truth for
// its serviceId so the on-demand ensure/teardown paths never hardcode the
// string (mirrors the FFPROBE_SERVICE_ID / AUTO_SUBTITLES_SERVICE_ID pattern).
export const PACKAGER_SERVICE_ID = 'eyevinn-encore-packager' as const;

// The human-readable role reported for the packager in a teardown result. The
// on-demand packager is torn down from TWO places — the static TEARDOWN_ORDER
// below (store-less path) and teardownOnDemandPackager (the ground-truth
// reconciliation used when it is absent from the stored services[]). Both fold
// into the SAME per-service result list, so the role must be identical in both
// or the merged entry would be incoherent. Exported as one constant rather than
// repeating the literal (issue #1056).
export const PACKAGER_TEARDOWN_ROLE = 'packaging' as const;

// A stack service descriptor: the OSC serviceId plus its human-readable role.
// This is a structural supertype of the STACK_SERVICES entries (which narrow to
// literal serviceId/role via `as const`). It is deliberately widened to string
// so descriptors that are NOT provision-time members can still be modelled —
// e.g. the teardown-only Encore packager below and the synthetic entries built
// from the stored config in deprovision.ts (orderStoredServices). Consumers only
// read serviceId/role as strings, so the widening is safe.
export type StackService = { serviceId: string; role: string };

// eyevinn-ffmpeg-s3: the ephemeral ffprobe/ffmpeg runner used by the technical
// metadata extraction pipeline (issue #6). It is NOT part of the long-lived
// provisioned stack above — it is invoked per-extraction as an ephemeral job
// against a presigned MinIO object URL — so it is exported separately rather
// than added to STACK_SERVICES.
export const FFPROBE_SERVICE_ID = 'eyevinn-ffmpeg-s3' as const;

// eyevinn-auto-subtitles ("Subtitle Generator"): the Whisper-based transcription
// service used by the OPTIONAL auto-subtitles pipeline step (issue #114). Unlike
// eyevinn-ffmpeg-s3 (an ephemeral job runner), this is a LONG-LIVED service
// instance called over HTTP at its instance URL (see pipeline/osc-auto-subtitles.ts).
// It is NOT part of the long-lived provisioned stack above — it is an opt-in
// consumer service, provisioned/configured separately (it needs an OpenAI key) —
// so it is exported separately rather than added to STACK_SERVICES (mirrors the
// FFPROBE_SERVICE_ID treatment).
//
// Contract source: get-service-schema for `eyevinn-auto-subtitles`.
// create-service-instance config: required `name` (^\w+$) and `openaikey`;
// optional awsAccessKeyId/awsSecretAccessKey/awsRegion/s3Endpoint. Exposes a
// `/transcribe/s3` endpoint for S3 sources; does NOT support config updates.
export const AUTO_SUBTITLES_SERVICE_ID = 'eyevinn-auto-subtitles' as const;

// eyevinn-function-scenes ("Scene Detect Media Function"): the serverless media
// function used by the OPTIONAL scene/shot-detection pipeline step (issue #115).
// It produces keyframe IMAGES for the clip/trim workflows — note it does NOT
// return scene-boundary timecodes over its API (confirmed #797, see below).
// Like eyevinn-auto-subtitles it is a resolvable instance called over HTTP at its
// instance URL (see pipeline/osc-scene-detect.ts), NOT an ephemeral job like
// eyevinn-ffmpeg-s3. It is NOT part of the long-lived provisioned stack above — it
// is an opt-in consumer function, provisioned separately — so it is exported
// separately rather than added to STACK_SERVICES (mirrors the FFPROBE_SERVICE_ID
// and AUTO_SUBTITLES_SERVICE_ID treatment).
//
// Contract source: get-service-schema for `eyevinn-function-scenes`.
// create-service-instance config: required `name` (string) ONLY — it is a
// serverless media function. NOTE: get-service-schema exposes ONLY this
// provisioning config, NOT the runtime endpoint's request/response wire shape.
// That runtime shape was confirmed separately (#797) from the upstream service
// source `Eyevinn/function-scenes` @ 492a18f2 (`api.json` + `index.js`): an async
// job API — POST /api/v1 `{medialocator}` -> `{thumbnails,status}`, then poll.
// See docs/investigations/797-function-scenes-runtime-contract.md. The (still
// non-conforming) call is isolated in pipeline/osc-scene-detect.ts behind the
// injected SceneDetector interface, pending the #798 fix.
export const SCENE_DETECT_SERVICE_ID = 'eyevinn-function-scenes' as const;

// Teardown order is the reverse of provision order: consumers are removed
// before the producers they depend on (packager -> queue -> database ->
// storage). This avoids tearing a producer out from under a still-running
// consumer.
//
// The on-demand Encore packager (PACKAGER_SERVICE_ID) is provisioned LAZILY and
// so is deliberately absent from STACK_SERVICES (issue #243) — but it MUST still
// be torn down on deprovision (issue #246), and BEFORE the shared Valkey queue
// and storage it consumes. It has no corresponding provision-time entry, so we
// prepend it here as a teardown-only consumer at the head of the order rather
// than adding it to STACK_SERVICES (which would re-provision it eagerly and make
// stack-readiness demand a packager instance). Teardown is idempotent — a stack
// that never ran packaging has no packager instance, and teardownService reports
// that serviceId as not_found (a success), so this is safe whether or not
// packaging ever executed. role 'packaging' matches the pre-#243 provision entry.
const TEARDOWN_ONLY_PACKAGER: StackService = {
  serviceId: PACKAGER_SERVICE_ID,
  role: PACKAGER_TEARDOWN_ROLE
};

export const TEARDOWN_ORDER: readonly StackService[] = [
  TEARDOWN_ONLY_PACKAGER,
  ...[...STACK_SERVICES].reverse()
];
