// Media ID lookup + search matching — issue #1368, implementing ADR-028 D8/D9
// (docs/architecture/ADR-028-media-id.md §6.6, §6.7).
//
// Four properties the issue enumerates, each asserted at the HTTP boundary and
// (where it is the repository's job) at the repository layer:
//   1. a lookup by lower-case, UPPER-case and MiXeD-case Media ID returns the
//      asset — plus the hyphen-less form ADR-028 §3.4 step 4 allows;
//   2. a search for the exact Media ID finds it (both `?q=` and `?mediaId=`);
//   3. an unknown Media ID returns 404;
//   4. a Media ID belonging to another workspace returns 404 — no
//      cross-workspace leak, and not a different status or body either, since
//      that would itself leak existence.
// Plus: a value that is not a Media ID is 400 `invalid_media_id`, and the
// openapi.json contract carries the route, its parameter, its 404 and the
// search behaviour.
//
// Contracts verified before writing (CLAUDE.md rule 7):
//   * `normaliseMediaId`, `MEDIA_ID_PATTERN`, `MEDIA_CODE_HOMOGLYPHS`,
//     `formatMediaId`, `InMemoryMediaIdMinter` — src/data/media-id.ts.
//   * `AssetRepository.getByMediaId(mediaId): Promise<Asset | undefined>` —
//     src/data/asset-repo.ts (interface); `InMemoryAssetRepository.getByMediaId`
//     — same file; `CouchAssetRepository.getByMediaId` (Mango `$eq` on the
//     top-level `mediaId` mirror) — src/data/couch-asset-repo.ts.
//   * `Asset.mediaId?: string` — src/data/asset-repo.ts:857.
//   * Route `GET /by-media-id/:mediaId` with `params: mediaIdParamsSchema` and
//     `response: { 200: assetSchema, 400: errorSchema, 404: errorSchema }`,
//     registered BEFORE the `/:id` param route — src/routes/assets.ts.
//   * `SearchQuery.mediaId?: string`, `matchesQuery`, `mediaIdSearchTerm`,
//     `matchesMediaId` — src/data/search-repo.ts; the `?mediaId=` query member
//     of `searchQuerySchema` and the `assets[].mediaId` projection —
//     src/routes/search.ts.
//   * `InMemorySearchRepository(assets)` — src/data/inmemory-search-repo.ts:28.
//   * Test harness shape (Fastify + zod compilers + mocked `resolveWorkspaceId`,
//     two repositories modelling two structurally isolated workspaces) —
//     test/asset-slug-resolution.test.ts:18-50,71-83 and test/search.test.ts:71.
//   * `openapi.json` -> `paths./api/v1/assets/by-media-id/{mediaId}` and
//     `paths./api/v1/search/.get.parameters[name=mediaId]`.

import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';

vi.mock('../src/auth/workspace.js', async () => {
  const actual = await vi.importActual<typeof import('../src/auth/workspace.js')>(
    '../src/auth/workspace.js'
  );
  return {
    ...actual,
    resolveWorkspaceId: vi.fn(async (token?: string) => {
      const map: Record<string, string> = { 'token-a': 'workspace-a', 'token-b': 'workspace-b' };
      const ws = token ? map[token] : undefined;
      if (!ws) throw new actual.AuthError('invalid token');
      return ws;
    })
  };
});

import { registerAuth } from '../src/auth/middleware.js';
import { assetsRouter } from '../src/routes/assets.js';
import { searchRouter } from '../src/routes/search.js';
import { InMemoryAssetRepository } from '../src/data/asset-repo.js';
import { InMemorySearchRepository } from '../src/data/inmemory-search-repo.js';
import {
  MEDIA_ID_PATTERN,
  formatMediaId,
  normaliseMediaId
} from '../src/data/media-id.js';
import { matchesQuery } from '../src/data/search-repo.js';

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const A = auth('token-a');
const B = auth('token-b');

// One app per repository: a workspace IS one isolated store here (OSC gives
// structural per-tenant isolation, ADR-003 — see the same modelling in
// test/asset-slug-resolution.test.ts:71-83), so two repositories are two
// workspaces and a lookup can only ever reach the one it was wired to.
async function buildApp(repo: InMemoryAssetRepository): Promise<FastifyInstance> {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerAuth(app);
  await app.register(assetsRouter, {
    prefix: '/api/v1/assets',
    repository: repo
  });
  await app.register(searchRouter, {
    prefix: '/api/v1/search',
    repository: new InMemorySearchRepository(repo)
  });
  await app.ready();
  return app;
}

async function createAsset(
  app: FastifyInstance,
  headers: Record<string, string>,
  payload: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/assets',
    headers,
    payload
  });
  expect(res.statusCode).toBe(201);
  return res.json() as Record<string, unknown>;
}

describe('Media ID normalisation (ADR-028 §3.4, issue #1368)', () => {
  it('accepts any case, with or without the hyphen, and canonicalises upper case', () => {
    expect(normaliseMediaId('A7KD-000001')).toBe('A7KD-000001');
    expect(normaliseMediaId('a7kd-000001')).toBe('A7KD-000001');
    expect(normaliseMediaId('A7kD-000001')).toBe('A7KD-000001');
    expect(normaliseMediaId('a7kd000001')).toBe('A7KD-000001');
    expect(normaliseMediaId('  a7kd-000001  ')).toBe('A7KD-000001');
  });

  it('folds the Crockford homoglyphs on the code half only', () => {
    // I and L read as 1, O reads as 0 — on the CODE half. The number half is
    // digits already, so nothing there is ever folded.
    expect(normaliseMediaId('iO7k-000001')).toBe('107K-000001');
    expect(normaliseMediaId('L17K-000001')).toBe('117K-000001');
  });

  it('rejects what is not a Media ID', () => {
    // `U` is excluded from the alphabet outright, so it is an error, not a fold.
    expect(normaliseMediaId('AUKD-000001')).toBeUndefined();
    // Too few digits: the number is never invented by padding.
    expect(normaliseMediaId('A7KD-1')).toBeUndefined();
    // A slug is not a Media ID with a missing separator.
    expect(normaliseMediaId('brave-river-042')).toBeUndefined();
    expect(normaliseMediaId('')).toBeUndefined();
    expect(normaliseMediaId('not-an-id')).toBeUndefined();
  });

  it('round-trips the canonical form the minter emits', () => {
    const canonical = formatMediaId('A7KD', 1);
    expect(canonical).toBe('A7KD-000001');
    expect(canonical).toMatch(MEDIA_ID_PATTERN);
    expect(normaliseMediaId(canonical.toLowerCase())).toBe(canonical);
  });
});

describe('repository Media ID lookup (ADR-028 §6.6, issue #1368)', () => {
  it('resolves an asset by its Media ID in any case', async () => {
    const repo = new InMemoryAssetRepository();
    const created = await repo.create({ name: 'clip' });
    const mediaId = created.mediaId as string;
    expect(mediaId).toMatch(MEDIA_ID_PATTERN);

    for (const variant of [mediaId, mediaId.toLowerCase(), mediaId.replace('-', '')]) {
      const found = await repo.getByMediaId(variant);
      expect(found?.id).toBe(created.id);
    }
  });

  it('returns undefined for an unknown Media ID', async () => {
    const repo = new InMemoryAssetRepository();
    await repo.create({ name: 'clip' });
    // Well-formed but never minted (the code alphabet excludes nothing here —
    // ZZZZ is a legal code, it simply belongs to no workspace in this store).
    expect(await repo.getByMediaId('ZZZZ-999999')).toBeUndefined();
    // Not a Media ID at all never reaches a match either.
    expect(await repo.getByMediaId('brave-river-042')).toBeUndefined();
  });

  it('is workspace-scoped: a Media ID minted in one store is invisible to another', async () => {
    const workspaceA = new InMemoryAssetRepository();
    const workspaceB = new InMemoryAssetRepository();
    const inA = await workspaceA.create({ name: 'theirs' });
    await workspaceB.create({ name: 'ours' });

    expect((await workspaceA.getByMediaId(inA.mediaId as string))?.id).toBe(inA.id);
    // Workspace B cannot see workspace A's asset by its Media ID, in any case.
    expect(await workspaceB.getByMediaId(inA.mediaId as string)).toBeUndefined();
    expect(await workspaceB.getByMediaId((inA.mediaId as string).toLowerCase())).toBeUndefined();
  });
});

describe('GET /api/v1/assets/by-media-id/{mediaId} (issue #1368)', () => {
  let repo: InMemoryAssetRepository;
  let app: FastifyInstance;

  beforeEach(async () => {
    repo = new InMemoryAssetRepository();
    app = await buildApp(repo);
  });

  // Property 1 of the issue.
  it('returns the asset for a lower-case, upper-case and mixed-case Media ID', async () => {
    const created = await createAsset(app, A, { name: 'quotable clip' });
    const mediaId = String(created['mediaId']);
    expect(mediaId).toMatch(MEDIA_ID_PATTERN);

    const mixed =
      mediaId.slice(0, 2).toLowerCase() + mediaId.slice(2, 5) + mediaId.slice(5).toLowerCase();
    const variants = [
      mediaId, // canonical upper case
      mediaId.toLowerCase(), // lower case
      mixed, // mixed case
      mediaId.replace('-', '') // hyphen omitted (ADR-028 §3.4 step 4)
    ];

    for (const variant of variants) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/assets/by-media-id/${variant}`,
        headers: A
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().id).toBe(created['id']);
      // The response always carries the CANONICAL upper-case form, whatever was
      // sent: there is exactly one representation on the wire.
      expect(res.json().mediaId).toBe(mediaId);
    }
  });

  // Property 3 of the issue.
  it('404s for an unknown Media ID', async () => {
    await createAsset(app, A, { name: 'clip' });
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/assets/by-media-id/ZZZZ-999999',
      headers: A
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('not_found');
  });

  it('400s for a value that is not a Media ID', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/assets/by-media-id/brave-river-042',
      headers: A
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_media_id');
  });

  it('does not shadow the /:id route, by id or by slug', async () => {
    const created = await createAsset(app, A, { name: 'clip', slug: 'my-clip' });
    const byId = await app.inject({
      method: 'GET',
      url: `/api/v1/assets/${created['id']}`,
      headers: A
    });
    expect(byId.statusCode).toBe(200);
    const bySlug = await app.inject({
      method: 'GET',
      url: '/api/v1/assets/my-clip',
      headers: A
    });
    expect(bySlug.statusCode).toBe(200);
    expect(bySlug.json().id).toBe(created['id']);
  });

  it('requires authentication', async () => {
    const created = await createAsset(app, A, { name: 'clip' });
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/assets/by-media-id/${String(created['mediaId'])}`
    });
    expect(res.statusCode).toBe(401);
  });
});

// Property 4 of the issue: no cross-workspace leak.
describe('Media ID lookup is workspace-scoped over HTTP (issue #1368)', () => {
  it("404s for a Media ID that belongs to another workspace", async () => {
    // Two workspaces, each its own isolated store and its own app — the
    // structural isolation model this codebase relies on (ADR-003).
    const workspaceA = new InMemoryAssetRepository();
    const workspaceB = new InMemoryAssetRepository();
    const appA = await buildApp(workspaceA);
    const appB = await buildApp(workspaceB);

    const theirs = await createAsset(appB, B, { name: 'confidential rushes' });
    const mediaId = String(theirs['mediaId']);

    // Workspace B can read its own asset by Media ID.
    const own = await appB.inject({
      method: 'GET',
      url: `/api/v1/assets/by-media-id/${mediaId}`,
      headers: B
    });
    expect(own.statusCode).toBe(200);
    expect(own.json().id).toBe(theirs['id']);

    // Workspace A cannot — in any case, and with or without the hyphen. The
    // answer is the SAME 404 `not_found` an unknown Media ID gets, so existence
    // is not leaked by the status code or the body either.
    for (const variant of [mediaId, mediaId.toLowerCase(), mediaId.replace('-', '')]) {
      const res = await appA.inject({
        method: 'GET',
        url: `/api/v1/assets/by-media-id/${variant}`,
        headers: A
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe('not_found');
      expect(JSON.stringify(res.json())).not.toContain(String(theirs['id']));
    }

    const unknown = await appA.inject({
      method: 'GET',
      url: '/api/v1/assets/by-media-id/ZZZZ-999999',
      headers: A
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual((await appA
      .inject({
        method: 'GET',
        url: `/api/v1/assets/by-media-id/${mediaId}`,
        headers: A
      }))
      .json());
  });
});

// Property 2 of the issue.
describe('GET /api/v1/search/ matches an exact Media ID (ADR-028 §6.7, issue #1368)', () => {
  let repo: InMemoryAssetRepository;
  let app: FastifyInstance;

  beforeEach(async () => {
    repo = new InMemoryAssetRepository();
    app = await buildApp(repo);
  });

  it('finds the asset when `q` is the exact Media ID, in any case', async () => {
    const created = await createAsset(app, A, { name: 'autumn rushes' });
    await createAsset(app, A, { name: 'winter rushes' });
    const mediaId = String(created['mediaId']);

    for (const variant of [mediaId, mediaId.toLowerCase(), mediaId.replace('-', '')]) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/search/?q=${encodeURIComponent(variant)}`,
        headers: A
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.total).toBe(1);
      expect(body.assets).toHaveLength(1);
      expect(body.assets[0].id).toBe(created['id']);
      expect(body.assets[0].mediaId).toBe(mediaId);
      expect(body.assets[0].type).toBe('asset');
    }
  });

  it('finds the asset through the exact `mediaId` filter, in any case', async () => {
    const created = await createAsset(app, A, { name: 'autumn rushes' });
    await createAsset(app, A, { name: 'winter rushes' });
    const mediaId = String(created['mediaId']);

    for (const variant of [mediaId, mediaId.toLowerCase(), mediaId.replace('-', '')]) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/search/?mediaId=${encodeURIComponent(variant)}`,
        headers: A
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().total).toBe(1);
      expect(res.json().assets[0].id).toBe(created['id']);
    }
  });

  it('matches exactly: a partial Media ID finds nothing', async () => {
    const created = await createAsset(app, A, { name: 'autumn rushes' });
    const mediaId = String(created['mediaId']);
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/search/?q=${encodeURIComponent(mediaId.slice(0, 8))}`,
      headers: A
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().total).toBe(0);
  });

  it('400s on a `mediaId` filter that is not a Media ID', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/search/?mediaId=not-an-id',
      headers: A
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_media_id');
  });

  it('leaves ordinary free-text search untouched', async () => {
    await createAsset(app, A, { name: 'autumn rushes' });
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/search/?q=autumn',
      headers: A
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().total).toBe(1);
  });

  it('is workspace-scoped: another workspace cannot search up the Media ID', async () => {
    const workspaceB = new InMemoryAssetRepository();
    const appB = await buildApp(workspaceB);
    const theirs = await createAsset(appB, B, { name: 'confidential rushes' });

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/search/?q=${encodeURIComponent(String(theirs['mediaId']))}`,
      headers: A
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().total).toBe(0);
    expect(res.json().assets).toEqual([]);
  });

  it('shares the matcher with the CouchDB backend (matchesQuery, backend-agnostic)', async () => {
    const created = await repo.create({ name: 'clip' });
    const mediaId = created.mediaId as string;
    // Both tiers of the match, asserted on the shared matcher the CouchDB
    // fallback path also runs (src/data/couch-search-repo.ts).
    expect(matchesQuery(created, { q: mediaId.toLowerCase() })).toBe(true);
    expect(matchesQuery(created, { mediaId: mediaId.toLowerCase() })).toBe(true);
    expect(matchesQuery(created, { mediaId: 'ZZZZ-999999' })).toBe(false);
    expect(matchesQuery(created, { q: mediaId.slice(0, 6) })).toBe(false);
  });
});

// Spec contract. Asserts ONLY what `pnpm generate:openapi` provably emits for
// these zod schemas — the operation, its path parameter, the 404/400 responses,
// the `mediaId` search parameter and the described search behaviour. Keywords
// the generator does not emit (`readOnly`, `pattern`, `example`) are
// deliberately not asserted: openapi.json is regenerated and committed on every
// push to main (.github/workflows/update-openapi.yml), so anything hand-written
// would be erased and fail this test on the next unrelated PR.
describe('openapi.json documents the Media ID lookup and search behaviour (issue #1368)', () => {
  const spec = JSON.parse(
    readFileSync(new URL('../openapi.json', import.meta.url), 'utf8')
  ) as Record<string, any>;

  it('publishes GET /api/v1/assets/by-media-id/{mediaId} with its parameter and 404', () => {
    const op = spec.paths['/api/v1/assets/by-media-id/{mediaId}'].get;
    expect(typeof op.summary).toBe('string');
    expect(op.description).toMatch(/case-insensitive/i);
    expect(op.description).toMatch(/workspace/i);

    const param = op.parameters.find((p: any) => p.name === 'mediaId');
    expect(param).toBeDefined();
    expect(param.in).toBe('path');
    expect(param.required).toBe(true);
    expect(param.schema.type).toBe('string');

    // 200 carries the asset envelope (including its mediaId), 404 and 400 the
    // shared error envelope.
    const ok = op.responses['200'].content['application/json'].schema;
    expect(ok.properties.id).toBeDefined();
    expect(ok.properties.mediaId).toBeDefined();
    const notFound = op.responses['404'].content['application/json'].schema;
    expect(notFound.properties.error).toBeDefined();
    expect(op.responses['400']).toBeDefined();
  });

  it('documents the Media ID search behaviour on GET /api/v1/search/', () => {
    const op = spec.paths['/api/v1/search/'].get;
    const mediaId = op.parameters.find((p: any) => p.name === 'mediaId');
    expect(mediaId).toBeDefined();
    expect(mediaId.in).toBe('query');
    expect(mediaId.required).toBe(false);
    expect(mediaId.schema.type).toBe('string');
    expect(mediaId.description).toMatch(/exact/i);

    const q = op.parameters.find((p: any) => p.name === 'q');
    expect(q.description).toMatch(/media id/i);

    // The hit projection exposes the matched identifier.
    const hit = op.responses['200'].content['application/json'].schema.properties.assets.items;
    expect(hit.properties.mediaId).toBeDefined();
    expect(hit.properties.mediaId.type).toBe('string');
  });
});
