// The READ paths address each stack's OWN object-store service (issue #1404,
// part of #1401).
//
// #1403/#1407 made the object-store serviceId a per-stack record and gave it a
// resolver; the constant stayed in place for every reader. #1404 is the read
// side: the two modules that turn "a stack" into "an object-store address" —
//   - services/internal-minio-endpoint.ts, which derives the in-cluster host and
//     asks the platform for the instance's internal endpoint, and
//   - services/encore-s3-config.ts, which picks the stack's object-store
//     instance out of `services[]` and hands the endpoint to a spawned
//     transcoder
// — now read `StackConfig.objectStoreServiceId` through the resolver instead of
// the deployment-wide constant.
//
// Acceptance, per the ticket, per module:
//   1. A stack on the legacy object store behaves EXACTLY as before — same
//      derived host, same namespace, and the same CALL SHAPE at both seams, so
//      "unchanged" is asserted and not just assumed.
//   2. A stack recorded on the second object store resolves that service's id,
//      namespace and in-cluster host, and nothing of the legacy one.
//   3. The two are never confused: a host belonging to one service is not
//      rewritten into the other's namespace, and the platform-lookup cache
//      cannot serve a stack on one service an answer fetched for the other.
//
// Contract sources verified before writing (CLAUDE.md rule 7):
//   - `resolveObjectStoreServiceId(stack: ObjectStoreServiceIdRecord |
//     undefined): string` with the typed no-stack overload returning
//     `typeof LEGACY_OBJECT_STORE_SERVICE_ID`,
//     `requireObjectStoreServiceId(stack): ObjectStoreServiceId`,
//     `UnknownRecordedObjectStoreServiceIdError`,
//     `OBJECT_STORE_SERVICE_IDS = ['minio-minio', 'pgsty-silo']` and
//     `LEGACY_OBJECT_STORE_SERVICE_ID = 'minio-minio'` —
//     src/services/object-store-service-id.ts:82-89, :174-212, :220-256.
//   - `ObjectStoreServiceIdRecord = { objectStoreServiceId?: string }`
//     (:174-176), structurally satisfied by `StackConfig.objectStoreServiceId?:
//     string` (src/services/param-store.ts) — the field routes/provision.ts
//     records per stack.
//   - `deriveInternalEndpoint(publicEndpoint: string, port?: number,
//     objectStoreServiceId?: string): InternalEndpointDerivation`,
//     `objectStoreNamespaceFor(objectStoreServiceId?: string): string`,
//     `InternalEndpointLookup = (instanceName: string, objectStoreServiceId?:
//     string) => Promise<InternalEndpointInfo | undefined>`,
//     `EncoreEndpointResolver = (publicEndpoint: string, instanceName?: string,
//     objectStoreServiceId?: string) => Promise<string>` and
//     `DEFAULT_INTERNAL_PORT = 8080`
//     (src/services/internal-minio-endpoint.ts).
//   - `getInternalEndpoint(context, serviceId, name, token):
//     Promise<InternalEndpointInfo>` and `InternalEndpointInfo = { serviceDns,
//     ports, publicAccess }` — node_modules/@osaas/client-core
//     lib/core.d.ts:130-148 (0.24.0); `Context.getServiceAccessToken(serviceId):
//     Promise<string>` (lib/context.d.ts:25).
//   - `resolveEncoreS3Config(deps: ResolveEncoreS3ConfigDeps, stackKey: string):
//     Promise<EncoreS3Config | undefined>` with `resolveEndpoint?:
//     (publicEndpoint, instanceName?, objectStoreServiceId?) => Promise<string>`
//     (src/services/encore-s3-config.ts).
//   - `ParamStore.loadStackConfig(workspaceId, name)` / `.listStackNames(
//     workspaceId)` and `STACK_CONFIG_NAMESPACE`
//     (src/services/param-store.ts:108-125, src/services/workspace-stack.ts).
//
// NOT asserted here, deliberately: anything service-SPECIFIC about the second
// object store beyond its id and the namespace rule. Its create-instance body
// and its liveness path are still unverified against the live catalog (see the
// header of object-store-service-id.ts, and the engagement's OSC friction log
// `incoming-1404-second-object-store-catalog-shape.md` for why a per-service
// in-cluster port and health path cannot be read from the catalog at all), and
// provisioning it is still refused per request. These tests cover the READ path
// a stack recorded on it takes.

import { describe, it, expect, vi } from 'vitest';

import {
  DEFAULT_INTERNAL_PORT,
  OBJECT_STORE_NAMESPACE,
  deriveInternalEndpoint,
  makeInternalEndpointResolver,
  makeOscInternalEndpointLookup,
  objectStoreNamespaceFor,
  type GetInternalEndpointFn
} from './internal-minio-endpoint.js';
import {
  LEGACY_OBJECT_STORE_SERVICE_ID,
  OBJECT_STORE_SERVICE_IDS,
  UnknownRecordedObjectStoreServiceIdError,
  resolveObjectStoreServiceId
} from './object-store-service-id.js';
import { resolveEncoreS3Config } from './encore-s3-config.js';
import { STACK_CONFIG_NAMESPACE } from './workspace-stack.js';
import type { ParamStore, StackConfig } from './param-store.js';

// The second object store (#1401). Taken from the closed accepted set rather
// than retyped, so this file cannot drift from the resolver's own contract.
const SECOND_OBJECT_STORE_SERVICE_ID = OBJECT_STORE_SERVICE_IDS[1];

const STACK_NAME = 'mediastack';
const SECRET = 'object-store-root-password';

// Public hosts: `<instance>.<serviceId>.auto.<env>.osaas.io`, i.e. the first two
// labels are `<service>.<namespace>` for the service the instance belongs to.
const LEGACY_PUBLIC = `https://tenant-${STACK_NAME}.${LEGACY_OBJECT_STORE_SERVICE_ID}.auto.prod-se.osaas.io`;
const SECOND_PUBLIC = `https://tenant-${STACK_NAME}.${SECOND_OBJECT_STORE_SERVICE_ID}.auto.prod-se.osaas.io`;
const LEGACY_INTERNAL = `http://tenant-${STACK_NAME}.${LEGACY_OBJECT_STORE_SERVICE_ID}.svc.cluster.local:${DEFAULT_INTERNAL_PORT}`;
const SECOND_INTERNAL = `http://tenant-${STACK_NAME}.${SECOND_OBJECT_STORE_SERVICE_ID}.svc.cluster.local:${DEFAULT_INTERNAL_PORT}`;

function makeLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function makeStackConfig(overrides: Partial<StackConfig> = {}): StackConfig {
  return {
    status: 'ready',
    minioEndpoint: LEGACY_PUBLIC,
    couchdbUrl: 'https://tenant-mediastack.couchdb.auto.prod-se.osaas.io',
    redisUrl: 'redis://tenant-mediastack.valkey-io-valkey.svc.cluster.local:6379',
    sourceBucket: 'openvideocore-source',
    packagedBucket: 'openvideocore-packaged',
    services: [],
    ...overrides
  };
}

// In-memory ParamStore matching the real interface
// (src/services/param-store.ts:108-125).
function makeParamStore(config: StackConfig | undefined, name = STACK_NAME): ParamStore {
  const store = new Map<string, StackConfig>();
  if (config) store.set(`${STACK_CONFIG_NAMESPACE}/${name}`, config);
  return {
    storeStackConfig: async (ws, n, c) => {
      store.set(`${ws}/${n}`, c);
    },
    loadStackConfig: async (ws, n) => store.get(`${ws}/${n}`),
    deleteStackConfig: async (ws, n) => {
      store.delete(`${ws}/${n}`);
    },
    listStackNames: async (ws) =>
      [...store.keys()].filter((k) => k.startsWith(`${ws}/`)).map((k) => k.slice(ws.length + 1))
  };
}

describe('objectStoreNamespaceFor (#1404)', () => {
  it('defaults to the legacy namespace, which is the pre-#1404 constant', () => {
    expect(objectStoreNamespaceFor()).toBe(LEGACY_OBJECT_STORE_SERVICE_ID);
    expect(objectStoreNamespaceFor()).toBe(OBJECT_STORE_NAMESPACE);
    expect(objectStoreNamespaceFor(undefined)).toBe(OBJECT_STORE_NAMESPACE);
  });

  it("is the stack's own serviceId — an instance's namespace is named after its service", () => {
    for (const id of OBJECT_STORE_SERVICE_IDS) {
      expect(objectStoreNamespaceFor(id)).toBe(id);
    }
  });

  it('agrees with the resolver for a stack with no record', () => {
    expect(objectStoreNamespaceFor(resolveObjectStoreServiceId(undefined))).toBe(
      OBJECT_STORE_NAMESPACE
    );
  });
});

describe('deriveInternalEndpoint — per-stack namespace (#1404)', () => {
  it('UNCHANGED: a legacy stack derives exactly the host it did before', () => {
    expect(deriveInternalEndpoint(LEGACY_PUBLIC)).toEqual({
      kind: 'derived',
      endpoint: LEGACY_INTERNAL
    });
    // Passing the legacy id explicitly is the same answer as passing nothing.
    expect(
      deriveInternalEndpoint(LEGACY_PUBLIC, DEFAULT_INTERNAL_PORT, LEGACY_OBJECT_STORE_SERVICE_ID)
    ).toEqual({ kind: 'derived', endpoint: LEGACY_INTERNAL });
  });

  it('derives the SECOND object store host in its own namespace', () => {
    expect(
      deriveInternalEndpoint(SECOND_PUBLIC, DEFAULT_INTERNAL_PORT, SECOND_OBJECT_STORE_SERVICE_ID)
    ).toEqual({ kind: 'derived', endpoint: SECOND_INTERNAL });
  });

  it('honours the port override on the second object store too', () => {
    expect(deriveInternalEndpoint(SECOND_PUBLIC, 9000, SECOND_OBJECT_STORE_SERVICE_ID)).toEqual({
      kind: 'derived',
      endpoint: `http://tenant-${STACK_NAME}.${SECOND_OBJECT_STORE_SERVICE_ID}.svc.cluster.local:9000`
    });
  });

  it('NEVER CROSSES SERVICES: a host of one store is not rewritten into the other namespace', () => {
    // A stack recorded on the second store whose stored endpoint is a legacy
    // host, and the reverse. Both are refused rather than re-pointed — the
    // mis-route resolveObjectStoreServiceId exists to prevent.
    const legacyHostSecondStack = deriveInternalEndpoint(
      LEGACY_PUBLIC,
      DEFAULT_INTERNAL_PORT,
      SECOND_OBJECT_STORE_SERVICE_ID
    );
    expect(legacyHostSecondStack.kind).toBe('not-derivable');
    expect(
      legacyHostSecondStack.kind === 'not-derivable' ? legacyHostSecondStack.reason : ''
    ).toContain(SECOND_OBJECT_STORE_SERVICE_ID);

    expect(deriveInternalEndpoint(SECOND_PUBLIC).kind).toBe('not-derivable');
    expect(
      deriveInternalEndpoint(SECOND_PUBLIC, DEFAULT_INTERNAL_PORT, LEGACY_OBJECT_STORE_SERVICE_ID)
        .kind
    ).toBe('not-derivable');
  });

  it('still reports an already-in-cluster endpoint for either service', () => {
    expect(deriveInternalEndpoint(LEGACY_INTERNAL)).toEqual({ kind: 'already-internal' });
    expect(
      deriveInternalEndpoint(SECOND_INTERNAL, DEFAULT_INTERNAL_PORT, SECOND_OBJECT_STORE_SERVICE_ID)
    ).toEqual({ kind: 'already-internal' });
  });
});

describe('makeOscInternalEndpointLookup — per-stack serviceId (#1404)', () => {
  const makeOsc = () => ({
    getServiceAccessToken: vi.fn(async () => 'sat-token')
  }) as unknown as Parameters<typeof makeOscInternalEndpointLookup>[0]['oscContext'];

  it('UNCHANGED: a one-argument lookup still asks the legacy service', async () => {
    const oscContext = makeOsc();
    const getInternalEndpointImpl = vi.fn(async () => ({
      serviceDns: `tenant-${STACK_NAME}.${LEGACY_OBJECT_STORE_SERVICE_ID}.svc.cluster.local`,
      ports: [],
      publicAccess: true
    })) as unknown as GetInternalEndpointFn;

    const lookup = makeOscInternalEndpointLookup({ oscContext, getInternalEndpointImpl });
    await lookup(STACK_NAME);

    expect(getInternalEndpointImpl).toHaveBeenCalledWith(
      oscContext,
      LEGACY_OBJECT_STORE_SERVICE_ID,
      STACK_NAME,
      'sat-token'
    );
    expect(oscContext.getServiceAccessToken).toHaveBeenCalledWith(
      LEGACY_OBJECT_STORE_SERVICE_ID
    );
  });

  it("asks the SECOND service — token and lookup — when the stack records it", async () => {
    const oscContext = makeOsc();
    const getInternalEndpointImpl = vi.fn(async () => ({
      serviceDns: `tenant-${STACK_NAME}.${SECOND_OBJECT_STORE_SERVICE_ID}.svc.cluster.local`,
      ports: [],
      publicAccess: true
    })) as unknown as GetInternalEndpointFn;

    const lookup = makeOscInternalEndpointLookup({ oscContext, getInternalEndpointImpl });
    await expect(lookup(STACK_NAME, SECOND_OBJECT_STORE_SERVICE_ID)).resolves.toEqual({
      serviceDns: `tenant-${STACK_NAME}.${SECOND_OBJECT_STORE_SERVICE_ID}.svc.cluster.local`,
      ports: [],
      publicAccess: true
    });

    // A token minted for one service does not authorise a lookup against
    // another, so both have to name the SAME service.
    expect(oscContext.getServiceAccessToken).toHaveBeenCalledWith(
      SECOND_OBJECT_STORE_SERVICE_ID
    );
    expect(getInternalEndpointImpl).toHaveBeenCalledWith(
      oscContext,
      SECOND_OBJECT_STORE_SERVICE_ID,
      STACK_NAME,
      'sat-token'
    );
  });

  it('a per-call id beats the construction-time one: a stack fact outranks a pinned default', async () => {
    const oscContext = makeOsc();
    const getInternalEndpointImpl = vi.fn(async () => ({
      serviceDns: 'x.y.svc.cluster.local',
      ports: [],
      publicAccess: true
    })) as unknown as GetInternalEndpointFn;

    const lookup = makeOscInternalEndpointLookup({
      oscContext,
      serviceId: LEGACY_OBJECT_STORE_SERVICE_ID,
      getInternalEndpointImpl
    });
    await lookup(STACK_NAME, SECOND_OBJECT_STORE_SERVICE_ID);

    expect(getInternalEndpointImpl).toHaveBeenCalledWith(
      oscContext,
      SECOND_OBJECT_STORE_SERVICE_ID,
      STACK_NAME,
      'sat-token'
    );
  });

  it('FAILS SOFT for the second service exactly as for the legacy one', async () => {
    const log = makeLog();
    const lookup = makeOscInternalEndpointLookup({
      oscContext: makeOsc(),
      getInternalEndpointImpl: (async () => {
        throw new Error('instance not found');
      }) as unknown as GetInternalEndpointFn,
      log
    });

    await expect(lookup(STACK_NAME, SECOND_OBJECT_STORE_SERVICE_ID)).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ serviceId: SECOND_OBJECT_STORE_SERVICE_ID }),
      expect.any(String)
    );
  });
});

describe('makeInternalEndpointResolver — per-stack object store (#1404)', () => {
  it('UNCHANGED: a legacy stack makes the same single-argument lookup call', async () => {
    const log = makeLog();
    const lookup = vi.fn(async () => undefined);
    const resolve = makeInternalEndpointResolver({
      enabled: true,
      lookup,
      probe: async () => true,
      log
    });

    await expect(resolve(LEGACY_PUBLIC, STACK_NAME)).resolves.toBe(LEGACY_INTERNAL);
    // Exactly one argument: a caller with no per-stack id means "the legacy
    // store", which is the lookup's own default, so nothing extra is passed.
    expect(lookup.mock.calls[0]).toEqual([STACK_NAME]);
  });

  it('forwards the stack\'s serviceId to the platform lookup', async () => {
    const log = makeLog();
    const lookup = vi.fn(async () => undefined);
    const resolve = makeInternalEndpointResolver({
      enabled: true,
      lookup,
      probe: async () => true,
      log
    });

    await resolve(SECOND_PUBLIC, STACK_NAME, SECOND_OBJECT_STORE_SERVICE_ID);
    expect(lookup).toHaveBeenCalledWith(STACK_NAME, SECOND_OBJECT_STORE_SERVICE_ID);
  });

  it("derives the SECOND store's in-cluster host when the platform answers nothing", async () => {
    const log = makeLog();
    const resolve = makeInternalEndpointResolver({
      enabled: true,
      lookup: async () => undefined,
      probe: async () => true,
      log
    });

    await expect(
      resolve(SECOND_PUBLIC, STACK_NAME, SECOND_OBJECT_STORE_SERVICE_ID)
    ).resolves.toBe(SECOND_INTERNAL);
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ internalEndpoint: SECOND_INTERNAL, source: 'derived' }),
      expect.any(String)
    );
  });

  it('still fails soft to the public endpoint when the second store is unreachable', async () => {
    const log = makeLog();
    const resolve = makeInternalEndpointResolver({
      enabled: true,
      lookup: async () => undefined,
      // The liveness path verified for the legacy store is the only one this
      // build knows (see the file header), so an unanswered probe on another
      // store is the expected outcome — and it costs nothing but the fix.
      probe: async () => false,
      log
    });

    await expect(
      resolve(SECOND_PUBLIC, STACK_NAME, SECOND_OBJECT_STORE_SERVICE_ID)
    ).resolves.toBe(SECOND_PUBLIC);
    expect(log.warn).toHaveBeenCalled();
  });

  it('CACHE: two stacks with the same instance name on different services do not share an answer', async () => {
    const log = makeLog();
    const lookup = vi.fn(async (_instanceName: string, serviceId?: string) => ({
      serviceDns: `tenant-${STACK_NAME}.${serviceId ?? LEGACY_OBJECT_STORE_SERVICE_ID}.svc.cluster.local`,
      ports: [],
      publicAccess: true
    }));
    const resolve = makeInternalEndpointResolver({
      enabled: true,
      lookup,
      probe: async () => true,
      log,
      positiveTtlMs: 60_000,
      now: () => 1_000
    });

    await expect(resolve(LEGACY_PUBLIC, STACK_NAME)).resolves.toBe(LEGACY_INTERNAL);
    await expect(
      resolve(SECOND_PUBLIC, STACK_NAME, SECOND_OBJECT_STORE_SERVICE_ID)
    ).resolves.toBe(SECOND_INTERNAL);
    // One cached answer per (service, instance), not per instance.
    expect(lookup).toHaveBeenCalledTimes(2);
    // ...and each is still cached: a repeat costs no extra call.
    await resolve(LEGACY_PUBLIC, STACK_NAME);
    await resolve(SECOND_PUBLIC, STACK_NAME, SECOND_OBJECT_STORE_SERVICE_ID);
    expect(lookup).toHaveBeenCalledTimes(2);
  });
});

describe('resolveEncoreS3Config — reads the stack\'s object-store service (#1404)', () => {
  const baseDeps = (
    config: StackConfig | undefined,
    resolveEndpoint: (
      publicEndpoint: string,
      instanceName?: string,
      objectStoreServiceId?: string
    ) => Promise<string>,
    log: ReturnType<typeof makeLog>
  ) => ({
    paramStore: makeParamStore(config),
    secretAccessKey: SECRET,
    staticFallbackConfigured: false,
    log,
    resolveEndpoint
  });

  it('UNCHANGED: an unrecorded (pre-#1403) stack hands the hook the same two arguments', async () => {
    const log = makeLog();
    const resolveEndpoint = vi.fn(async () => LEGACY_INTERNAL);
    const config = await resolveEncoreS3Config(
      baseDeps(
        makeStackConfig({
          services: [
            { serviceId: 'apache-couchdb', instanceName: STACK_NAME },
            { serviceId: LEGACY_OBJECT_STORE_SERVICE_ID, instanceName: STACK_NAME }
          ]
        }),
        resolveEndpoint,
        log
      ),
      STACK_NAME
    );

    expect(config?.endpoint).toBe(LEGACY_INTERNAL);
    expect(resolveEndpoint).toHaveBeenCalledWith(LEGACY_PUBLIC, STACK_NAME);
    expect(resolveEndpoint.mock.calls[0]).toHaveLength(2);
  });

  it('UNCHANGED: a stack recorded on the legacy store resolves identically', async () => {
    const log = makeLog();
    const resolveEndpoint = vi.fn(async () => LEGACY_INTERNAL);
    await resolveEncoreS3Config(
      baseDeps(
        makeStackConfig({
          objectStoreServiceId: LEGACY_OBJECT_STORE_SERVICE_ID,
          services: [{ serviceId: LEGACY_OBJECT_STORE_SERVICE_ID, instanceName: STACK_NAME }]
        }),
        resolveEndpoint,
        log
      ),
      STACK_NAME
    );

    expect(resolveEndpoint).toHaveBeenCalledWith(LEGACY_PUBLIC, STACK_NAME);
    expect(resolveEndpoint.mock.calls[0]).toHaveLength(2);
  });

  it('a stack recorded on the SECOND store passes that service id to the hook', async () => {
    const log = makeLog();
    const resolveEndpoint = vi.fn(async () => SECOND_INTERNAL);
    const config = await resolveEncoreS3Config(
      baseDeps(
        makeStackConfig({
          minioEndpoint: SECOND_PUBLIC,
          objectStoreServiceId: SECOND_OBJECT_STORE_SERVICE_ID,
          services: [
            { serviceId: 'apache-couchdb', instanceName: STACK_NAME },
            { serviceId: SECOND_OBJECT_STORE_SERVICE_ID, instanceName: STACK_NAME }
          ]
        }),
        resolveEndpoint,
        log
      ),
      STACK_NAME
    );

    expect(config?.endpoint).toBe(SECOND_INTERNAL);
    expect(resolveEndpoint).toHaveBeenCalledWith(
      SECOND_PUBLIC,
      STACK_NAME,
      SECOND_OBJECT_STORE_SERVICE_ID
    );
  });

  it("picks the instance of the stack's OWN store when services[] carries both", async () => {
    const log = makeLog();
    const resolveEndpoint = vi.fn(async () => SECOND_INTERNAL);
    await resolveEncoreS3Config(
      baseDeps(
        makeStackConfig({
          minioEndpoint: SECOND_PUBLIC,
          objectStoreServiceId: SECOND_OBJECT_STORE_SERVICE_ID,
          services: [
            { serviceId: LEGACY_OBJECT_STORE_SERVICE_ID, instanceName: 'legacy-instance' },
            { serviceId: SECOND_OBJECT_STORE_SERVICE_ID, instanceName: 'second-instance' }
          ]
        }),
        resolveEndpoint,
        log
      ),
      STACK_NAME
    );

    expect(resolveEndpoint).toHaveBeenCalledWith(
      SECOND_PUBLIC,
      'second-instance',
      SECOND_OBJECT_STORE_SERVICE_ID
    );
  });

  it('a recorded service id this build does not know FAILS LOUD rather than re-pointing the stack', async () => {
    const log = makeLog();
    const resolveEndpoint = vi.fn(async (endpoint: string) => endpoint);
    await expect(
      resolveEncoreS3Config(
        baseDeps(
          makeStackConfig({ objectStoreServiceId: 'some-future-store' }),
          resolveEndpoint,
          log
        ),
        STACK_NAME
      )
    ).rejects.toBeInstanceOf(UnknownRecordedObjectStoreServiceIdError);

    // Nothing was addressed with the unknown id.
    expect(resolveEndpoint).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalled();
  });

  it('...but still defers to a complete static pair, like every other refusal here', async () => {
    const log = makeLog();
    const resolveEndpoint = vi.fn(async (endpoint: string) => endpoint);
    await expect(
      resolveEncoreS3Config(
        {
          ...baseDeps(
            makeStackConfig({ objectStoreServiceId: 'some-future-store' }),
            resolveEndpoint,
            log
          ),
          staticFallbackConfigured: true
        },
        STACK_NAME
      )
    ).resolves.toBeUndefined();
    expect(resolveEndpoint).not.toHaveBeenCalled();
  });

  it('still returns the stack credential and the mapped endpoint, hook or no hook', async () => {
    const log = makeLog();
    const config = await resolveEncoreS3Config(
      {
        paramStore: makeParamStore(
          makeStackConfig({
            minioEndpoint: SECOND_PUBLIC,
            objectStoreServiceId: SECOND_OBJECT_STORE_SERVICE_ID
          })
        ),
        secretAccessKey: SECRET,
        staticFallbackConfigured: false,
        log
      },
      STACK_NAME
    );

    // No hook wired: the stored PUBLIC endpoint is used verbatim, exactly as for
    // a legacy stack.
    expect(config?.endpoint).toBe(SECOND_PUBLIC);
    expect(config?.secretAccessKey).toBe(SECRET);
  });
});
