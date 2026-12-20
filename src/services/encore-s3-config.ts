// Resolve the object-store (MinIO) coordinates each spawned Encore instance is
// configured with, from the provisioned stack's own config.
//
// This is the seam issue #804's symptom surfaced at. The scaler passes the
// returned config into the Encore instance-create body as `s3Endpoint` /
// `s3AccessKeyId` / `s3SecretAccessKey` / `s3Region`
// (src/encore-scaler/instance-pool.ts:368-372), and those fields are set ONLY
// when a config is present. A transcode job's input is an `s3://<bucket>/<key>`
// URI (src/pipeline/transcode.ts:120) with no host in it, so an Encore instance
// spawned WITHOUT `s3Endpoint` resolves that URI against the public AWS S3
// endpoint instead of the stack's own object store and fails with a 404 that
// names nothing.
//
// Pre-#804, provision.ts wrote the stack config under a DERIVED namespace while
// this read used the constant, so on any deployment where those differed the
// read missed, this resolver returned undefined, and the miss was invisible
// until a transcode 404'd. Two things fix that:
//   1. the namespace is now the constant STACK_CONFIG_NAMESPACE on both sides
//      (issue #804), so the read key equals the write key by construction;
//   2. this resolver FAILS LOUD — it throws rather than returning undefined
//      when no endpoint is resolvable and there is no static env-var fallback,
//      so a config miss surfaces as a failed transcode submission that names
//      the cause instead of an unexplained 404 from the transcoder.
//
// ORDERING INVARIANT — read this before wiring resolveEncoreS3Config onto a
// NEW call path.
//
// This resolver reads paramStore.loadStackConfig(STACK_CONFIG_NAMESPACE, …)
// DIRECTLY. It deliberately does NOT go through the #804 migration helpers
// (WorkspaceStackResolver.loadStackConfigWithMigration /
// listStackNamesWithMigration, src/services/workspace-stack.ts), which adopt a
// pre-#804 stack config written under a derived namespace and rewrite it under
// the constant.
//
// That is safe TODAY only because of an ordering invariant spanning three
// modules, not because of anything this module enforces:
//
//   1. main.ts resolves the stack's Valkey URL via resolveStackRedisUrl
//      (services/scaler-redis-url.ts), which goes through
//      WorkspaceStackResolver.resolveStackConfig() and therefore RUNS the
//      migration — rewriting any stale config under STACK_CONFIG_NAMESPACE.
//   2. Only if that resolves does main.ts call activateScaler(redisUrl), which
//      constructs the scaler registry that owns `resolveS3Config`.
//   3. resolveEncoreS3Config is reachable ONLY as that registry's
//      `resolveS3Config` callback, so by the time it runs, step 1 has already
//      migrated the key it reads.
//
// In other words: the scaler activation path migrates BEFORE this function is
// ever invoked, so a direct constant-namespace read cannot miss a config the
// migration would have found.
//
// If you call this from anywhere that is NOT downstream of scaler activation —
// a route handler, a CLI script, a sweep, a new background worker — that
// invariant no longer holds, and on a not-yet-migrated deployment this read
// will MISS and now THROW (fail-loud, below) instead of silently degrading.
// In that case, resolve through the migration helpers first, or take a
// resolver-backed read path rather than paramStore directly.
//
// Contract sources verified (per CLAUDE.md rule 7):
//   - ParamStore.loadStackConfig(workspaceId, name): Promise<StackConfig |
//     undefined> and .listStackNames(workspaceId): Promise<string[]>
//     (src/services/param-store.ts:108-125).
//   - StackConfig.minioEndpoint: string (src/services/param-store.ts:52-95).
//   - EncoreS3Config = { endpoint, accessKeyId, secretAccessKey, region? }
//     (src/encore-scaler/types.ts:24-29).
//   - StackConfig.objectStoreAccessKeyId?: string and
//     resolveObjectStoreCredential({ storedAccessKeyId, seed,
//     legacySecretAccessKey }): ObjectStoreCredential (issue #1094,
//     src/services/param-store.ts and src/services/object-store-credentials.ts).
//   - WorkspaceEncoreScalerRegistry option
//     `resolveS3Config?: (stackKey: string) => Promise<EncoreS3Config |
//     undefined>`, whose undefined result means "use the static s3Config"
//     (src/encore-scaler/workspace-registry.ts:88, :206-209, :328-330).
//   - Per-stack object-store serviceId (issue #1404):
//     `requireObjectStoreServiceId(stack: ObjectStoreServiceIdRecord |
//     undefined): ObjectStoreServiceId` — the VALIDATED read path, which throws
//     `UnknownRecordedObjectStoreServiceIdError` on a recorded id this build
//     does not know and resolves an absent record to
//     `LEGACY_OBJECT_STORE_SERVICE_ID = 'minio-minio'`
//     (src/services/object-store-service-id.ts:248-256, :89). Structurally
//     satisfied by `StackConfig` via `ObjectStoreServiceIdRecord = {
//     objectStoreServiceId?: string }` (:174-176), which is the field
//     routes/provision.ts records per stack (param-store.ts).

import { STACK_CONFIG_NAMESPACE } from './workspace-stack.js';
import { DEPLOYMENT_CONTEXT } from '../auth/workspace.js';
import {
  LEGACY_OBJECT_STORE_SERVICE_ID,
  requireObjectStoreServiceId,
  type ObjectStoreServiceId
} from './object-store-service-id.js';
import { resolveObjectStoreCredential } from './object-store-credentials.js';
import {
  logObjectStoreClient,
  objectStoreEndpointHost,
  ObjectStoreStackMismatchError
} from './object-store-stack-identity.js';
import type { ParamStore, StackConfig } from './param-store.js';
import type { EncoreS3Config } from '../encore-scaler/types.js';

export type EncoreS3ConfigLogger = {
  error: (obj: unknown, msg?: string) => void;
  // Construction log for the object-store config handed to a spawned
  // transcoder (issue #1093): stack id + endpoint host only, never the secret.
  // OPTIONAL so every existing caller/test that wired an error-only logger
  // keeps type-checking; `logObjectStoreClient` no-ops when it is absent.
  info?: (obj: unknown, msg?: string) => void;
};

export type ResolveEncoreS3ConfigDeps = {
  paramStore: ParamStore | undefined;
  // LEGACY, deployment-wide object-store secret for the spawned instances
  // (ENCORE_S3_SECRET_KEY / MINIO_SECRET_KEY / MINIO_ROOT_PASSWORD). Used for a
  // stack provisioned BEFORE #1094 — one whose stored config carries no
  // `objectStoreAccessKeyId` — and for the static env-var override. Absent
  // together with `objectStoreCredentialSeed` means there are no credentials to
  // hand Encore at all.
  secretAccessKey: string | undefined;
  // Seed for the PER-STACK object-store credential (issue #1094;
  // MINIO_ROOT_PASSWORD). When the resolved stack's config carries an
  // `objectStoreAccessKeyId`, the credential handed to the spawned transcoder is
  // derived from that id and this seed — so a transcoder spawned for stack A
  // gets a key that only opens stack A's object store. Optional: without it (or
  // for a not-yet-migrated stack) the legacy pair above is used, byte-identical
  // to the pre-#1094 behaviour.
  objectStoreCredentialSeed?: string | undefined;
  // True when a complete static ENCORE_S3_ENDPOINT + secret pair was configured
  // (local dev / ops override). That is an intentional, complete configuration,
  // so this resolver defers to it by returning undefined rather than throwing.
  //
  // NOTE (issue #991): this governs ONLY the "nothing resolved, so defer"
  // decisions below. It deliberately does NOT gate `resolveEndpoint` — see
  // mapEndpointForTranscoder for why. When a stack endpoint DOES resolve, that
  // stack endpoint is what the transcoder gets, and the static value is not in
  // play on this path at all.
  staticFallbackConfigured: boolean;
  log: EncoreS3ConfigLogger;
  // Optional hook (issue #991) mapping the stack's PUBLIC object-store endpoint
  // to the endpoint the SPAWNED TRANSCODER should use — in production the
  // in-cluster Service address, so a long single-connection read of a large
  // source never crosses the platform ingress (services/
  // internal-minio-endpoint.ts). Contract: it must never throw and must return
  // the input unchanged whenever no better endpoint is usable, so this resolver's
  // behaviour without the hook and with an unusable in-cluster path are
  // identical. Only the endpoint handed to the transcoder changes: the STORED
  // stack config and every client-facing URL stay public (presigned uploads,
  // playback/delivery, API responses), because those are built from
  // StackConfig.minioEndpoint by the stack resolver, which this hook is not
  // wired into.
  //
  // The second argument is the stack's object-store INSTANCE NAME, taken from
  // `StackConfig.services` below. The resolver uses it to ask the platform for
  // the in-cluster address via `getInternalEndpoint`
  // (@osaas/client-core lib/core.d.ts:130-148) instead of inferring one; it is
  // optional because an older stored config may not carry it.
  //
  // The third argument (issue #1404) is the OBJECT-STORE SERVICE that stack was
  // provisioned on, resolved from the same stored config. An instance is only
  // addressable as (serviceId, name) and the in-cluster host sits in the
  // namespace named after the serviceId, so both the platform lookup and the
  // host derivation need it. Optional, and OMITTED for a stack on the legacy
  // store — which is the resolver's own default — so a legacy spawn makes the
  // exact call it made before #1404.
  resolveEndpoint?: (
    publicEndpoint: string,
    instanceName?: string,
    objectStoreServiceId?: string
  ) => Promise<string>;
};

// Apply the optional endpoint hook (issue #991) to the PUBLIC endpoint read from
// the stack config, and fail soft in every other case.
//
// GATED ON PROVENANCE, NOT ON `staticFallbackConfigured`. This function is only
// ever reached with an endpoint that came from `StackConfig.minioEndpoint` —
// i.e. from the stack config — so the hook always applies here. A static
// `ENCORE_S3_ENDPOINT` value cannot reach this function at all: when a complete
// static pair is configured AND no stack endpoint resolves, this resolver
// returns `undefined` and the registry uses its own `s3Config` built from the
// env vars verbatim (workspace-registry.ts:206-209, main.ts `s3Config`). The
// operator override is therefore honoured by a DIFFERENT code path that this
// hook is not wired into.
//
// The earlier `|| staticFallbackConfigured` gate confused those two things. It
// did not protect the static value (which never passes through here), and it
// silently disabled the #991 fix for any operator who had left
// `ENCORE_S3_ENDPOINT` set while actually being served from a provisioned
// stack: they lost the ingress fix AND their static value went unused. Gating
// on where the endpoint came from — which is unconditional at this call site —
// is the correct rule.
//
// The hook is contracted never to throw, but if a caller ever wires one that
// does, a spawn must not fail because of an optimisation: the throw is logged
// and the PUBLIC endpoint is used, which is exactly the pre-#991 behaviour.
async function mapEndpointForTranscoder(
  publicEndpoint: string,
  resolveEndpoint:
    | ((
        publicEndpoint: string,
        instanceName?: string,
        objectStoreServiceId?: string
      ) => Promise<string>)
    | undefined,
  instanceName: string | undefined,
  // The object-store service THIS STACK is on (issue #1404), already resolved
  // from its stored config by the caller below.
  objectStoreServiceId: ObjectStoreServiceId,
  log: EncoreS3ConfigLogger
): Promise<string> {
  if (!resolveEndpoint) return publicEndpoint;
  try {
    // Forward the per-stack serviceId only when it is NOT the legacy store.
    // The hook defaults an omitted id to the legacy namespace and the legacy
    // catalog entry (services/internal-minio-endpoint.ts), so for a legacy
    // stack the two calls are identical in effect — and omitting it keeps a
    // legacy spawn's call byte-for-byte what it was before #1404, which is what
    // that ticket requires of every minio-minio path.
    const mapped =
      objectStoreServiceId === LEGACY_OBJECT_STORE_SERVICE_ID
        ? await resolveEndpoint(publicEndpoint, instanceName)
        : await resolveEndpoint(publicEndpoint, instanceName, objectStoreServiceId);
    return mapped && mapped.length > 0 ? mapped : publicEndpoint;
  } catch (err) {
    log.error(
      { err, publicEndpoint },
      'encore-scaler: the in-cluster object-store endpoint resolver threw (it must not) — ' +
        'falling back to the public endpoint for this spawn'
    );
    return publicEndpoint;
  }
}

// `stackKey` is the EFFECTIVE stack identity the transcode request resolved to
// (issue #615), so it IS the stack name: load its config by name directly. Only
// when that exact stack has no stored config AND exactly one stack is
// provisioned (the fixed DEPLOYMENT_CONTEXT of a single-stack deployment, which
// is not itself a stack name) do we fall back to that stack. Any other miss now
// REFUSES with ObjectStoreStackMismatchError (issue #1093) instead of
// substituting the first-provisioned stack's credential — see the refusal block
// below for why that substitution is the mis-route that surfaces as NoSuchKey.
// TWO VIEWS OF THE SAME RESOLUTION (#1287 review).
//
// `resolveEncoreS3ConfigWithSecretRef` is the full result: the endpoint +
// credential, plus `secretAccessKeyRef` — the name of the OSC secret the
// PROVISIONING path already minted for that credential under serviceId
// 'encore'. The scaler spawn path needs the ref, because OSC service secrets
// are write-once with no update path (ADR-002-credential-storage.md:46,48,
// 155,174; @osaas/client-core 0.24.0 `saveSecret` is a bare POST, no PUT —
// lib/core.d.ts:154, lib/core.js:355-369), so the name must have exactly one
// writer and that writer is provisioning.
//
// `resolveEncoreS3Config` is the credential-only view: endpoint + access key id
// + secret, with no provisioning artefact attached. That is the contract its
// existing callers and tests resolve against, so it is kept as-is and the ref
// is additive on the spawn-path entry point.
export async function resolveEncoreS3Config(
  deps: ResolveEncoreS3ConfigDeps,
  stackKey: string
): Promise<EncoreS3Config | undefined> {
  const resolved = await resolveEncoreS3ConfigWithSecretRef(deps, stackKey);
  if (!resolved) return undefined;
  const { secretAccessKeyRef: _preMintedName, ...credentialOnly } = resolved;
  return credentialOnly;
}

export async function resolveEncoreS3ConfigWithSecretRef(
  deps: ResolveEncoreS3ConfigDeps,
  stackKey: string
): Promise<EncoreS3Config | undefined> {
  const {
    paramStore,
    secretAccessKey,
    objectStoreCredentialSeed,
    staticFallbackConfigured,
    log,
    resolveEndpoint
  } = deps;

  if (!secretAccessKey && !objectStoreCredentialSeed) {
    if (staticFallbackConfigured) return undefined;
    throw new Error(
      'encore-scaler: cannot resolve object-store credentials for transcoding — none of ENCORE_S3_SECRET_KEY, MINIO_SECRET_KEY or MINIO_ROOT_PASSWORD is set. ' +
        'Spawning a transcoder without them would resolve s3:// inputs against the wrong endpoint and fail with a 404.'
    );
  }
  if (!paramStore) {
    if (staticFallbackConfigured) return undefined;
    throw new Error(
      'encore-scaler: cannot resolve the object-store endpoint for transcoding — the parameter store is not configured and no ENCORE_S3_ENDPOINT is set.'
    );
  }

  let config: StackConfig | undefined;
  // The stack name the config was ACTUALLY loaded under (issue #1093). Equal to
  // `stackKey` on the direct hit; the first-provisioned name on the documented
  // fallback below. Logged on construction so "which stack is this transcoder
  // reading with" is answerable from logs alone — the fallback is legitimate for
  // a single-stack deployment keyed by DEPLOYMENT_CONTEXT, and indistinguishable
  // from a mis-route without it.
  let resolvedStackName: string | undefined;
  // Stack names provisioned under the constant namespace. Read ONLY when the
  // direct read missed (so the hit path costs no extra round trip), and used
  // both for the fallback itself and for the #1093 decision below about whether
  // that fallback is the documented single-stack case or a mis-route.
  let provisionedNames: string[] = [];
  try {
    config = await paramStore.loadStackConfig(STACK_CONFIG_NAMESPACE, stackKey);
    if (config) resolvedStackName = stackKey;
    if (!config) {
      provisionedNames = await paramStore.listStackNames(STACK_CONFIG_NAMESPACE);
      if (provisionedNames.length > 0) {
        config = await paramStore.loadStackConfig(STACK_CONFIG_NAMESPACE, provisionedNames[0]!);
        if (config) resolvedStackName = provisionedNames[0]!;
      }
    }
  } catch (err) {
    log.error(
      { err, stackKey, namespace: STACK_CONFIG_NAMESPACE },
      'encore-scaler: failed to read the stack config while resolving the object-store endpoint'
    );
    if (staticFallbackConfigured) return undefined;
    throw new Error(
      `encore-scaler: failed to read the stack config for "${stackKey}" while resolving the object-store endpoint: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  // THE #1093 REFUSAL. This is the seam where a transcode actually acquires the
  // credential it will read the source bytes with, and it does NOT go through
  // request.connections: the scaler calls this resolver with the routed stack
  // key (main.ts `resolveS3Config`), so a divergence here is invisible to every
  // check made at the route edge.
  //
  // The divergence is the first-provisioned fallback above. When
  // loadStackConfig(STACK_CONFIG_NAMESPACE, stackKey) misses — a config written
  // under a pre-#804 derived namespace and not yet migrated, a renamed or
  // deleted stack record, a parameter store restored from an older snapshot —
  // the fallback hands the spawned transcoder ANOTHER stack's endpoint and
  // credential. Every stack's source bucket carries the same literal name
  // (routes/provision.ts), so that read does not fail as "wrong stack": it
  // fails, minutes later and inside the transcoder, as a NoSuchKey naming
  // nothing. Logging it (below) made it diagnosable; it did not make it stop.
  //
  // The fallback is kept ONLY for the case it was introduced for: `stackKey` is
  // the fixed DEPLOYMENT_CONTEXT (auth/workspace.ts, the literal 'default'),
  // which is NOT a stack name. The submit path uses it when no stack identity
  // was resolved at all — no stack resolver wired, or a single-stack deployment
  // that names nothing (routes/assets.ts transcodeStackIdentity: `resolved ??
  // DEPLOYMENT_CONTEXT`). There is no stack to disagree with, so resolving to
  // the first provisioned stack is unchanged, documented behaviour.
  //
  // Any OTHER key is a stack identity the resolver believed in
  // (WorkspaceStackResolver.resolveStackName only ever returns a name it found
  // a config for, or undefined). If that exact stack's config then fails to
  // load here, we have a real stack whose credential we do not have, and
  // `names[0]` is an arbitrary pick among the others — exactly the mis-route
  // #1093 is about. That refuses, naming the expected (routed) and actual
  // (substituted) stack ids, BEFORE the #991 hook probes the wrong instance.
  //
  // Counting provisioned names cannot make this call: a stack whose config has
  // gone missing is also missing from `listStackNames`, so "two stacks, one
  // unreadable" and "one stack, keyed by the deployment context" look
  // identical from the list alone. The KEY is the discriminator, not the count.
  if (
    config &&
    resolvedStackName !== undefined &&
    resolvedStackName !== stackKey &&
    stackKey !== DEPLOYMENT_CONTEXT
  ) {
    const mismatch = {
      expectedStack: stackKey,
      actualStack: resolvedStackName,
      // Endpoint HOST only — `secretAccessKey` is never read here, and the
      // error type carries no credential field at all.
      actualEndpointHost: objectStoreEndpointHost(config.minioEndpoint)
    };
    log.error(
      {
        stackKey,
        namespace: STACK_CONFIG_NAMESPACE,
        expectedStack: mismatch.expectedStack,
        actualStack: mismatch.actualStack,
        actualEndpointHost: mismatch.actualEndpointHost,
        provisionedStackCount: provisionedNames.length
      },
      "encore-scaler: refusing to spawn a transcoder with another stack's object-store credential (issue #1093)"
    );
    // A complete static ENCORE_S3_ENDPOINT + secret pair is a single global
    // object store deliberately configured by the operator — there is no
    // per-stack routing to violate — so defer to it exactly as every other
    // unresolvable branch in this function does, rather than failing a working
    // local/ops deployment. The error line above still records the miss.
    if (staticFallbackConfigured) return undefined;
    throw new ObjectStoreStackMismatchError(
      mismatch,
      `encore-scaler: no object-store config is stored for stack "${stackKey}" under namespace "${STACK_CONFIG_NAMESPACE}", ` +
        `so spawning a transcoder would silently substitute stack "${resolvedStackName}"'s credential`
    );
  }

  if (config?.minioEndpoint) {
    // The OBJECT-STORE SERVICE this stack was provisioned on (issue #1404),
    // from the stack's own record rather than a deployment-wide constant. Read
    // through the VALIDATED path because everything below ADDRESSES that store:
    // it selects the `services[]` entry the instance name comes from, the
    // catalog entry the platform lookup asks about, and the namespace the
    // in-cluster host is derived in. A record naming a store this build does not
    // know must therefore fail here, where the cause is visible, rather than
    // reach OSC as an unrecognised catalog key — the same reason every other
    // unresolvable condition in this function fails loud.
    //
    // A stack with no recorded serviceId (every stack provisioned before #1403)
    // resolves to the legacy id, so this is byte-identical to the constant it
    // replaces for all of them. Deferring to a complete static pair mirrors the
    // branches above: an operator-configured global object store has no
    // per-stack routing to get wrong.
    let objectStoreServiceId: ObjectStoreServiceId;
    try {
      objectStoreServiceId = requireObjectStoreServiceId(config);
    } catch (err) {
      log.error(
        { err, stackKey, resolvedStack: resolvedStackName, namespace: STACK_CONFIG_NAMESPACE },
        'encore-scaler: the stack records an object-store service id this build does not know (issue #1404)'
      );
      if (staticFallbackConfigured) return undefined;
      throw err;
    }

    // The object-store instance name, for the platform's `getInternalEndpoint`
    // lookup (issue #991). Read from the config already loaded above, so this
    // costs no extra parameter-store round trip. Matched on the stack's OWN
    // object-store serviceId (#1404), so a stack whose `services[]` carries
    // entries for more than one object-store service — a deployment mid-migration
    // — still selects the instance of the service that stack actually runs on.
    // Absent on a stack config old enough to carry no `services[]` entry for the
    // object store, in which case the resolver falls back to deriving the
    // address from the public endpoint.
    const objectStoreInstanceName = config.services?.find(
      (s) => s.serviceId === objectStoreServiceId
    )?.instanceName;

    // Resolve the CREDENTIAL alongside the endpoint, from the SAME stack config
    // (issue #1094). A stack that carries a per-stack access key id hands the
    // spawned transcoder that key and its derived secret; a stack provisioned
    // before #1094 falls back to the legacy deployment-wide `admin` + secret
    // pair, exactly as before. The secret is returned to the scaler (which puts
    // it in the Encore create body, instance-pool.ts:618-622) and is never
    // logged here — note that every log line in this module carries only the
    // endpoint, stack key and namespace.
    const credential = resolveObjectStoreCredential({
      storedAccessKeyId: config.objectStoreAccessKeyId,
      seed: objectStoreCredentialSeed,
      legacySecretAccessKey: secretAccessKey
    });

    // Refuse on an EMPTY resolved secret (issue #1094 review, non-blocking
    // finding). The guard at the top of this function accepts a deployment that
    // has a seed but no legacy secret; a pre-#1094 stack read under that
    // configuration resolves to the legacy `admin` id with an empty secret
    // (object-store-credentials.ts returns `legacySecretAccessKey ?? ''`), and
    // spawning a transcoder with it fails every S3 call with a 403 that looks
    // like a missing object. Fail here, where the cause is still visible,
    // instead of relying on the main.ts env fallback chain to keep this
    // unreachable.
    if (!credential.secretAccessKey) {
      if (staticFallbackConfigured) return undefined;
      throw new Error(
        `encore-scaler: resolved an EMPTY object-store secret for stack "${resolvedStackName}" — ` +
          'the stack carries no per-stack object-store access key id and no ENCORE_S3_SECRET_KEY, MINIO_SECRET_KEY or MINIO_ROOT_PASSWORD is set as the legacy credential. ' +
          'Refusing to spawn a transcoder whose every object-store call would fail authorization.'
      );
    }

    const endpoint = await mapEndpointForTranscoder(
      config.minioEndpoint,
      resolveEndpoint,
      objectStoreInstanceName,
      objectStoreServiceId,
      log
    );

    // Construction log for the transcoder's object-store client (issue #1093).
    // `endpointHost` is the host of the endpoint the TRANSCODER will use, which
    // is the in-cluster address when the #991 hook mapped it — so this line is
    // also how an operator tells the mapped and public paths apart. Stack id +
    // host only: the resolved `secretAccessKey` is never logged.
    logObjectStoreClient(log, {
      source: 'transcoder-config',
      stackName: resolvedStackName,
      endpoint,
      requestedStackName: stackKey
    });

    // #1287 review: hand the scaler the NAME of the OSC secret the provisioning
    // path already minted for this stack, instead of letting the scaler write
    // that same deterministic name itself. OSC service secrets are write-once
    // with no update path and no read-back (ADR-002-credential-storage.md:46,48
    // "Service secrets are write-once, never-read-back" and :155,174 "Rotation =
    // new secret name + reprovision. There is no in-place secret update."), and
    // `saveSecret` in the pinned SDK is a bare POST that rejects on any non-2xx
    // (@osaas/client-core lib/core.d.ts:154, lib/core.js:355-369) — there is no
    // PUT counterpart to upsert with.
    //
    // ONLY for the per-stack credential: `resolveObjectStoreCredential` returns
    // the stored access key id on that branch and the legacy deployment-wide id
    // otherwise (object-store-credentials.ts resolveObjectStoreCredential), and
    // provisioning mints the object-store secret under exactly the same
    // condition (`objectStorePlan.perStack`). A pre-#1094 stack on the legacy
    // credential gets no ref, so the scaler keeps writing its own secret.
    //
    // The name mirrors provision.ts's `secretRef` convention verbatim:
    // `${stackName}.${rolePurpose}.s3secretaccesskey`, with rolePurpose
    // `objectstore` (provision.ts OBJECT_STORE) and the `.s3secretaccesskey`
    // suffix from encoreCredentialMapping
    // (src/services/external-storage-credentials.ts). It is keyed on
    // `resolvedStackName` — the stack the config was actually loaded under —
    // because that is the stack whose provision run minted the secret.
    const storedAccessKeyId = config.objectStoreAccessKeyId?.trim();
    const secretAccessKeyRef =
      storedAccessKeyId &&
      storedAccessKeyId.length > 0 &&
      credential.accessKeyId === storedAccessKeyId &&
      resolvedStackName
        ? `${resolvedStackName}.objectstore.s3secretaccesskey`
        : undefined;

    return {
      endpoint,
      accessKeyId: credential.accessKeyId,
      secretAccessKey: credential.secretAccessKey,
      ...(secretAccessKeyRef ? { secretAccessKeyRef } : {})
    };
  }

  if (staticFallbackConfigured) return undefined;
  log.error(
    { stackKey, namespace: STACK_CONFIG_NAMESPACE },
    'encore-scaler: no object-store endpoint resolvable for this stack'
  );
  throw new Error(
    `encore-scaler: no object-store endpoint resolvable for stack "${stackKey}" under namespace "${STACK_CONFIG_NAMESPACE}" ` +
      '(no provisioned stack config, or the stored config carries no endpoint), and no ENCORE_S3_ENDPOINT fallback is set. ' +
      'Refusing to spawn a transcoder that would resolve s3:// inputs against the wrong endpoint.'
  );
}
