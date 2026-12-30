// `createdBy` on URL-pull ingest (issue #1370, completing #1369).
//
// POST /api/v1/assets/ingest-url is an asset-creating path, so it must record
// the creator through the SAME single mechanism POST /api/v1/assets uses — the
// `getActingPrincipal` helper — on BOTH of its branches (the OSC-managed default
// source and the registered external-backend source).
//
// What each describe block locks:
//   1. a trusted service caller's forwarded end-user identity is recorded;
//   2. the external-backend branch records the same thing (which branch served
//      the request cannot change who the asset says created it);
//   3. a DIRECT end-user caller cannot assert an identity — its own principal is
//      recorded, because the headers were stripped at the trust boundary;
//   4. no principal resolvable on the path at all => `createdBy: null`.
//
// Contract symbols verified before writing (CLAUDE.md rule 7):
//   - Route + body: `POST /ingest-url` (202 = `ingestAcceptedSchema` =
//     `{ assetId, jobId }`), body `ingestUrlSchema` (`sourceUrl`, `name`,
//     `title`, `description`, `tags`, `sourceBackend`; NO `createdBy` member) —
//     src/routes/assets.ts.
//   - The ONE recording mechanism: `createdByFrom(request)` ->
//     `getActingPrincipal(request)` -> `{ id, source, name }`
//     (src/routes/assets.ts, src/auth/principal.ts).
//   - Trust boundary + headers: `registerPrincipal(app, { trustRoleHeader })`,
//     `ROLE_HEADER` = 'x-ovc-role', `USER_ID_HEADER` = 'x-user-id',
//     `USER_NAME_HEADER` = 'x-user-name', `OPERATOR_PRINCIPAL.kind` —
//     src/auth/principal.ts.
//   - Storage + read: `CreateAssetInput.createdBy` (`CreatedBy | null |
//     undefined`), `createdByFor(asset)`, `InMemoryAssetRepository` —
//     src/data/asset-repo.ts.
//   - Published field: `createdBySchema` reached via `assetSchema.createdBy`
//     (src/routes/assets.ts).
//   - External branch deps: `AssetsRouterOptions.storageBackendRegistry`,
//     `StorageBackendRegistry.resolveSourceCredentials(workspaceId, ref):
//     Promise<SourceBackendJobCredentials>` with `{ bucket, awsAccessKeyId,
//     awsSecretAccessKey, s3EndpointUrl?, awsRegion?, awsSessionToken? }`,
//     `externalObjectKeyFromSourceUrl` — src/services/storage-backend-registry.ts.
//   - Test harness precedent (stubbed pull worker + no-op storage factory):
//     src/routes/assets.ingest-url.test.ts.

import { describe, it, expect, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';

import { assetsRouter, type StorageFactory } from './assets.js';
import {
  OPERATOR_PRINCIPAL,
  registerPrincipal,
  ROLE_HEADER,
  USER_ID_HEADER,
  USER_NAME_HEADER
} from '../auth/principal.js';
import {
  InMemoryAssetRepository,
  createdByFor,
  type AssetRepository
} from '../data/asset-repo.js';

// URL-pull ingest responds 501 without a storage factory; the stubbed pull
// worker below never touches it, so an empty object is enough (same approach as
// src/routes/assets.ingest-url.test.ts).
const storageFor: StorageFactory = () => ({}) as never;

type CreatedByBody = { id: string; name?: string } | null;
type AssetBody = { id: string; name: string; createdBy: CreatedByBody };

// A registry stub for the external-backend branch: only
// `resolveSourceCredentials` is reached by this route.
function registryStub(bucket: string) {
  return {
    resolveSourceCredentials: vi.fn(async () => ({
      bucket,
      awsAccessKeyId: 'AKIAEXAMPLE',
      awsSecretAccessKey: '{{secrets.example-source-secret}}'
    }))
  } as never;
}

async function buildApp(
  repo: AssetRepository,
  trustRoleHeader: boolean,
  opts: { external?: boolean; withPrincipal?: boolean } = {}
): Promise<FastifyInstance> {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  if (opts.withPrincipal !== false) {
    registerPrincipal(app, { trustRoleHeader });
  }
  await app.register(assetsRouter, {
    prefix: '/api/v1/assets',
    repository: repo,
    storageFor,
    // Stubbed so an accepted request returns 202 without any network/S3 work.
    runPull: (async () => undefined) as never,
    ...(opts.external ? { storageBackendRegistry: registryStub('ext-bkt') } : {})
  });
  await app.ready();
  return app;
}

// Headers a trusted back-end-for-frontend sends while acting for end user u-1.
const forwardedUser = {
  [ROLE_HEADER]: 'editor',
  [USER_ID_HEADER]: 'u-1',
  [USER_NAME_HEADER]: 'Alice Example'
};

async function ingest(
  app: FastifyInstance,
  headers: Record<string, string> = {},
  payload: Record<string, unknown> = { sourceUrl: 's3://ingest-bucket/clip.mp4' }
): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/assets/ingest-url',
    payload,
    headers
  });
  expect(res.statusCode).toBe(202);
  return res.json<{ assetId: string }>().assetId;
}

describe('createdBy on URL-pull ingest — forwarded end user (#1370)', () => {
  it('records the forwarded identity and name on the OSC-managed source branch', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true);

    const assetId = await ingest(app, forwardedUser);

    // Stored, not just echoed — the 202 body carries only ids.
    expect(createdByFor((await repo.get(assetId))!)).toEqual({
      id: 'u-1',
      name: 'Alice Example'
    });
    // ...and published on the asset read contract.
    const read = await app.inject({ method: 'GET', url: `/api/v1/assets/${assetId}` });
    expect(read.statusCode).toBe(200);
    expect(read.json<AssetBody>().createdBy).toEqual({ id: 'u-1', name: 'Alice Example' });
    await app.close();
  });

  it('records the identity with no name when only X-User-Id is forwarded', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true);

    const assetId = await ingest(app, { [ROLE_HEADER]: 'editor', [USER_ID_HEADER]: 'u-1' });

    expect(createdByFor((await repo.get(assetId))!)).toEqual({ id: 'u-1' });
    await app.close();
  });

  it('records the creator alongside the editorial fields the same request sets', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true);

    const assetId = await ingest(app, forwardedUser, {
      sourceUrl: 's3://ingest-bucket/clip.mp4',
      title: 'My Clip Title',
      tags: ['news']
    });

    const read = await app.inject({ method: 'GET', url: `/api/v1/assets/${assetId}` });
    const body = read.json<AssetBody>();
    expect(body.createdBy).toEqual({ id: 'u-1', name: 'Alice Example' });
    expect(body.name).toBe('My Clip Title');
    await app.close();
  });
});

describe('createdBy on URL-pull ingest — external-backend source branch (#1370)', () => {
  it('records the forwarded identity when the bytes stay in a registered backend', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true, { external: true });

    const assetId = await ingest(app, forwardedUser, {
      sourceUrl: 's3://ext-bkt/path/to/clip.mp4',
      sourceBackend: 'ext-bkt-backend'
    });

    expect(createdByFor((await repo.get(assetId))!)).toEqual({
      id: 'u-1',
      name: 'Alice Example'
    });
    await app.close();
  });

  it('records the calling principal for a direct caller on that branch too', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, false, { external: true });

    const assetId = await ingest(
      app,
      { [USER_ID_HEADER]: 'u-impersonated' },
      { sourceUrl: 's3://ext-bkt/path/to/clip.mp4', sourceBackend: 'ext-bkt-backend' }
    );

    expect(createdByFor((await repo.get(assetId))!)).toEqual({ id: OPERATOR_PRINCIPAL.kind });
    await app.close();
  });
});

describe('createdBy on URL-pull ingest — a direct caller cannot assert an identity (#1370)', () => {
  it('records the calling principal, not the X-User-Id header value', async () => {
    const repo = new InMemoryAssetRepository();
    // Untrusted deployment: this request IS the end user's, so both identity
    // headers are deleted at the trust boundary before any handler runs.
    const app = await buildApp(repo, false);

    const assetId = await ingest(app, {
      [USER_ID_HEADER]: 'u-impersonated',
      [USER_NAME_HEADER]: 'Totally The Admin'
    });

    const stored = createdByFor((await repo.get(assetId))!);
    expect(stored).toEqual({ id: OPERATOR_PRINCIPAL.kind });
    expect(stored?.id).not.toBe('u-impersonated');
    expect(stored?.name).toBeUndefined();
    await app.close();
  });
});

describe('createdBy on URL-pull ingest — no resolvable principal (#1370)', () => {
  it('records createdBy: null when the app has no principal resolution wired', async () => {
    const repo = new InMemoryAssetRepository();
    // No registerPrincipal => `request.principal` is undefined, which is the
    // documented "no principal resolvable on this path" case.
    const app = await buildApp(repo, false, { withPrincipal: false });

    const assetId = await ingest(app, forwardedUser);

    expect(createdByFor((await repo.get(assetId))!)).toBeNull();
    const read = await app.inject({ method: 'GET', url: `/api/v1/assets/${assetId}` });
    expect(read.json<AssetBody>().createdBy).toBeNull();
    await app.close();
  });
});
