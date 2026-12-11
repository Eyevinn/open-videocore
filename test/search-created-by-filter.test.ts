// Creator filtering on the search endpoint — `?createdBy=` (issue #1371).
//
// Covers the three cases the issue requires, on BOTH backends:
//   1. single value   — `?createdBy=u-1` returns only that principal's assets;
//   2. repeated value — `?createdBy=u-1&createdBy=u-2` returns assets from
//                       either principal (OR within the parameter);
//   3. null creator   — an asset with no recorded creator never matches, not
//                       even when its creator field is asked for by every other
//                       means, and it is still returned by an unfiltered search
//                       (so the exclusion is the filter's doing, not a
//                       disappearing fixture).
//
// The CouchDB half runs against a StackCouch fake that evaluates the Mango
// subset the repository actually emits (dotted paths plus `$eq`/`$in`/`$gte`/
// `$lte`/`$elemMatch`), so the pushed-down selector is proven to select the
// right documents rather than merely being the shape we happened to write —
// the same guard test/search-status-date-range.test.ts puts on issue #345's
// selector bug, and the reason the null-creator case is meaningful here: a
// document with no `administrative.createdBy` block must fail the condition
// operator, matching CouchDB's rule that the field has to exist.
//
// CONTRACTS verified (nothing here is assumed):
//   - `SearchQuery.createdBy` (`string[] | undefined`) and `matchesCreatedBy`
//     — src/data/search-repo.ts
//   - `CreateAssetInput.createdBy`, `CreatedBy` (`{ id: string; name?: string }`)
//     and `createdByFor` — src/data/asset-repo.ts
//   - persisted `administrative.createdBy` (`CreatedBySchema`)
//     — src/data/asset-document.ts
//   - the `createdBy` member of the search hit (`assetSchema.createdBy`,
//     `{ id, name? } | null` with `.default(null)`) — src/routes/search.ts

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
      const map: Record<string, string> = { 'token-a': 'workspace-a' };
      const ws = token ? map[token] : undefined;
      if (!ws) throw new actual.AuthError('invalid token');
      return ws;
    })
  };
});

import { registerAuth } from '../src/auth/middleware.js';
import { searchRouter } from '../src/routes/search.js';
import { InMemoryAssetRepository, type CreatedBy } from '../src/data/asset-repo.js';
import { InMemorySearchRepository } from '../src/data/inmemory-search-repo.js';
import { InMemoryCollectionRepository } from '../src/data/inmemory-collection-repo.js';
import { CouchAssetRepository } from '../src/data/couch-asset-repo.js';
import { CouchSearchRepository } from '../src/data/couch-search-repo.js';
import type { StoredDoc, StackCouch } from '../src/data/couchdb.js';

const A = { authorization: 'Bearer token-a' };

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// Two assets from one principal, one from a second, and one with NO recorded
// creator — the pre-#1369 / no-resolvable-principal shape, which is `createdBy`
// simply absent on the create input (normalizeCreatedBy maps absent/null/blank
// onto a stored `null`). The free-text term "harbour" deliberately straddles
// two different creators so an ANDed `q` + `createdBy` query is a real
// intersection rather than a subset of one tier.
const FIXTURES: Array<{ name: string; description: string; createdBy?: CreatedBy }> = [
  {
    name: 'Harbour timelapse',
    description: 'morning light over the quay',
    createdBy: { id: 'u-1', name: 'Alice Example' }
  },
  {
    name: 'Quayside interview',
    description: 'dockworker interview',
    createdBy: { id: 'u-1' }
  },
  {
    name: 'Harbour drone pass',
    description: 'canopy flyover',
    createdBy: { id: 'u-2', name: 'Bo Example' }
  },
  {
    name: 'Legacy archive reel',
    description: 'ingested before creators were recorded'
  }
];

// ---------------------------------------------------------------------------
// In-memory backend
// ---------------------------------------------------------------------------

async function seedInMemoryRepo(): Promise<InMemoryAssetRepository> {
  const repo = new InMemoryAssetRepository();
  for (const f of FIXTURES) {
    await repo.create({
      name: f.name,
      description: f.description,
      ...(f.createdBy ? { createdBy: f.createdBy } : {})
    });
  }
  return repo;
}

async function buildInMemoryApp(repo: InMemoryAssetRepository): Promise<FastifyInstance> {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerAuth(app);
  await app.register(searchRouter, {
    prefix: '/api/v1/search',
    repository: new InMemorySearchRepository(repo)
  });
  await app.ready();
  return app;
}

// ---------------------------------------------------------------------------
// CouchDB backend — a StackCouch fake that evaluates the emitted Mango subset
// ---------------------------------------------------------------------------

function readPath(doc: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, part) => {
    if (acc === null || typeof acc !== 'object') return undefined;
    return (acc as Record<string, unknown>)[part];
  }, doc);
}

// Evaluates exactly the operators the repositories emit, including CouchDB's
// rule that the field must EXIST in the document for a condition operator to
// match — which is what makes an asset with no `administrative.createdBy` block
// unselectable by `$in`.
function matchesCondition(value: unknown, condition: unknown): boolean {
  if (condition === null || typeof condition !== 'object') {
    return value === condition;
  }
  for (const [op, arg] of Object.entries(condition as Record<string, unknown>)) {
    switch (op) {
      case '$eq':
        if (value !== arg) return false;
        break;
      case '$in':
        if (value === undefined || !(arg as unknown[]).includes(value)) return false;
        break;
      case '$gte':
        if (value === undefined || !(value >= (arg as string))) return false;
        break;
      case '$lte':
        if (value === undefined || !(value <= (arg as string))) return false;
        break;
      case '$elemMatch': {
        if (!Array.isArray(value)) return false;
        if (!value.some((v) => matchesCondition(v, arg))) return false;
        break;
      }
      default:
        throw new Error(`fake couch: unsupported Mango operator ${op}`);
    }
  }
  return true;
}

class MangoFakeCouch {
  readonly docs = new Map<string, StoredDoc>();
  // Every selector this fake was asked to evaluate, so a test can assert on the
  // push-down shape as well as on its effect.
  readonly selectors: Array<Record<string, unknown>> = [];
  private rev = 0;

  async put(localId: string, body: Record<string, unknown>): Promise<{ id: string; rev: string }> {
    this.rev += 1;
    const rev = `${this.rev}-x`;
    this.docs.set(localId, { ...body, _id: localId, _rev: rev } as StoredDoc);
    return { id: localId, rev };
  }

  async get(localId: string): Promise<StoredDoc | undefined> {
    const d = this.docs.get(localId);
    return d ? { ...d } : undefined;
  }

  private select(selector: Record<string, unknown>): StoredDoc[] {
    this.selectors.push(selector);
    return [...this.docs.values()].filter((doc) =>
      Object.entries(selector).every(([field, condition]) =>
        matchesCondition(readPath(doc as unknown as Record<string, unknown>, field), condition)
      )
    );
  }

  async find(
    selector: Record<string, unknown>,
    opts: { limit?: number; skip?: number } = {}
  ): Promise<StoredDoc[]> {
    const all = this.select(selector).sort((a, b) => String(a._id).localeCompare(String(b._id)));
    const skip = opts.skip ?? 0;
    return all.slice(skip, skip + (opts.limit ?? all.length)).map((d) => ({ ...d }));
  }

  async count(selector: Record<string, unknown>): Promise<number> {
    return this.select(selector).length;
  }

  async remove(localId: string): Promise<void> {
    this.docs.delete(localId);
  }
}

async function seedCouch(): Promise<MangoFakeCouch> {
  const couch = new MangoFakeCouch();
  const repo = new CouchAssetRepository(() => couch as unknown as StackCouch);
  for (const f of FIXTURES) {
    await repo.create({
      name: f.name,
      description: f.description,
      ...(f.createdBy ? { createdBy: f.createdBy } : {})
    });
  }
  // Drop the selectors recorded during seeding so assertions see only the
  // selectors emitted by the queries under test.
  couch.selectors.length = 0;
  return couch;
}

async function buildCouchApp(couch: MangoFakeCouch): Promise<FastifyInstance> {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerAuth(app);
  await app.register(searchRouter, {
    prefix: '/api/v1/search',
    repository: new CouchSearchRepository(() => couch as unknown as StackCouch)
  });
  await app.ready();
  return app;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

function names(items: Array<{ name: string }>): string[] {
  return items.map((i) => i.name).sort();
}

describe('search ?createdBy= creator filter (issue #1371)', () => {
  describe.each([
    ['in-memory', async () => buildInMemoryApp(await seedInMemoryRepo())],
    ['couchdb', async () => buildCouchApp(await seedCouch())]
  ] as const)('%s backend', (backend, build) => {
    let app: FastifyInstance;

    beforeEach(async () => {
      app = await build();
    });

    // Acceptance 1: ?createdBy=u-1 returns only that user's assets.
    it('returns only the assets created by a single requested principal', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/search/?createdBy=u-1',
        headers: A
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(names(body.assets)).toEqual(['Harbour timelapse', 'Quayside interview']);
      // The filter narrows the whole matched set, so it narrows `total` too —
      // not just the page in hand.
      expect(body.total).toBe(2);
      // Every hit reports the creator that was asked for, on the published
      // `{ id, name? } | null` shape.
      for (const hit of body.assets) {
        expect(hit.createdBy).not.toBeNull();
        expect(hit.createdBy.id).toBe('u-1');
      }
      // The display name travels with the hit when one was recorded and is
      // absent when none was — it is never matched, only carried.
      const named = body.assets.find((a: { name: string }) => a.name === 'Harbour timelapse');
      expect(named.createdBy).toEqual({ id: 'u-1', name: 'Alice Example' });
      const unnamed = body.assets.find((a: { name: string }) => a.name === 'Quayside interview');
      expect(unnamed.createdBy).toEqual({ id: 'u-1' });
    });

    // Acceptance 2: ?createdBy=u-1&createdBy=u-2 returns assets from either user.
    it('ORs repeated values and returns the assets of either principal', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/search/?createdBy=u-1&createdBy=u-2',
        headers: A
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(names(body.assets)).toEqual([
        'Harbour drone pass',
        'Harbour timelapse',
        'Quayside interview'
      ]);
      expect(body.total).toBe(3);
      // OR, not AND: an asset has exactly one creator, so an AND reading of the
      // repeated parameter could only ever answer with nothing.
      expect(body.assets.length).toBeGreaterThan(0);
    });

    it('is the union of the two single-value queries', async () => {
      const both = await app.inject({
        method: 'GET',
        url: '/api/v1/search/?createdBy=u-1&createdBy=u-2',
        headers: A
      });
      const first = await app.inject({
        method: 'GET',
        url: '/api/v1/search/?createdBy=u-1',
        headers: A
      });
      const second = await app.inject({
        method: 'GET',
        url: '/api/v1/search/?createdBy=u-2',
        headers: A
      });
      const union = [...first.json().assets, ...second.json().assets];
      expect(names(both.json().assets)).toEqual(names(union));
      expect(both.json().total).toBe(first.json().total + second.json().total);
    });

    // Null-creator case: the asset exists and is searchable, but no creator
    // filter can ever select it.
    it('never matches an asset whose createdBy is null', async () => {
      const unfiltered = await app.inject({
        method: 'GET',
        url: '/api/v1/search/',
        headers: A
      });
      expect(unfiltered.statusCode).toBe(200);
      const legacy = unfiltered
        .json()
        .assets.find((a: { name: string }) => a.name === 'Legacy archive reel');
      // Precondition: the fixture is in the index and publishes `null`.
      expect(legacy).toBeDefined();
      expect(legacy.createdBy).toBeNull();

      // It is excluded from every creator-filtered query, including the ones
      // that return its neighbours.
      for (const url of [
        '/api/v1/search/?createdBy=u-1',
        '/api/v1/search/?createdBy=u-1&createdBy=u-2',
        '/api/v1/search/?createdBy=null',
        '/api/v1/search/?createdBy=u-3'
      ]) {
        const res = await app.inject({ method: 'GET', url, headers: A });
        expect(res.statusCode).toBe(200);
        expect(names(res.json().assets)).not.toContain('Legacy archive reel');
      }

      // And asking for a principal that created nothing is an empty answer, not
      // an error and not "everything".
      const none = await app.inject({
        method: 'GET',
        url: '/api/v1/search/?createdBy=u-3',
        headers: A
      });
      expect(none.json().assets).toEqual([]);
      expect(none.json().total).toBe(0);
    });

    it('matches the creator id exactly and case-sensitively', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/search/?createdBy=U-1',
        headers: A
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().total).toBe(0);
    });

    it('does not match on the creator display name', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/search/?createdBy=Alice%20Example',
        headers: A
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().total).toBe(0);
    });

    it('ANDs the creator filter with free text', async () => {
      // `q=harbour` alone spans two creators; intersecting with one creator
      // leaves only that creator's harbour asset.
      const qOnly = await app.inject({
        method: 'GET',
        url: '/api/v1/search/?q=harbour',
        headers: A
      });
      expect(names(qOnly.json().assets)).toEqual(['Harbour drone pass', 'Harbour timelapse']);

      const both = await app.inject({
        method: 'GET',
        url: '/api/v1/search/?q=harbour&createdBy=u-1',
        headers: A
      });
      expect(both.statusCode).toBe(200);
      expect(names(both.json().assets)).toEqual(['Harbour timelapse']);
      expect(both.json().total).toBe(1);
    });

    it('treats a blank value as no filter at all', async () => {
      const blank = await app.inject({
        method: 'GET',
        url: '/api/v1/search/?createdBy=',
        headers: A
      });
      const unfiltered = await app.inject({ method: 'GET', url: '/api/v1/search/', headers: A });
      expect(blank.statusCode).toBe(200);
      expect(names(blank.json().assets)).toEqual(names(unfiltered.json().assets));
      expect(blank.json().total).toBe(unfiltered.json().total);
    });

    it('de-duplicates a repeated identical value', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/search/?createdBy=u-1&createdBy=u-1',
        headers: A
      });
      expect(res.statusCode).toBe(200);
      expect(names(res.json().assets)).toEqual(['Harbour timelapse', 'Quayside interview']);
      expect(res.json().total).toBe(2);
    });

    it('applies the filter before pagination, so it narrows every page', async () => {
      const first = await app.inject({
        method: 'GET',
        url: '/api/v1/search/?createdBy=u-1&pageSize=1&page=1',
        headers: A
      });
      const second = await app.inject({
        method: 'GET',
        url: '/api/v1/search/?createdBy=u-1&pageSize=1&page=2',
        headers: A
      });
      expect(first.json().total).toBe(2);
      expect(second.json().total).toBe(2);
      expect(first.json().assets).toHaveLength(1);
      expect(second.json().assets).toHaveLength(1);
      const seen = [...first.json().assets, ...second.json().assets];
      expect(names(seen)).toEqual(['Harbour timelapse', 'Quayside interview']);
      for (const hit of seen) {
        expect(hit.createdBy.id).toBe('u-1');
      }
    });

    it('rejects more creator values than the documented bound', async () => {
      const tooMany = Array.from({ length: 51 }, (_, i) => `createdBy=u-${i}`).join('&');
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/search/?${tooMany}`,
        headers: A
      });
      expect(res.statusCode).toBe(400);
    });

    it(`answers the ${backend} backend identically for the acceptance queries`, async () => {
      // Guard against the two backends drifting: the shared matcher is the only
      // definition of "matches a creator", so the same query must answer the
      // same set whichever repository served it.
      const single = await app.inject({
        method: 'GET',
        url: '/api/v1/search/?createdBy=u-2',
        headers: A
      });
      expect(names(single.json().assets)).toEqual(['Harbour drone pass']);
      expect(single.json().total).toBe(1);
    });
  });

  // The CouchDB push-down specifically: the selector must address the field the
  // document really carries (`administrative.createdBy.id`) and express the OR
  // as one `$in`. Asserted on the selector AND on its effect, because issue
  // #345's bug was a well-shaped selector that matched zero documents.
  describe('couchdb push-down', () => {
    it('pushes the creator filter down as $in on administrative.createdBy.id', async () => {
      const couch = await seedCouch();
      const app = await buildCouchApp(couch);
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/search/?createdBy=u-1&createdBy=u-2',
        headers: A
      });
      expect(res.statusCode).toBe(200);
      expect(names(res.json().assets)).toEqual([
        'Harbour drone pass',
        'Harbour timelapse',
        'Quayside interview'
      ]);
      const selector = couch.selectors.find((s) => 'administrative.createdBy.id' in s);
      expect(selector).toBeDefined();
      expect(selector?.['administrative.createdBy.id']).toEqual({ $in: ['u-1', 'u-2'] });
    });

    it('emits no creator selector when the parameter is absent', async () => {
      const couch = await seedCouch();
      const app = await buildCouchApp(couch);
      const res = await app.inject({ method: 'GET', url: '/api/v1/search/?q=harbour', headers: A });
      expect(res.statusCode).toBe(200);
      expect(couch.selectors.some((s) => 'administrative.createdBy.id' in s)).toBe(false);
    });
  });

  // Asset-only, like `status` and `mediaId`: a collection carries no creator, so
  // a creator-filtered query is not asking for collections.
  describe('collection hits', () => {
    it('excludes every collection hit when a creator is requested', async () => {
      const assets = await seedInMemoryRepo();
      const collections = new InMemoryCollectionRepository();
      await collections.create({ name: 'Harbour collection' });
      const app = Fastify();
      app.setValidatorCompiler(validatorCompiler);
      app.setSerializerCompiler(serializerCompiler);
      registerAuth(app);
      await app.register(searchRouter, {
        prefix: '/api/v1/search',
        repository: new InMemorySearchRepository(assets, collections)
      });
      await app.ready();

      const unfiltered = await app.inject({ method: 'GET', url: '/api/v1/search/', headers: A });
      expect(unfiltered.json().collectionTotal).toBe(1);

      const filtered = await app.inject({
        method: 'GET',
        url: '/api/v1/search/?createdBy=u-1',
        headers: A
      });
      expect(filtered.statusCode).toBe(200);
      expect(filtered.json().collections).toEqual([]);
      expect(filtered.json().collectionTotal).toBe(0);
      // The asset side is unaffected by the collection exclusion.
      expect(names(filtered.json().assets)).toEqual([
        'Harbour timelapse',
        'Quayside interview'
      ]);
    });
  });
});
