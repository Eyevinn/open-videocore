// Per-stack object-store service identity: the recorded serviceId, the
// deployment-wide default for NEW stacks, and the resolver every consumer reads
// through (issue #1403, part of #1401).
//
// WHY THIS EXISTS
//
// Until now the object store was a single compile-time constant
// (`OBJECT_STORE_SERVICE_ID` in services/stack.ts). Every path that needed the
// object store's serviceId — the provision call, the deprovision ordering, the
// in-cluster endpoint lookup (#991), the Encore S3 wiring — read that one
// literal, so a deployment could only ever have one kind of object store, and a
// stack carried no record of which one it was actually built on.
//
// #1401 introduces a SECOND object-store service, so the serviceId becomes a
// per-stack property rather than a deployment constant. This module owns the
// three pieces that makes possible:
//
//   1. The closed set of accepted ids (OBJECT_STORE_SERVICE_IDS).
//   2. The deployment default for NEW stacks, read from the environment and
//      VALIDATED AT STARTUP (resolveDefaultObjectStoreServiceId) — an unknown
//      value aborts boot with a message naming the variable, the bad value and
//      the accepted set, rather than failing later as an opaque OSC 404 on a
//      serviceId that does not exist in the catalog.
//   3. The read path that turns "a stack" into "the serviceId its object store
//      runs as", in two forms: resolveObjectStoreServiceId (never rewrites a
//      stored id) and requireObjectStoreServiceId (the same answer, VALIDATED
//      against the accepted set, throwing on a record this build does not know
//      — the use-site equivalent of the startup refusal).
//
// WHERE PER-STACK CONFIG IS PERSISTED (the "Unverified" question in #1403)
//
// In the stack's `StackConfig` record in the OSC parameter store — the same
// place every other per-stack, non-secret coordinate already lives
// (src/services/param-store.ts `StackConfig`, written by routes/provision.ts
// through persistStackConfig, read back by loadStackConfig and by
// WorkspaceStackResolver). There is no other per-stack store: services/stack.ts
// documents that "a stack has no separately persisted state", and the resolver,
// deprovision, readiness and listing paths all derive a stack from exactly that
// one record. So the object-store serviceId is recorded as the new OPTIONAL
// `StackConfig.objectStoreServiceId` field, next to the per-stack
// `objectStoreAccessKeyId` (#1094) that describes the same instance.
//
// Optional, not required, for the reason every other StackConfig field added
// after #31 is optional: stacks provisioned before this field existed have no
// value and MUST still load. Absence is not "unknown" — it means the stack was
// built when there was only one object store, so it resolves to the legacy id.
// That is exactly what resolveObjectStoreServiceId does.
//
// THE DEFAULT IS NOT THE FALLBACK. Two different values, deliberately:
//   - resolveObjectStoreServiceId falls back to LEGACY_OBJECT_STORE_SERVICE_ID
//     for a stack with NO record. This is a statement of historical fact about
//     an existing stack and must never follow the deployment's configured
//     default — re-pointing a live stack's object store at a different service
//     because an operator changed an env var would be a data-plane mis-route of
//     exactly the kind #1093 exists to prevent.
//   - resolveDefaultObjectStoreServiceId supplies the id for a stack being
//     CREATED now, where there is no fact to preserve.
//
// NAMESPACE / HOST MAPPING IS DEFERRED. On the platform an instance's
// Kubernetes namespace is named after its serviceId, which is what makes
// OBJECT_STORE_NAMESPACE (services/internal-minio-endpoint.ts) a plain alias of
// the legacy serviceId. The equivalent namespace/host mapping and the
// create-instance body for `pgsty-silo` are NOT written here and NOT guessed:
// they need live catalog introspection (get-service-schema) and depend on
// Eyevinn/agent-team-osc-dev#643, which is not merged. This module therefore
// only ACCEPTS the id as a configured/recorded value and hands it back; the
// provision path still creates the legacy service. Wiring the configured
// default into the create call belongs to the consumer tickets under #1401.

// The object-store services a stack may be built on.
//
//   'minio-minio' — the S3-compatible object store every stack has used to
//                   date. The default, and the fallback for an unrecorded
//                   stack.
//   'pgsty-silo'  — the second object store introduced by #1401. Accepted as a
//                   configured and recorded value; its provisioning mapping is
//                   deferred (see the header note).
//
// A closed set, because an unknown serviceId is not a usable object store: OSC
// resolves instances by serviceId, so a typo is a 404 at provision time on the
// first stack an operator creates, long after boot.
export const OBJECT_STORE_SERVICE_IDS = ['minio-minio', 'pgsty-silo'] as const;

export type ObjectStoreServiceId = (typeof OBJECT_STORE_SERVICE_IDS)[number];

// The object store every stack was built on before #1401, and therefore:
//   - the value resolveObjectStoreServiceId returns for a stack with no record,
//   - the default for new stacks when the environment says nothing.
export const LEGACY_OBJECT_STORE_SERVICE_ID = 'minio-minio' as const;

// The environment variable carrying the default object-store serviceId for NEW
// stacks. Exported so the boot site, the error message and the tests all name
// the same string (12-factor: every service choice is an env var).
export const DEFAULT_OBJECT_STORE_SERVICE_ID_ENV =
  'DEFAULT_OBJECT_STORE_SERVICE_ID';

// Narrow an arbitrary string to an accepted object-store serviceId.
export function isObjectStoreServiceId(
  value: string | undefined
): value is ObjectStoreServiceId {
  return (OBJECT_STORE_SERVICE_IDS as readonly string[]).includes(
    value as string
  );
}

// Thrown when the configured default is not an accepted object-store serviceId.
// A distinct class so a boot sequence can tell a configuration refusal from an
// infrastructure failure; the message carries everything an operator needs.
export class UnknownObjectStoreServiceIdError extends Error {
  readonly value: string;
  constructor(value: string) {
    super(
      `${DEFAULT_OBJECT_STORE_SERVICE_ID_ENV}="${value}" is not a known object-store service id. ` +
        `Accepted values: ${OBJECT_STORE_SERVICE_IDS.join(', ')} ` +
        `(default: ${LEGACY_OBJECT_STORE_SERVICE_ID}).`
    );
    this.name = 'UnknownObjectStoreServiceIdError';
    this.value = value;
  }
}

// The object-store serviceId NEW stacks are created with, from the environment.
//
// Unset, empty or whitespace-only resolves to LEGACY_OBJECT_STORE_SERVICE_ID,
// so every existing deployment keeps provisioning exactly what it does today
// with no configuration change. Any other unrecognised value THROWS: called
// from module scope in main.ts, that refuses startup with the message above
// instead of letting a mistyped serviceId reach the OSC catalog.
//
// The value is trimmed and compared case-sensitively — OSC serviceIds are
// lower-case identifiers, and silently accepting a different casing would hide
// a typo in a value that is used verbatim as a catalog key.
export function resolveDefaultObjectStoreServiceId(
  env: Record<string, string | undefined> = process.env
): ObjectStoreServiceId {
  const raw = env[DEFAULT_OBJECT_STORE_SERVICE_ID_ENV];
  if (raw === undefined) return LEGACY_OBJECT_STORE_SERVICE_ID;
  const value = raw.trim();
  if (value === '') return LEGACY_OBJECT_STORE_SERVICE_ID;
  if (!isObjectStoreServiceId(value)) {
    throw new UnknownObjectStoreServiceIdError(value);
  }
  return value;
}

// The rule tying the CONFIGURED default to what a provision run can actually
// create (review finding 1 on PR #1407). A stack's record and the instance a
// run created are one fact: the write side may record the configured id, but
// only if that is the service it builds. Returns the refusal message when the
// two disagree, or undefined when they agree (the normal case).
//
// Separate from the route so it is directly testable and so the message names
// both ids in one place. The refusal is PER PROVISION, not at startup: #1403
// requires an accepted-but-not-yet-provisionable id to pass startup validation,
// so the failure has to land where the discrepancy actually matters.
export function objectStoreProvisionRefusal(
  configured: string,
  provisionable: string
): string | undefined {
  if (configured === provisionable) return undefined;
  return (
    `${DEFAULT_OBJECT_STORE_SERVICE_ID_ENV}="${configured}" ` +
    `cannot be provisioned by this build, which creates "${provisionable}". ` +
    `Provisioning on it lands with the consumer tickets under #1401; ` +
    `unset the variable (or set it to "${provisionable}") to provision now.`
  );
}

// The minimum a caller must know about a stack to resolve its object store: the
// optional recorded serviceId. Structurally satisfied by `StackConfig`
// (services/param-store.ts) without importing it, so this module stays free of
// the param-store/DRM import graph and can be read from anywhere — including
// services/stack.ts, which param-store's consumers import.
export type ObjectStoreServiceIdRecord = {
  objectStoreServiceId?: string;
};

// The object-store serviceId for a stack: its recorded value, or the legacy id
// when the stack has no record (undefined stack, absent field, or a stack
// written before #1403 existed).
//
// A recorded value is returned AS GIVEN, including one outside
// OBJECT_STORE_SERVICE_IDS. The write side is the gate — the configured default
// is validated at startup and the record is only ever written from a validated
// value — and a read path that silently rewrote a stored id to the legacy one
// would point a live stack at the wrong object store, which is precisely the
// silent mis-route ADR-027 / #1093 forbid. A stack recorded with an id this
// build does not recognise must fail loudly where it is USED
// (requireObjectStoreServiceId below), not be quietly re-pointed here.
//
// TYPED OVERLOAD for the no-stack call (review finding 3): called with a literal
// `undefined` — the STACK_SERVICES case, where there is no stack yet — the
// result is statically the legacy id, so `STACK_SERVICES[n].serviceId` keeps the
// narrow `'minio-minio'` literal type it had as an inline constant instead of
// widening to `string`. Every other caller passes a stack record and gets
// `string`, because a record written by an older or newer build can hold
// anything.
export function resolveObjectStoreServiceId(
  stack: undefined
): typeof LEGACY_OBJECT_STORE_SERVICE_ID;
export function resolveObjectStoreServiceId(
  stack: ObjectStoreServiceIdRecord | undefined
): string;
export function resolveObjectStoreServiceId(
  stack: ObjectStoreServiceIdRecord | undefined
): string {
  const recorded = stack?.objectStoreServiceId;
  if (recorded === undefined || recorded.trim() === '') {
    return LEGACY_OBJECT_STORE_SERVICE_ID;
  }
  return recorded;
}

// Thrown when a STACK RECORD carries an object-store serviceId this build does
// not know. Distinct from UnknownObjectStoreServiceIdError (a configuration
// refusal at startup) because the operator action differs: the configured value
// is a typo to fix, whereas a recorded value came from a build that knew an id
// this one does not — the deployment was rolled back, or the record was edited
// out of band. Both carry the offending value and the accepted set.
export class UnknownRecordedObjectStoreServiceIdError extends Error {
  readonly value: string;
  constructor(value: string) {
    super(
      `stack records objectStoreServiceId="${value}", which is not a known object-store service id. ` +
        `Accepted values: ${OBJECT_STORE_SERVICE_IDS.join(', ')}. ` +
        `Refusing to use it: re-pointing the stack at ${LEGACY_OBJECT_STORE_SERVICE_ID} instead would address a different object store than the one this stack was provisioned on.`
    );
    this.name = 'UnknownRecordedObjectStoreServiceIdError';
    this.value = value;
  }
}

// The fail-loud read path (review finding 4): the stack's object-store
// serviceId, VALIDATED against the accepted set, or a throw.
//
// resolveObjectStoreServiceId above is deliberately lenient — it never rewrites
// a stored id — but "never rewritten" must not mean "silently handed to the OSC
// catalog as a key nobody recognises". A consumer that is about to ADDRESS the
// object store (look up its in-cluster endpoint, create an instance, tear one
// down) calls this instead, so an unrecognised record fails with a named error
// at the point of use, exactly as an unrecognised configured default fails at
// startup, rather than surfacing as an opaque 404.
//
// Absence still resolves to the legacy id (a stack provisioned before #1403 is
// a valid, known stack), so this is a strict superset of the resolver's
// contract. The narrowed return type is the point: callers get
// `ObjectStoreServiceId`, not `string`, and so cannot forget the check.
export function requireObjectStoreServiceId(
  stack: ObjectStoreServiceIdRecord | undefined
): ObjectStoreServiceId {
  const resolved = resolveObjectStoreServiceId(stack);
  if (!isObjectStoreServiceId(resolved)) {
    throw new UnknownRecordedObjectStoreServiceIdError(resolved);
  }
  return resolved;
}
