// Server-side sort on GET /api/v1/search/ (issue #1356).
//
// Verified contract (CLAUDE.md rule 7):
//   - Query parameters: `sort`, `order` — src/routes/search.ts
//     `searchQuerySchema`, declared as `z.enum(SEARCH_SORT_FIELDS)` and
//     `z.enum(SEARCH_SORT_ORDERS)`.
//   - Shared enums + comparator: src/data/search-repo.ts
//     `SEARCH_SORT_FIELDS` (['title','createdAt','updatedAt','duration']),
//     `SEARCH_SORT_ORDERS` (['asc','desc']), `defaultSortOrder`,
//     `compareAssetsBySort`, `sortAssetHits`; `SearchQuery.sort` / `.order`.
//   - Sorted fields on the asset model: `Asset.name`, `Asset.createdAt`
//     (src/data/asset-repo.ts:858), `Asset.updatedAt` (asset-repo.ts:859) and
//     `Asset.technicalMetadata.durationSeconds` (asset-repo.ts:375
//     `TechnicalMetadata.durationSeconds`).
//   - Status filter combined with the sort: `ASSET_STATUSES`
//     (src/data/asset-repo.ts:42) via `searchQuerySchema.status`.
//   - Pagination the sort has to be stable across: `clampPage`/`clampPageSize`
//     and the `matched.slice(start, start + pageSize)` page slice in
//     src/data/inmemory-search-repo.ts `InMemorySearchRepository.search`.
//
// Exercised through the in-memory search repository, which shares
// `sortAssetHits` with the CouchDB backend (src/data/couch-search-repo.ts), so
// the ordering under test is backend-agnostic by construction.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
import { InMemoryAssetRepository, type Asset } from '../src/data/asset-repo.js';
import { InMemorySearchRepository } from '../src/data/inmemory-search-repo.js';
import {
  SEARCH_SORT_FIELDS,
  SEARCH_SORT_ORDERS,
  compareAssetsBySort,
  defaultSortOrder,
  sortAssetHits
} from '../src/data/search-repo.js';

const A = { authorization: 'Bearer token-a' };

type SeedSpec = {
  name: string;
  description?: string;
  status?: Asset['status'];
  durationSeconds?: number;
  createdAt?: string;
  updatedAt?: string;
};

// Seed through create(), then set the fields the public create() does not accept
// directly on the stored record — the same `store`-map technique
// test/search.test.ts uses for `tags`. Needed because `createdAt`/`updatedAt`
// are repository-assigned and three assets created in the same millisecond would
// not exercise an ordering at all.
async function seed(repo: InMemoryAssetRepository, spec: SeedSpec): Promise<Asset> {
  const created = await repo.create({ name: spec.name });
  if (spec.description) {
    await repo.update(created.id, { description: spec.description });
  }
  if (spec.durationSeconds !== undefined) {
    await repo.update(created.id, {
      technicalMetadata: {
        codec: 'h264',
        width: 1920,
        height: 1080,
        durationSeconds: spec.durationSeconds,
        bitrateBps: 5_000_000,
        containerFormat: 'mov,mp4,m4a',
        audioTracks: [],
        extractedAt: '2024-01-01T00:00:00.000Z'
      }
    });
  }
  const store = (repo as unknown as { store: Map<string, Asset> }).store;
  const stored = store.get(created.id) as Asset;
  if (spec.status) {
    (stored as { status: Asset['status'] }).status = spec.status;
  }
  if (spec.createdAt) {
    (stored as { createdAt: string }).createdAt = spec.createdAt;
  }
  if (spec.updatedAt) {
    (stored as { updatedAt: string }).updatedAt = spec.updatedAt;
  }
  store.set(created.id, stored);
  return stored;
}

async function buildApp(repo: InMemoryAssetRepository): Promise<FastifyInstance> {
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

async function names(app: FastifyInstance, url: string): Promise<string[]> {
  const res = await app.inject({ method: 'GET', url, headers: A });
  expect(res.statusCode).toBe(200);
  return res.json().assets.map((a: { name: string }) => a.name);
}

// Five assets with deliberately interleaved orderings: title order, createdAt
// order, updatedAt order and duration order are all DIFFERENT, so a test that
// passes for one field cannot pass by accident for another. Titles mix case so
// the case-insensitive rule is observable ('apple pie' must lead 'Banana', not
// trail every upper-case title the way a code-unit sort would place it).
const SEED: SeedSpec[] = [
  {
    name: 'delta report',
    description: 'library item',
    createdAt: '2024-03-01T00:00:00.000Z',
    updatedAt: '2024-06-05T00:00:00.000Z',
    durationSeconds: 30
  },
  {
    name: 'apple pie',
    description: 'library item',
    createdAt: '2024-05-01T00:00:00.000Z',
    updatedAt: '2024-06-01T00:00:00.000Z',
    durationSeconds: 120
  },
  {
    name: 'Banana split',
    description: 'library item',
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-06-04T00:00:00.000Z',
    durationSeconds: 5
  },
  {
    name: 'Echo chamber',
    description: 'library item',
    createdAt: '2024-04-01T00:00:00.000Z',
    updatedAt: '2024-06-02T00:00:00.000Z'
    // No technicalMetadata at all: no duration, so it must sort LAST in both
    // directions of `sort=duration`.
  },
  {
    name: 'carousel',
    description: 'library item',
    createdAt: '2024-02-01T00:00:00.000Z',
    updatedAt: '2024-06-03T00:00:00.000Z',
    durationSeconds: 60
  }
];

const BY_TITLE_ASC = ['apple pie', 'Banana split', 'carousel', 'delta report', 'Echo chamber'];
const BY_CREATED_DESC = ['apple pie', 'Echo chamber', 'delta report', 'carousel', 'Banana split'];
const BY_UPDATED_DESC = ['delta report', 'Banana split', 'carousel', 'Echo chamber', 'apple pie'];
const BY_DURATION_DESC = ['apple pie', 'carousel', 'delta report', 'Banana split', 'Echo chamber'];

describe('search sort/order (issue #1356)', () => {
  let repo: InMemoryAssetRepository;
  let app: FastifyInstance;

  beforeEach(async () => {
    repo = new InMemoryAssetRepository();
    for (const spec of SEED) {
      await seed(repo, spec);
    }
    app = await buildApp(repo);
  });

  // Acceptance criterion 1: a paged title sort is stable and partitions the set.
  it('pages a title sort without repeating or dropping an item', async () => {
    const page1 = await names(app, '/api/v1/search?sort=title&order=asc&page=1&pageSize=2');
    const page2 = await names(app, '/api/v1/search?sort=title&order=asc&page=2&pageSize=2');
    const page3 = await names(app, '/api/v1/search?sort=title&order=asc&page=3&pageSize=2');
    expect(page1).toEqual(BY_TITLE_ASC.slice(0, 2));
    expect(page2).toEqual(BY_TITLE_ASC.slice(2, 4));
    expect(page3).toEqual(BY_TITLE_ASC.slice(4));
    // No item on two pages, and every item on exactly one.
    const all = [...page1, ...page2, ...page3];
    expect(new Set(all).size).toBe(all.length);
    expect([...all].sort()).toEqual([...BY_TITLE_ASC].sort());
  });

  it('keeps ties on a stable, id-broken order across pages', async () => {
    // Four assets sharing one updatedAt: only the id tie-break can decide the
    // order, and it must decide it the same way on every request.
    const tied = new InMemoryAssetRepository();
    for (const name of ['one', 'two', 'three', 'four']) {
      await seed(tied, { name, updatedAt: '2024-07-01T00:00:00.000Z' });
    }
    const tiedApp = await buildApp(tied);
    const first = await names(tiedApp, '/api/v1/search?sort=updatedAt&page=1&pageSize=2');
    const second = await names(tiedApp, '/api/v1/search?sort=updatedAt&page=2&pageSize=2');
    expect(new Set([...first, ...second]).size).toBe(4);
    // Repeating the same request answers identically (deterministic order).
    expect(await names(tiedApp, '/api/v1/search?sort=updatedAt&page=1&pageSize=2')).toEqual(first);
    const ids = (
      await tiedApp.inject({
        method: 'GET',
        url: '/api/v1/search?sort=updatedAt&pageSize=10',
        headers: A
      })
    ).json().assets.map((a: { id: string }) => a.id);
    expect(ids).toEqual([...ids].sort());
  });

  // Acceptance criterion 2: all four fields, both directions.
  it('sorts each field in both directions', async () => {
    expect(await names(app, '/api/v1/search?sort=title&order=asc&pageSize=10')).toEqual(
      BY_TITLE_ASC
    );
    expect(await names(app, '/api/v1/search?sort=title&order=desc&pageSize=10')).toEqual(
      [...BY_TITLE_ASC].reverse()
    );
    expect(await names(app, '/api/v1/search?sort=createdAt&order=desc&pageSize=10')).toEqual(
      BY_CREATED_DESC
    );
    expect(await names(app, '/api/v1/search?sort=createdAt&order=asc&pageSize=10')).toEqual(
      [...BY_CREATED_DESC].reverse()
    );
    expect(await names(app, '/api/v1/search?sort=updatedAt&order=desc&pageSize=10')).toEqual(
      BY_UPDATED_DESC
    );
    expect(await names(app, '/api/v1/search?sort=updatedAt&order=asc&pageSize=10')).toEqual(
      [...BY_UPDATED_DESC].reverse()
    );
    expect(await names(app, '/api/v1/search?sort=duration&order=desc&pageSize=10')).toEqual(
      BY_DURATION_DESC
    );
  });

  it('sorts case-insensitively on title', async () => {
    // A code-unit sort would answer Banana, Echo, apple, carousel, delta.
    expect(await names(app, '/api/v1/search?sort=title&pageSize=10')).toEqual(BY_TITLE_ASC);
  });

  it('sorts an asset with no duration last in both directions', async () => {
    const desc = await names(app, '/api/v1/search?sort=duration&order=desc&pageSize=10');
    const asc = await names(app, '/api/v1/search?sort=duration&order=asc&pageSize=10');
    expect(desc[desc.length - 1]).toBe('Echo chamber');
    expect(asc[asc.length - 1]).toBe('Echo chamber');
    // The assets that DO have a duration are simply reversed between the two.
    expect(asc.slice(0, 4)).toEqual(desc.slice(0, 4).reverse());
  });

  it('applies the per-field default direction when order is omitted', async () => {
    expect(await names(app, '/api/v1/search?sort=title&pageSize=10')).toEqual(BY_TITLE_ASC);
    expect(await names(app, '/api/v1/search?sort=createdAt&pageSize=10')).toEqual(BY_CREATED_DESC);
    expect(await names(app, '/api/v1/search?sort=updatedAt&pageSize=10')).toEqual(BY_UPDATED_DESC);
    expect(await names(app, '/api/v1/search?sort=duration&pageSize=10')).toEqual(BY_DURATION_DESC);
    expect(defaultSortOrder('title')).toBe('asc');
    expect(defaultSortOrder('createdAt')).toBe('desc');
    expect(defaultSortOrder('updatedAt')).toBe('desc');
    expect(defaultSortOrder('duration')).toBe('desc');
  });

  it('combines the sort with q and status', async () => {
    await seed(repo, {
      name: 'zulu archive',
      description: 'library item',
      status: 'archived',
      createdAt: '2024-07-01T00:00:00.000Z',
      updatedAt: '2024-07-01T00:00:00.000Z',
      durationSeconds: 1
    });
    await seed(repo, {
      name: 'alpha archive',
      description: 'library item',
      status: 'archived',
      createdAt: '2024-07-02T00:00:00.000Z',
      updatedAt: '2024-07-02T00:00:00.000Z',
      durationSeconds: 999
    });
    // `q` narrows, then the sort orders what is left.
    expect(await names(app, '/api/v1/search?q=archive&sort=title&order=asc&pageSize=10')).toEqual([
      'alpha archive',
      'zulu archive'
    ]);
    expect(await names(app, '/api/v1/search?q=archive&sort=duration&order=desc&pageSize=10')).toEqual(
      ['alpha archive', 'zulu archive']
    );
    // `status` narrows to the same two, sorted by date.
    expect(
      await names(app, '/api/v1/search?status=archived&sort=createdAt&order=asc&pageSize=10')
    ).toEqual(['zulu archive', 'alpha archive']);
    // The sort is applied to the whole FILTERED set before the page slice, so a
    // page of a filtered sort is still a continuation.
    expect(
      await names(app, '/api/v1/search?status=archived&sort=title&order=asc&page=2&pageSize=1')
    ).toEqual(['zulu archive']);
    // Narrowed `total` is unaffected by the sort.
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/search?status=archived&sort=title',
      headers: A
    });
    expect(res.json().total).toBe(2);
  });

  // Acceptance criterion 3: an invalid value is a 400, not a silent fallback.
  it('rejects an invalid sort or order with 400', async () => {
    for (const url of [
      '/api/v1/search?sort=name',
      '/api/v1/search?sort=TITLE',
      '/api/v1/search?sort=',
      '/api/v1/search?sort=title&order=ascending',
      '/api/v1/search?sort=title&order=DESC'
    ]) {
      const res = await app.inject({ method: 'GET', url, headers: A });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toHaveProperty('message');
    }
  });

  // Backward compatibility: no `sort` means the order is whatever it was.
  it('leaves the default order unchanged when sort is omitted', async () => {
    // The pre-#1356 default: whatever order the repository's own listing
    // produces (InMemoryAssetRepository.list, src/data/asset-repo.ts — ascending
    // createdAt), NOT a sort this change introduces.
    const unsorted = await names(app, '/api/v1/search?pageSize=10');
    expect(unsorted).toEqual([...BY_CREATED_DESC].reverse());
    expect(unsorted).not.toEqual(BY_TITLE_ASC);
    // `order` alone does not reorder anything.
    expect(await names(app, '/api/v1/search?order=asc&pageSize=10')).toEqual(unsorted);
    expect(await names(app, '/api/v1/search?order=desc&pageSize=10')).toEqual(unsorted);
    expect(sortAssetHits([], {})).toEqual([]);
  });

  it('exposes one shared enum pair for the wire contract and the comparator', () => {
    expect([...SEARCH_SORT_FIELDS]).toEqual(['title', 'createdAt', 'updatedAt', 'duration']);
    expect([...SEARCH_SORT_ORDERS]).toEqual(['asc', 'desc']);
  });

  // Acceptance criterion 4: the generated spec documents both parameters.
  it('documents sort and order on GET /api/v1/search/ in the generated spec', () => {
    const spec = JSON.parse(
      readFileSync(resolve(process.cwd(), 'openapi.json'), 'utf8')
    ) as {
      paths: Record<
        string,
        {
          get: {
            parameters: { name: string; in: string; required?: boolean; schema: { enum?: string[] } }[];
          };
        }
      >;
    };
    const params = spec.paths['/api/v1/search/'].get.parameters;
    const sort = params.find((p) => p.name === 'sort');
    const order = params.find((p) => p.name === 'order');
    expect(sort?.in).toBe('query');
    expect(sort?.required).toBe(false);
    expect(sort?.schema.enum).toEqual(['title', 'createdAt', 'updatedAt', 'duration']);
    expect(order?.in).toBe('query');
    expect(order?.required).toBe(false);
    expect(order?.schema.enum).toEqual(['asc', 'desc']);
  });

  it('breaks a comparator tie on id ascending regardless of order', () => {
    const base = { name: 'same', createdAt: 'x', updatedAt: 'x' };
    const a = { ...base, id: 'aaa' } as unknown as Asset;
    const b = { ...base, id: 'bbb' } as unknown as Asset;
    expect(compareAssetsBySort(a, b, 'title', 'asc')).toBeLessThan(0);
    expect(compareAssetsBySort(a, b, 'title', 'desc')).toBeLessThan(0);
    expect(compareAssetsBySort(a, b, 'duration', 'asc')).toBeLessThan(0);
    expect(compareAssetsBySort(a, b, 'duration', 'desc')).toBeLessThan(0);
  });
});
