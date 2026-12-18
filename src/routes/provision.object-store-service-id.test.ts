// What the provision ROUTE actually does with the per-stack object-store
// serviceId (issue #1403, review finding B on PR #1407).
//
// The unit tests in services/object-store-service-id.test.ts cover the rule and
// the resolver, and they also assert on the TEXT of routes/provision.ts — which
// proves the source contains a string, not that a request behaves. These tests
// execute the route and read the persisted record back, so each behaviour is
// proven by observable effect:
//
//   1. A successful provision PERSISTS objectStoreServiceId on the stack's
//      StackConfig, equal to the configured default for new stacks.
//   2. When the configured default is a store this build cannot create, the
//      POST is REFUSED with the declared 501 and NOTHING is persisted.
//
// Contract sources (CLAUDE.md rule 7), each verified in the tree at this commit:
//   - StackConfig.objectStoreServiceId?: string — services/param-store.ts:177
//     ("The OSC serviceId of the object store this stack was PROVISIONED ON").
//   - POST /api/v1/provision response contract — routes/provision.ts app.post('/')
//     `schema.response` = { 202: acceptedSchema, 400: redirectionErrorSchema,
//     501: notConfiguredSchema.describe(...) }, mirrored in openapi.json
//     paths['/api/v1/provision/'].post.responses ['202','400','501'].
//   - resolveDefaultObjectStoreServiceId(env) / objectStoreProvisionRefusal(
//     configured, provisionable) / DEFAULT_OBJECT_STORE_SERVICE_ID_ENV —
//     services/object-store-service-id.ts:133 / :156 / :94.
//   - STACK_SERVICES storage entry (what a run can create) — services/stack.ts.
//   - createInstance / getInstance / getInstanceHealth / saveSecret —
//     @osaas/client-core lib/core.d.ts, mocked here exactly as
//     routes/provision.per-stack-object-store-credentials.test.ts does.
//
// Harness (paramStore with its `current(name)` read-back, provisionAndWait,
// readyPollIntervalMs: 1) follows
// routes/provision.per-stack-object-store-credentials.test.ts:146-228.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import {
  serializerCompiler,
  validatorCompiler
} from 'fastify-type-provider-zod';

const createInstance = vi.fn();
const getInstance = vi.fn();
const removeInstance = vi.fn();
const saveSecret = vi.fn();
const waitForInstanceReady = vi.fn(async () => undefined);
// 'running' is the ready state the bounded readiness poll waits for
// (services/instance-readiness.ts, issue #1038).
const getInstanceHealth = vi.fn(async (..._args: unknown[]) => 'running');
const getPortsForInstance = vi.fn(async () => []);

vi.mock('@osaas/client-core', () => ({
  createInstance: (...args: unknown[]) => createInstance(...(args as [])),
  getInstance: (...args: unknown[]) => getInstance(...(args as [])),
  removeInstance: (...args: unknown[]) => removeInstance(...(args as [])),
  getPortsForInstance: (...args: unknown[]) =>
    getPortsForInstance(...(args as [])),
  waitForInstanceReady: (...args: unknown[]) =>
    waitForInstanceReady(...(args as [])),
  getInstanceHealth: (...args: unknown[]) =>
    getInstanceHealth(...(args as [])),
  saveSecret: (...args: unknown[]) => saveSecret(...(args as [])),
  Context: class {}
}));

vi.mock('minio', () => ({
  Client: class {
    async bucketExists() {
      return true;
    }
    async makeBucket() {
      return undefined;
    }
    async setBucketPolicy() {
      return undefined;
    }
    async makeRequestAsync() {
      return undefined;
    }
  }
}));

vi.mock('nano', () => ({
  default: () => ({
    db: {
      async create() {
        return undefined;
      }
    }
  })
}));

process.env['MINIO_ROOT_PASSWORD'] = 'test-deployment-object-store-password';
process.env['COUCHDB_ADMIN_PASSWORD'] = 'test-couchdb-password';

import { provisionRouter } from './provision.js';
import type { ParamStore, StackConfig } from '../services/param-store.js';
import { STACK_CONFIG_NAMESPACE } from '../services/workspace-stack.js';
import { OBJECT_STORE_SERVICE_ID, STACK_SERVICES } from '../services/stack.js';
import {
  DEFAULT_OBJECT_STORE_SERVICE_ID_ENV,
  resolveDefaultObjectStoreServiceId
} from '../services/object-store-service-id.js';
import { OperationStore, type Operation } from '../services/operation-store.js';

const getServiceAccessToken = vi.fn(async () => 'test-sat');
const osc = { getServiceAccessToken } as never;

// The object store this build can actually create — the storage role of
// STACK_SERVICES, which is what the route compares the configured default
// against.
const PROVISIONABLE =
  STACK_SERVICES.find((s) => s.role === 'storage')?.serviceId ??
  OBJECT_STORE_SERVICE_ID;

function instanceFor(serviceId: string, name: string) {
  return { name, url: `https://${name}-${serviceId}.example.osaas.io` };
}

function makeParamStore() {
  const stored = new Map<string, StackConfig>();
  return {
    store: {
      storeStackConfig: vi.fn(
        async (ws: string, name: string, cfg: StackConfig) => {
          stored.set(`${ws}/${name}`, cfg);
        }
      ),
      loadStackConfig: vi.fn(async (ws: string, name: string) =>
        stored.get(`${ws}/${name}`)
      ),
      deleteStackConfig: vi.fn(async (ws: string, name: string) => {
        stored.delete(`${ws}/${name}`);
      }),
      listStackNames: vi.fn(async () =>
        [...stored.keys()].map((k) => k.split('/')[1]!)
      )
    } as unknown as ParamStore,
    // Read the PERSISTED record back — the same read-back helper shape the
    // #1094 route test uses.
    current: (name: string) => stored.get(`${STACK_CONFIG_NAMESPACE}/${name}`)
  };
}

async function buildApp(
  router: typeof provisionRouter,
  paramStore: ParamStore
) {
  const app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(router, {
    prefix: '/api/v1/provision',
    osc,
    paramStore,
    operationStore: new OperationStore(),
    readyPollIntervalMs: 1
  });
  await app.ready();
  return app;
}

async function waitForOperation(
  app: Awaited<ReturnType<typeof buildApp>>,
  operationId: string
): Promise<Operation> {
  for (let i = 0; i < 500; i++) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/provision/operations/${operationId}`
    });
    const op = res.json() as Operation;
    if (op.status === 'done' || op.status === 'failed') return op;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error('operation did not complete in time');
}

async function provisionAndWait(
  app: Awaited<ReturnType<typeof buildApp>>,
  name: string
): Promise<Operation> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/provision',
    payload: { name }
  });
  expect(res.statusCode).toBe(202);
  return waitForOperation(app, res.json().operationId);
}

beforeEach(() => {
  createInstance.mockReset();
  getInstance.mockReset();
  removeInstance.mockReset();
  saveSecret.mockReset();
  getServiceAccessToken.mockClear();
  createInstance.mockImplementation(
    async (_c, serviceId: string, _t: string, body: { name: string }) =>
      instanceFor(serviceId, body.name)
  );
  // undefined for the object store = a stack being provisioned for the first
  // time; every other service resolves (the queue's cluster-DNS lookup needs it).
  getInstance.mockImplementation(async (_c, serviceId: string, name: string) =>
    serviceId === OBJECT_STORE_SERVICE_ID
      ? undefined
      : instanceFor(serviceId, name)
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('POST /api/v1/provision records the object store it provisioned on (#1403)', () => {
  it('persists objectStoreServiceId equal to the configured default for new stacks', async () => {
    const { store, current } = makeParamStore();
    const app = await buildApp(provisionRouter, store);

    const op = await provisionAndWait(app, 'stacka');
    expect(op.status).toBe('done');

    // Read back what the route actually WROTE to the parameter store, not what
    // its source says it writes.
    const configured = resolveDefaultObjectStoreServiceId({});
    expect(current('stacka')?.objectStoreServiceId).toBe(configured);
    // …and the recorded id is the store this run genuinely created, so the
    // record and the instance are one fact.
    expect(current('stacka')?.objectStoreServiceId).toBe(PROVISIONABLE);
    expect(
      createInstance.mock.calls.some(
        ([, serviceId, , body]) =>
          serviceId === current('stacka')?.objectStoreServiceId &&
          (body as { name?: string }).name === 'stacka'
      )
    ).toBe(true);
  });

  it('refuses with 501 and persists nothing when the configured default is not provisionable', async () => {
    // Module scope reads the variable (routes/provision.ts
    // PROVISIONED_OBJECT_STORE_SERVICE_ID), so the router has to be re-imported
    // with the variable set — stubbing it after import would change nothing.
    vi.stubEnv(DEFAULT_OBJECT_STORE_SERVICE_ID_ENV, 'pgsty-silo');
    vi.resetModules();
    const { provisionRouter: refusingRouter } = await import('./provision.js');

    const { store, current } = makeParamStore();
    const app = await buildApp(refusingRouter, store);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/provision',
      payload: { name: 'stacka' }
    });

    expect(res.statusCode).toBe(501);
    // The refusal names BOTH ids, so an operator can see what was asked for and
    // what this build creates.
    const body = res.json() as { error: string };
    expect(body.error).toContain('pgsty-silo');
    expect(body.error).toContain(PROVISIONABLE);
    // Refused BEFORE anything is created or recorded: no instance, no stack
    // record — never one store created and another recorded.
    expect(createInstance).not.toHaveBeenCalled();
    expect(current('stacka')).toBeUndefined();
  });
});
