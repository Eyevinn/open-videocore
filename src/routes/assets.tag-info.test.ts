// `tagInfo` on the asset read contract + provenance from the acting principal
// on `POST /:id/tags` (issue #1362).
//
// What is proven here:
//   1. two different principals attach tags through the real route and the asset
//      read reports each tag against the principal that attached it;
//   2. a duplicate add leaves the existing entry alone (idempotent);
//   3. a legacy asset — tags stored before per-tag provenance existed — reads
//      `addedBy: null` / `addedAt: null` and nothing fails on it;
//   4. `tags: string[]` is unchanged by all of the above;
//   5. a direct end-user caller cannot spoof the identity, and an invalid
//      identity header is ignored rather than rejected;
//   6. the published spec the CI regeneration produces carries both the
//      `tagInfo` schema and the `X-User-Id` header parameter.
//
// Contract symbols verified before writing (CLAUDE.md rule 7):
//   - Routes: `POST /:id/tags` (body `{ tags: string[] }`, headers
//     `tagWriteHeadersSchema`, 200 = `assetSchema`), `DELETE /:id/tags/:tag`,
//     `GET /:id`, `GET /` (200 = `listSchema`) — src/routes/assets.ts.
//   - Published field: `assetSchema.tagInfo` = `tagInfoSchema` =
//     `z.array(z.object({ tag: string, addedBy: string|null, addedAt: string|null }))`
//     `.optional()`, projected by `tagInfoFor` — src/routes/assets.ts.
//   - Storage + read helper: `Asset.tags`, `Asset.tagProvenance`,
//     `TagProvenance` = `{ addedBy: string | null; addedAt: string | null }`,
//     `tagProvenanceFor(asset)`, `applyTagProvenance` and
//     `UpdateAssetInput.tagsAddedBy` — src/data/asset-repo.ts; persisted at
//     `descriptive.tagProvenance` (`TagProvenanceSchema`, src/data/asset-document.ts).
//   - Identity + trust rule: `getActingPrincipal(request)` ->
//     `{ id, source, name }`, `USER_ID_HEADER` = 'x-user-id', `ROLE_HEADER`,
//     `OPERATOR_PRINCIPAL.kind`, `registerPrincipal(app, { trustRoleHeader })`
//     — src/auth/principal.ts.
//   - Spec generation: `jsonSchemaTransform` (fastify-type-provider-zod) +
//     `@fastify/swagger`, the same pair src/main.ts:335 wires and
//     scripts/generate-openapi.sh reads `/api-docs/json` from.

import { describe, it, expect } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifySwagger from '@fastify/swagger';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler
} from 'fastify-type-provider-zod';

import { assetsRouter } from './assets.js';
import {
  OPERATOR_PRINCIPAL,
  registerPrincipal,
  ROLE_HEADER,
  USER_ID_HEADER
} from '../auth/principal.js';
import {
  InMemoryAssetRepository,
  DEFAULT_LIMIT,
  type Asset,
  type AssetRepository
} from '../data/asset-repo.js';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

type TagInfoEntry = { tag: string; addedBy: string | null; addedAt: string | null };
type AssetBody = { id: string; name: string; tags?: string[]; tagInfo?: TagInfoEntry[] };

// `trustRoleHeader: true`  = the deployment is fronted by a trusted service
//                            caller, so a forwarded end-user identity is
//                            honoured (the production shape for a BFF).
// `trustRoleHeader: false` = every caller is a direct end-user caller, so the
//                            identity header is stripped at the boundary.
async function buildApp(repo: AssetRepository, trustRoleHeader: boolean): Promise<FastifyInstance> {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerPrincipal(app, { trustRoleHeader });
  await app.register(assetsRouter, { prefix: '/api/v1/assets', repository: repo });
  await app.ready();
  return app;
}

// Headers a trusted fronting service sends while acting for one end user.
function actingAs(userId: string): Record<string, string> {
  return { [ROLE_HEADER]: 'editor', [USER_ID_HEADER]: userId };
}

async function addTags(
  app: FastifyInstance,
  id: string,
  tags: string[],
  headers: Record<string, string> = {}
): Promise<AssetBody> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/assets/${id}/tags`,
    payload: { tags },
    headers
  });
  expect(res.statusCode).toBe(200);
  return res.json<AssetBody>();
}

async function readAsset(app: FastifyInstance, id: string): Promise<AssetBody> {
  const res = await app.inject({ method: 'GET', url: `/api/v1/assets/${id}` });
  expect(res.statusCode).toBe(200);
  return res.json<AssetBody>();
}

function entry(body: AssetBody, tag: string): TagInfoEntry {
  const found = body.tagInfo?.find((e) => e.tag === tag);
  expect(found).toBeDefined();
  return found as TagInfoEntry;
}

describe('tagInfo — two principals attach tags (#1362 acceptance 1)', () => {
  it('reports each tag against the principal that attached it', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true);
    const asset = await repo.create({ name: 'clip' });

    await addTags(app, asset.id, ['news'], actingAs('u-1'));
    await addTags(app, asset.id, ['sport'], actingAs('u-2'));

    const body = await readAsset(app, asset.id);
    expect(entry(body, 'news').addedBy).toBe('u-1');
    expect(entry(body, 'news').addedAt).toMatch(ISO);
    expect(entry(body, 'sport').addedBy).toBe('u-2');
    expect(entry(body, 'sport').addedAt).toMatch(ISO);
    await app.close();
  });

  it('leaves `tags` itself a plain string array in the same order', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true);
    const asset = await repo.create({ name: 'clip' });

    await addTags(app, asset.id, ['news'], actingAs('u-1'));
    await addTags(app, asset.id, ['sport'], actingAs('u-2'));

    const body = await readAsset(app, asset.id);
    expect(body.tags).toEqual(['news', 'sport']);
    // One entry per tag, in `tags` order, so a client can zip the two.
    expect(body.tagInfo?.map((e) => e.tag)).toEqual(body.tags);
    await app.close();
  });

  it('returns tagInfo from the list read too', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true);
    const asset = await repo.create({ name: 'clip' });
    await addTags(app, asset.id, ['news'], actingAs('u-1'));

    const res = await app.inject({ method: 'GET', url: '/api/v1/assets/' });
    expect(res.statusCode).toBe(200);
    const hit = res.json<{ items: AssetBody[] }>().items.find((a) => a.id === asset.id);
    expect(hit?.tags).toEqual(['news']);
    expect(entry(hit as AssetBody, 'news').addedBy).toBe('u-1');
    await app.close();
  });

  it('returns tagInfo in the POST /:id/tags response body itself', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true);
    const asset = await repo.create({ name: 'clip' });

    const body = await addTags(app, asset.id, ['news'], actingAs('u-1'));
    expect(entry(body, 'news').addedBy).toBe('u-1');
    await app.close();
  });

  it('omits tagInfo on an asset that carries no tags', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true);
    const asset = await repo.create({ name: 'clip' });

    const body = await readAsset(app, asset.id);
    expect(body.tags).toBeUndefined();
    expect(body.tagInfo).toBeUndefined();
    await app.close();
  });

  it('drops the entry for a tag removed through DELETE /:id/tags/:tag', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true);
    const asset = await repo.create({ name: 'clip' });
    await addTags(app, asset.id, ['news', 'sport'], actingAs('u-1'));

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/assets/${asset.id}/tags/news`
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<AssetBody>();
    expect(body.tags).toEqual(['sport']);
    expect(body.tagInfo?.map((e) => e.tag)).toEqual(['sport']);
    expect(entry(body, 'sport').addedBy).toBe('u-1');
    await app.close();
  });
});

describe('tagInfo — a duplicate add changes nothing (#1362 acceptance 2)', () => {
  it('keeps the original actor and time when another principal re-adds the tag', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true);
    const asset = await repo.create({ name: 'clip' });

    await addTags(app, asset.id, ['news'], actingAs('u-1'));
    const first = entry(await readAsset(app, asset.id), 'news');

    // u-2 posts the SAME tag again, plus a new one.
    await addTags(app, asset.id, ['news', 'sport'], actingAs('u-2'));

    const body = await readAsset(app, asset.id);
    expect(entry(body, 'news')).toEqual(first);
    expect(entry(body, 'sport').addedBy).toBe('u-2');
    // Membership is still deduplicated by the repository.
    expect(body.tags).toEqual(['news', 'sport']);
    await app.close();
  });
});

describe('tagInfo — the identity header is only honoured for a trusted caller', () => {
  it('records the calling principal, not a direct caller’s X-User-Id', async () => {
    const repo = new InMemoryAssetRepository();
    // trustRoleHeader: false => the header is stripped at the trust boundary.
    const app = await buildApp(repo, false);
    const asset = await repo.create({ name: 'clip' });

    await addTags(app, asset.id, ['news'], actingAs('spoofed'));

    const body = await readAsset(app, asset.id);
    expect(entry(body, 'news').addedBy).toBe(OPERATOR_PRINCIPAL.kind);
    await app.close();
  });

  // `getActingPrincipal` documents that an INVALID identity header is ignored
  // and never a 400 (src/auth/principal.ts). The documented `headers` schema
  // added for the spec must not change that into a rejected tag write.
  for (const [label, value] of [
    ['a smuggled second value', 'real-user, attacker-injected'],
    ['an over-long value', 'u'.repeat(300)],
    ['an empty value', '']
  ] as const) {
    it(`ignores ${label} instead of failing the write`, async () => {
      const repo = new InMemoryAssetRepository();
      const app = await buildApp(repo, true);
      const asset = await repo.create({ name: 'clip' });

      const body = await addTags(app, asset.id, ['news'], {
        [ROLE_HEADER]: 'editor',
        [USER_ID_HEADER]: value
      });
      expect(entry(body, 'news').addedBy).toBe(OPERATOR_PRINCIPAL.kind);
      await app.close();
    });
  }
});

describe('tagInfo on a legacy asset (#1362 acceptance 3)', () => {
  // A repository view serving ONE asset in its pre-provenance shape: `tags` is
  // populated but the `tagProvenance` KEY is absent entirely, which is what an
  // asset tagged before issue #1360 looks like. Reads must survive that and
  // report the honest "unknown" pair rather than inventing an actor or a time.
  function legacyView(base: InMemoryAssetRepository, legacy: Asset): AssetRepository {
    const view = Object.create(base) as AssetRepository;
    view.get = async (id: string) => (id === legacy.id ? { ...legacy } : base.get(id));
    view.getState = async (id: string) =>
      id === legacy.id ? { kind: 'asset' as const, asset: { ...legacy } } : base.getState(id);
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
    const stored = await base.create({ name: 'legacy clip', tags: ['news', 'archive'] });
    const legacy: Asset = { ...stored };
    delete legacy.tagProvenance;
    expect('tagProvenance' in legacy).toBe(false);
    expect(legacy.tags).toEqual(['news', 'archive']);
    return { app: await buildApp(legacyView(base, legacy), true), legacy };
  }

  it('reads addedBy: null / addedAt: null from the single-asset read', async () => {
    const { app, legacy } = await legacyApp();
    const body = await readAsset(app, legacy.id);
    expect(body.tags).toEqual(['news', 'archive']);
    expect(body.tagInfo).toEqual([
      { tag: 'news', addedBy: null, addedAt: null },
      { tag: 'archive', addedBy: null, addedAt: null }
    ]);
    await app.close();
  });

  it('reads the same unknown pair from the list read', async () => {
    const { app, legacy } = await legacyApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/assets/' });
    expect(res.statusCode).toBe(200);
    const hit = res.json<{ items: AssetBody[] }>().items.find((a) => a.id === legacy.id);
    expect(entry(hit as AssetBody, 'news')).toEqual({
      tag: 'news',
      addedBy: null,
      addedAt: null
    });
    await app.close();
  });

  it('stamps only the tag a later POST introduces, leaving the legacy ones unknown', async () => {
    const repo = new InMemoryAssetRepository();
    const app = await buildApp(repo, true);
    // Tagged with no actor, exactly as a pre-#1360 write did.
    const asset = await repo.create({ name: 'clip', tags: ['legacy'] });

    await addTags(app, asset.id, ['fresh'], actingAs('u-1'));

    const body = await readAsset(app, asset.id);
    expect(body.tags).toEqual(['legacy', 'fresh']);
    expect(entry(body, 'legacy').addedBy).toBeNull();
    expect(entry(body, 'fresh').addedBy).toBe('u-1');
    expect(entry(body, 'fresh').addedAt).toMatch(ISO);
    await app.close();
  });
});

// ---------------------------------------------------------------------------
// The published contract
// ---------------------------------------------------------------------------

// openapi.json is GENERATED from these route schemas on merge to main
// (.github/workflows/update-openapi.yml runs `pnpm generate:openapi`, which
// reads `/api-docs/json` off a live server), so the spec assertions below run
// the SAME generator in-process against the same router. That way the published
// contract is verified from the code it is generated from, instead of from a
// checked-in file that CI rewrites afterwards.
describe('the generated spec documents tagInfo and the identity header (#1362)', () => {
  type JsonSchema = Record<string, unknown>;
  type Spec = {
    paths: Record<
      string,
      Record<
        string,
        {
          parameters?: Array<{ name: string; in: string; description?: string; required?: boolean }>;
          responses: Record<string, { content: Record<string, { schema: JsonSchema }> }>;
        }
      >
    >;
  };

  async function spec(): Promise<Spec> {
    const app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    // Same registration as src/main.ts (fastifySwagger + jsonSchemaTransform).
    await app.register(fastifySwagger, {
      openapi: { info: { title: 'open-videocore API', version: 'test' } },
      transform: jsonSchemaTransform
    });
    registerPrincipal(app, { trustRoleHeader: true });
    await app.register(assetsRouter, {
      prefix: '/api/v1/assets',
      repository: new InMemoryAssetRepository()
    });
    await app.ready();
    const generated = app.swagger() as unknown as Spec;
    await app.close();
    return generated;
  }

  function assetSchemaJson(generated: Spec): JsonSchema {
    return generated.paths['/api/v1/assets/{id}']['get'].responses['200'].content[
      'application/json'
    ].schema;
  }

  it('declares tagInfo inside the additionalProperties:false asset schema', async () => {
    const schema = assetSchemaJson(await spec());
    // Without being declared here the member could never reach a client: the
    // serializer strips anything the schema does not list.
    expect(schema['additionalProperties']).toBe(false);
    const properties = schema['properties'] as Record<string, JsonSchema>;
    expect(properties['tagInfo']).toBeDefined();
    expect(properties['tagInfo']['type']).toBe('array');
    // `tags` is published unchanged, right next to it.
    expect(properties['tags']).toEqual({ type: 'array', items: { type: 'string' } });
  });

  it('keeps tagInfo OPTIONAL — no existing client is newly non-conformant', async () => {
    const schema = assetSchemaJson(await spec());
    const required = (schema['required'] ?? []) as string[];
    expect(required).not.toContain('tagInfo');
  });

  it('documents the three members, with addedBy and addedAt nullable', async () => {
    const properties = assetSchemaJson(await spec())['properties'] as Record<string, JsonSchema>;
    const items = properties['tagInfo']['items'] as JsonSchema;
    const members = items['properties'] as Record<string, JsonSchema>;
    expect(Object.keys(members).sort()).toEqual(['addedAt', 'addedBy', 'tag']);
    expect(items['required']).toEqual(['tag', 'addedBy', 'addedAt']);
    expect(members['addedBy']['nullable']).toBe(true);
    expect(members['addedAt']['nullable']).toBe(true);
    expect(members['tag']['nullable']).toBeUndefined();
    // Each member carries a description, and the field carries a worked example.
    expect(String(properties['tagInfo']['description'])).toContain('"addedBy":"u-42"');
  });

  it('documents the identity header on the tag-attaching endpoint', async () => {
    const generated = await spec();
    const post = generated.paths['/api/v1/assets/{id}/tags']['post'];
    const header = post.parameters?.find((p) => p.in === 'header' && p.name === USER_ID_HEADER);
    expect(header).toBeDefined();
    // Optional: a caller that sends no identity is still conformant.
    expect(header?.required ?? false).toBe(false);
    expect(String(header?.description)).toContain('addedBy');
    // The path parameter is still documented alongside it.
    expect(post.parameters?.some((p) => p.in === 'path' && p.name === 'id')).toBe(true);
  });
});
