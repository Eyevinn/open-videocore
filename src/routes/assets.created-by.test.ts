// Immutable `createdBy` on the asset read contract and the create path
// (issue #1369), through the real routes.
//
// One acceptance criterion per describe block:
//   1. a trusted service caller (a back-end-for-frontend) sending
//      `X-User-Id: u-1` plus a name gets `createdBy.id === 'u-1'` on read;
//   2. a DIRECT end-user caller sending `X-User-Id` has its OWN principal
//      recorded, not the header's;
//   3. a PATCH carrying a `createdBy` body field leaves the stored value
//      unchanged;
//   4. a legacy asset (no creator stored) reads `createdBy: null` and nothing
//      fails on it.
//
// Contract symbols verified before writing (CLAUDE.md rule 7):
//   - Routes: `POST /` (201 = `assetSchema`), `GET /:id`, `GET /` (200 =
//     `listSchema`), `PATCH /:id` (body `updateSchema`, a plain `z.object` that
//     STRIPS unknown keys, with `.refine(keys > 0)`) — src/routes/assets.ts.
//   - Published field: `createdBySchema` = `{ id: string, name?: string }`
//     `.nullable().default(null)`, reached via `assetSchema.createdBy`
//     (src/routes/assets.ts) and the search projection `assetSchema.createdBy`
//     (src/routes/search.ts).
//   - Identity + trust rule: `getActingPrincipal(request)` ->
//     `{ id, source, name }`, `USER_ID_HEADER` = 'x-user-id',
//     `USER_NAME_HEADER` = 'x-user-name', `ROLE_HEADER`,
//     `registerPrincipal(app, { trustRoleHeader })` (the trust boundary that
//     strips both headers for an untrusted deployment), `OPERATOR_PRINCIPAL.kind`
//     — src/auth/principal.ts.
//   - Storage: `Asset.createdBy` / `CreatedBy` / `createdByFor`
//     (src/data/asset-repo.ts), persisted at `administrative.createdBy`
//     (src/data/asset-document.ts).
//   - Search harness: `searchRouter` + `InMemorySearchRepository(assets)`
//     (src/data/inmemory-search-repo.ts).

import { describe, it, expect } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';

import { assetsRouter } from './assets.js';
import { searchRouter } from './search.js';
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
  DEFAULT_LIMIT,
  type Asset,
  type AssetRepository
} from '../data/asset-repo.js';
import { InMemorySearchRepository } from '../data/inmemory-search-repo.js';

type CreatedByBody = { id: string; name?: string } | null;
type AssetBody = { id: string; name: string; createdAt: string; createdBy: CreatedByBody };

// `trustRoleHeader: true`  = the deployment is fronted by a trusted service
//                            caller, so a forwarded end-user identity is
//                            honoured.
// `trustRoleHeader: false` = every caller is a direct end-user caller, so the
//                            identity headers are stripped at the boundary.
async function buildApp(repo: AssetRepository, trustRoleHeader: boolean): Promise<FastifyInstance> {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerPrincipal(app, { trustRoleHeader });
  await app.register(assetsRouter, { prefix: '/api/v1/assets', repository: repo });
  await app.register(searchRouter, {
    prefix: '/api/v1/search',
    repository: new InMemorySearchRepository(repo)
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

async function createAsset(
  app: FastifyInstance,
  headers: Record<string, string> = {},
  payload: Record<string, unknown> = { name: 'clip' }
): Promise<AssetBody> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/assets', payload, headers });
  expect(res.statusCode).toBe(201);
  return res.json<AssetBody>();
}

describe('createdBy — a trusted service caller forwards the end user (#1369 acceptance 1)', () => {
  it('records the forwarded identity and name on create and returns them', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true);

    const created = await createAsset(app, forwardedUser);
    expect(created.createdBy).toEqual({ id: 'u-1', name: 'Alice Example' });
    // ...and it is what was actually stored, not only what was echoed.
    expect(createdByFor((await repo.get(created.id))!)).toEqual({
      id: 'u-1',
      name: 'Alice Example'
    });
    await app.close();
  });

  it('returns the creator from the single-asset read', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true);
    const created = await createAsset(app, forwardedUser);

    const res = await app.inject({ method: 'GET', url: `/api/v1/assets/${created.id}` });
    expect(res.statusCode).toBe(200);
    const body = res.json<AssetBody>();
    expect(body.createdBy).toEqual({ id: 'u-1', name: 'Alice Example' });
    // WHO is published alongside the existing WHEN.
    expect(body.createdAt).toBe(created.createdAt);
    await app.close();
  });

  it('returns the creator from the list read', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true);
    const created = await createAsset(app, forwardedUser);

    const res = await app.inject({ method: 'GET', url: '/api/v1/assets/' });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ items: AssetBody[] }>();
    const hit = body.items.find((a) => a.id === created.id);
    expect(hit?.createdBy).toEqual({ id: 'u-1', name: 'Alice Example' });
    expect(hit?.createdAt).toBe(created.createdAt);
    await app.close();
  });

  it('returns the creator from the search read', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true);
    const created = await createAsset(app, forwardedUser);

    const res = await app.inject({ method: 'GET', url: '/api/v1/search/?q=clip' });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ assets: AssetBody[] }>();
    const hit = body.assets.find((a) => a.id === created.id);
    expect(hit?.createdBy).toEqual({ id: 'u-1', name: 'Alice Example' });
    expect(hit?.createdAt).toBe(created.createdAt);
    await app.close();
  });

  it('records the identity with no name when only X-User-Id is forwarded', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true);

    const created = await createAsset(app, {
      [ROLE_HEADER]: 'editor',
      [USER_ID_HEADER]: 'u-1'
    });
    expect(created.createdBy).toEqual({ id: 'u-1' });
    await app.close();
  });
});

describe('createdBy — a direct end-user caller cannot assert an identity (#1369 acceptance 2)', () => {
  it('records the calling principal, not the X-User-Id header value', async () => {
    const repo = new InMemoryAssetRepository();
    // Untrusted deployment: there is no trusted service caller, so this request
    // IS the end user's and its headers are stripped at the trust boundary.
    const app = await buildApp(repo, false);

    const created = await createAsset(app, {
      [USER_ID_HEADER]: 'u-impersonated',
      [USER_NAME_HEADER]: 'Totally The Admin'
    });
    expect(created.createdBy).toEqual({ id: OPERATOR_PRINCIPAL.kind });
    expect(created.createdBy?.id).not.toBe('u-impersonated');
    expect(created.createdBy?.name).toBeUndefined();

    const read = await app.inject({ method: 'GET', url: `/api/v1/assets/${created.id}` });
    expect(read.json<AssetBody>().createdBy).toEqual({ id: OPERATOR_PRINCIPAL.kind });
    await app.close();
  });

  it('ignores a createdBy member in the CREATE body (it is not a client-settable field)', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, false);

    const created = await createAsset(app, {}, {
      name: 'clip',
      createdBy: { id: 'u-claimed', name: 'Claimed Identity' }
    });
    expect(created.createdBy).toEqual({ id: OPERATOR_PRINCIPAL.kind });
    await app.close();
  });
});

describe('createdBy is immutable on PATCH (#1369 acceptance 3)', () => {
  // DOCUMENTED CHOICE (published on `createdBySchema.describe(...)`): a
  // `createdBy` member in a PATCH body is IGNORED — stripped by the body schema,
  // never a 4xx — and the stored value does not change.
  it('ignores a createdBy body field and leaves the stored value unchanged', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true);
    const created = await createAsset(app, forwardedUser);

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/assets/${created.id}`,
      payload: { name: 'clip-renamed', createdBy: { id: 'u-attacker', name: 'Attacker' } }
    });
    expect(res.statusCode).toBe(200);

    const body = res.json<AssetBody>();
    // The rest of the patch applied...
    expect(body.name).toBe('clip-renamed');
    // ...and the creator is still the original one, in the response...
    expect(body.createdBy).toEqual({ id: 'u-1', name: 'Alice Example' });
    // ...and in storage.
    expect(createdByFor((await repo.get(created.id))!)).toEqual({
      id: 'u-1',
      name: 'Alice Example'
    });
    await app.close();
  });

  it('refuses a PATCH whose only member is createdBy as having no updatable fields', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true);
    const created = await createAsset(app, forwardedUser);

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/assets/${created.id}`,
      payload: { createdBy: { id: 'u-attacker' } }
    });
    // The member is stripped, so the body carries nothing updatable -> 400.
    expect(res.statusCode).toBe(400);
    expect(createdByFor((await repo.get(created.id))!)).toEqual({
      id: 'u-1',
      name: 'Alice Example'
    });
    await app.close();
  });

  it('keeps the creator across a patch sent by a DIFFERENT principal', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true);
    const created = await createAsset(app, forwardedUser);

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/assets/${created.id}`,
      payload: { description: 'edited by someone else' },
      headers: { [ROLE_HEADER]: 'editor', [USER_ID_HEADER]: 'u-2', [USER_NAME_HEADER]: 'Bob' }
    });
    expect(res.statusCode).toBe(200);
    // `createdBy` is the CREATOR, not the last editor.
    expect(res.json<AssetBody>().createdBy).toEqual({ id: 'u-1', name: 'Alice Example' });
    await app.close();
  });
});

describe('createdBy on a legacy asset (#1369 acceptance 4)', () => {
  // A repository view that serves ONE asset in its pre-#1369 in-memory shape:
  // the `createdBy` KEY is absent entirely (not null), which is what an Asset
  // projection built before this field existed looks like. Reads must survive
  // that, which is what `createdBySchema`'s `.default(null)` guarantees.
  function legacyView(base: InMemoryAssetRepository, legacy: Asset): AssetRepository {
    const view = Object.create(base) as AssetRepository;
    view.get = async (id: string) => (id === legacy.id ? { ...legacy } : base.get(id));
    view.getState = async (id: string) =>
      id === legacy.id
        ? { kind: 'asset' as const, asset: { ...legacy } }
        : base.getState(id);
    view.list = async () => ({
      items: [{ ...legacy }],
      limit: DEFAULT_LIMIT,
      offset: 0,
      total: 1
    });
    return view;
  }

  async function legacyApp(): Promise<{ app: FastifyInstance; legacy: Asset }> {
    const base = new InMemoryAssetRepository();
    const stored = await base.create({ name: 'legacy clip' });
    const legacy: Asset = { ...stored };
    delete legacy.createdBy;
    expect('createdBy' in legacy).toBe(false);
    return { app: await buildApp(legacyView(base, legacy), true), legacy };
  }

  it('reads createdBy: null from the single-asset read', async () => {
    const { app, legacy } = await legacyApp();
    const res = await app.inject({ method: 'GET', url: `/api/v1/assets/${legacy.id}` });
    expect(res.statusCode).toBe(200);
    const body = res.json<AssetBody>();
    expect(body.createdBy).toBeNull();
    // Nothing else about the read is disturbed.
    expect(body.name).toBe('legacy clip');
    expect(body.createdAt).toBe(legacy.createdAt);
    await app.close();
  });

  it('reads createdBy: null from the list read', async () => {
    const { app, legacy } = await legacyApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/assets/' });
    expect(res.statusCode).toBe(200);
    const hit = res.json<{ items: AssetBody[] }>().items.find((a) => a.id === legacy.id);
    expect(hit?.createdBy).toBeNull();
    await app.close();
  });

  it('reads createdBy: null from the search read', async () => {
    const { app, legacy } = await legacyApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/search/?q=legacy' });
    expect(res.statusCode).toBe(200);
    const hit = res.json<{ assets: AssetBody[] }>().assets.find((a) => a.id === legacy.id);
    expect(hit?.createdBy).toBeNull();
    await app.close();
  });

  // An asset created with no resolvable principal is the SAME null, so the two
  // unknown cases are indistinguishable on the wire — as documented.
  it('reads createdBy: null for an asset created with no resolvable principal', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true);
    // Created straight on the repository (an internal/system path), not via HTTP.
    const asset = await repo.create({ name: 'system clip' });

    const res = await app.inject({ method: 'GET', url: `/api/v1/assets/${asset.id}` });
    expect(res.statusCode).toBe(200);
    expect(res.json<AssetBody>().createdBy).toBeNull();
    await app.close();
  });
});
