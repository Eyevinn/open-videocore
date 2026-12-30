// Per-tag provenance through the real tag routes (issue #1360).
//
// Contract sources verified before writing these tests (CLAUDE.md rule 7):
//   - Routes under test: `POST /:id/tags` (body `{ tags: string[] }`),
//     `DELETE /:id/tags/:tag`, `PATCH /:id` (body `updateSchema`, whose `tags`
//     REPLACES the list wholesale) — src/routes/assets.ts.
//   - Actor identity: `ResolvedPrincipal.principal` / `OPERATOR_PRINCIPAL.kind`
//     and `registerPrincipal` — src/auth/principal.ts. ADR-018 decision 1 /
//     #551: there is one deployment-wide operator principal and no downstream
//     per-request user identity, so 'operator' is the honest `addedBy`.
//   - Storage: `Asset.tagProvenance` + `tagProvenanceFor` — src/data/asset-repo.ts.
//
// The provenance map is read back from the repository rather than from the HTTP
// body: this slice stores provenance, it does not change any response shape.

import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';

import { assetsRouter } from './assets.js';
import { OPERATOR_PRINCIPAL, registerPrincipal } from '../auth/principal.js';
import { InMemoryAssetRepository, tagProvenanceFor } from '../data/asset-repo.js';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

async function buildApp(repo: InMemoryAssetRepository) {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  // Same registration as production (src/main.ts): the principal hook resolves
  // the single operator principal on every request.
  registerPrincipal(app, { trustRoleHeader: false });
  await app.register(assetsRouter, { prefix: '/api/v1/assets', repository: repo });
  await app.ready();
  return app;
}

describe('tag provenance via the tag routes', () => {
  it('records the acting principal and the time for a newly added tag', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo);
    const asset = await repo.create({ name: 'clip' });

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/assets/${asset.id}/tags`,
      payload: { tags: ['news'] }
    });
    expect(res.statusCode).toBe(200);

    const stored = await repo.get(asset.id);
    expect(stored?.tags).toEqual(['news']);
    const provenance = tagProvenanceFor(stored!);
    expect(provenance.news.addedBy).toBe(OPERATOR_PRINCIPAL.kind);
    expect(provenance.news.addedAt).toMatch(ISO);
    await app.close();
  });

  it('leaves provenance unchanged when the same tag is posted again', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo);
    const asset = await repo.create({ name: 'clip' });

    await app.inject({
      method: 'POST',
      url: `/api/v1/assets/${asset.id}/tags`,
      payload: { tags: ['news'] }
    });
    const first = tagProvenanceFor((await repo.get(asset.id))!);

    const again = await app.inject({
      method: 'POST',
      url: `/api/v1/assets/${asset.id}/tags`,
      payload: { tags: ['news', 'sport'] }
    });
    expect(again.statusCode).toBe(200);

    const after = tagProvenanceFor((await repo.get(asset.id))!);
    expect(after.news).toEqual(first.news);
    expect(after.sport.addedBy).toBe(OPERATOR_PRINCIPAL.kind);
    await app.close();
  });

  it('removes a tag provenance when the tag is deleted', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo);
    const asset = await repo.create({ name: 'clip' });
    await app.inject({
      method: 'POST',
      url: `/api/v1/assets/${asset.id}/tags`,
      payload: { tags: ['news', 'sport'] }
    });

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/assets/${asset.id}/tags/news`
    });
    expect(res.statusCode).toBe(200);

    const stored = await repo.get(asset.id);
    expect(stored?.tags).toEqual(['sport']);
    expect(stored?.tagProvenance && 'news' in stored.tagProvenance).toBe(false);
    expect(Object.keys(tagProvenanceFor(stored!))).toEqual(['sport']);
    await app.close();
  });

  it('keeps provenance for tags that survive a PATCH and stamps the new ones', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo);
    const asset = await repo.create({ name: 'clip' });
    await app.inject({
      method: 'POST',
      url: `/api/v1/assets/${asset.id}/tags`,
      payload: { tags: ['news', 'sport'] }
    });
    const before = tagProvenanceFor((await repo.get(asset.id))!);

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/assets/${asset.id}`,
      payload: { tags: ['news', 'weather'] }
    });
    expect(res.statusCode).toBe(200);

    const stored = await repo.get(asset.id);
    expect(stored?.tags).toEqual(['news', 'weather']);
    const after = tagProvenanceFor(stored!);
    expect(after.news).toEqual(before.news);
    expect(after.weather.addedBy).toBe(OPERATOR_PRINCIPAL.kind);
    expect(after.weather.addedAt).toMatch(ISO);
    expect(after.sport).toBeUndefined();
    await app.close();
  });

  it('does not disturb tags or provenance on a PATCH that carries no tags', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo);
    const asset = await repo.create({ name: 'clip' });
    await app.inject({
      method: 'POST',
      url: `/api/v1/assets/${asset.id}/tags`,
      payload: { tags: ['news'] }
    });
    const before = tagProvenanceFor((await repo.get(asset.id))!);

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/assets/${asset.id}`,
      payload: { name: 'clip-renamed' }
    });
    expect(res.statusCode).toBe(200);

    const stored = await repo.get(asset.id);
    expect(stored?.tags).toEqual(['news']);
    expect(tagProvenanceFor(stored!)).toEqual(before);
    await app.close();
  });

  // Creation path (CONTRACT: `POST /` body `createSchema` with `tags: tagsSchema`,
  // src/routes/assets.ts; `CreateAssetInput.tagsAddedBy`, src/data/asset-repo.ts:872).
  // Acceptance bullet of #1360: "Adding a tag that is new on the asset records
  // the actor and the time" — a tag supplied at creation is new by definition.
  it('records the acting principal for tags supplied on POST /api/v1/assets', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/assets',
      payload: { name: 'clip', tags: ['news', 'sport'] }
    });
    expect(res.statusCode).toBe(201);
    const created = res.json() as { id: string };

    const stored = await repo.get(created.id);
    expect(stored?.tags).toEqual(['news', 'sport']);
    const provenance = tagProvenanceFor(stored!);
    expect(provenance.news.addedBy).toBe(OPERATOR_PRINCIPAL.kind);
    expect(provenance.news.addedAt).toMatch(ISO);
    expect(provenance.sport.addedBy).toBe(OPERATOR_PRINCIPAL.kind);
    expect(provenance.sport.addedAt).toMatch(ISO);
    await app.close();
  });

  it('leaves provenance absent when POST /api/v1/assets carries no tags', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/assets',
      payload: { name: 'clip' }
    });
    expect(res.statusCode).toBe(201);
    const created = res.json() as { id: string };

    const stored = await repo.get(created.id);
    expect(stored?.tagProvenance).toBeUndefined();
    await app.close();
  });

  // A tag may be any non-empty bounded string (CONTRACT: `tagSchema` =
  // `z.string().min(1).max(128)`, src/routes/assets.ts:509), so prototype member
  // names must round-trip through the route without 500ing or losing the entry.
  for (const hostile of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
    it(`accepts a tag named \`${hostile}\` on an asset that already carries provenance`, async () => {
      const repo = new InMemoryAssetRepository();
      const app = await buildApp(repo);
      const asset = await repo.create({ name: 'clip' });

      // First write gives the asset real provenance, which is the precondition
      // that made the unguarded prototype lookup reachable.
      const first = await app.inject({
        method: 'POST',
        url: `/api/v1/assets/${asset.id}/tags`,
        payload: { tags: ['news'] }
      });
      expect(first.statusCode).toBe(200);
      const newsBefore = tagProvenanceFor((await repo.get(asset.id))!).news;

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/assets/${asset.id}/tags`,
        payload: { tags: [hostile] }
      });
      expect(res.statusCode).toBe(200);

      const stored = await repo.get(asset.id);
      expect(stored?.tags).toEqual(['news', hostile]);
      const after = tagProvenanceFor(stored!);
      expect(after.news).toEqual(newsBefore);
      expect(after[hostile].addedBy).toBe(OPERATOR_PRINCIPAL.kind);
      expect(after[hostile].addedAt).toMatch(ISO);
      await app.close();
    });
  }
});
