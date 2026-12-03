// Per-tag provenance (issue #1360), store + repository tier.
//
// `tags: string[]` (issue #11) stays the source of truth for membership; this
// slice annotates it with `{ addedBy, addedAt }` per tag, in the core's own
// asset document — no sidecar store.
//
// Contract sources verified before writing these tests (CLAUDE.md rule 7):
//   - `Asset.tags` / `Asset.tagProvenance`, `UpdateAssetInput.tags` /
//     `UpdateAssetInput.tagsAddedBy`, `CreateAssetInput.tags` /
//     `CreateAssetInput.tagsAddedBy`, `TagProvenance`, `applyTagProvenance`,
//     `tagProvenanceFor`, `normalizeTags` — src/data/asset-repo.ts.
//   - Persisted shape `AssetDocumentSchema.descriptive.tags` /
//     `.tagProvenance` (optional) + `TagProvenanceSchema`, and the mappers
//     `toAssetDocument` / `fromAssetDocument` — src/data/asset-document.ts.
//
// Covered here, one block per acceptance bullet of #1360:
//   - a tag that is new on the asset records actor + time
//   - re-adding an existing tag leaves its provenance unchanged (idempotent)
//   - removing a tag removes its provenance
//   - a wholesale tag replacement keeps provenance for survivors and stamps
//     only the newly introduced tags
//   - a legacy asset (tags, no provenance) loads and reads as null/null

import { describe, it, expect } from 'vitest';

import {
  InMemoryAssetRepository,
  applyTagProvenance,
  normalizeTags,
  tagProvenanceFor,
  type Asset
} from './asset-repo.js';
import {
  AssetDocumentSchema,
  ASSET_SCHEMA_VERSION,
  fromAssetDocument,
  toAssetDocument
} from './asset-document.js';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

describe('applyTagProvenance (pure)', () => {
  it('stamps a tag that is new on the asset with the actor and the time', () => {
    const next = applyTagProvenance([], undefined, ['news'], 'operator', '2026-01-01T00:00:00.000Z');
    expect(next).toEqual({ news: { addedBy: 'operator', addedAt: '2026-01-01T00:00:00.000Z' } });
  });

  it('carries an existing entry over verbatim (idempotent re-add)', () => {
    const existingProvenance = {
      news: { addedBy: 'operator', addedAt: '2026-01-01T00:00:00.000Z' }
    };
    const next = applyTagProvenance(
      ['news'],
      existingProvenance,
      ['news'],
      'someone-else',
      '2026-06-06T12:00:00.000Z'
    );
    expect(next).toEqual(existingProvenance);
  });

  it('drops the entry of a tag that is no longer in the list', () => {
    const next = applyTagProvenance(
      ['news', 'sport'],
      {
        news: { addedBy: 'operator', addedAt: '2026-01-01T00:00:00.000Z' },
        sport: { addedBy: 'operator', addedAt: '2026-01-02T00:00:00.000Z' }
      },
      ['news'],
      'operator',
      '2026-06-06T12:00:00.000Z'
    );
    expect(next).toEqual({ news: { addedBy: 'operator', addedAt: '2026-01-01T00:00:00.000Z' } });
  });

  it('leaves a surviving legacy tag unknown instead of re-stamping it', () => {
    // `legacy` was a member before provenance existed, so it has no entry. A
    // later write must NOT claim the current actor added it.
    const next = applyTagProvenance(
      ['legacy'],
      undefined,
      ['legacy', 'fresh'],
      'operator',
      '2026-06-06T12:00:00.000Z'
    );
    expect(next).toEqual({ fresh: { addedBy: 'operator', addedAt: '2026-06-06T12:00:00.000Z' } });
    expect(next && 'legacy' in next).toBe(false);
  });

  it('records a null actor when none is resolvable, without fabricating one', () => {
    const next = applyTagProvenance([], undefined, ['news'], null, '2026-06-06T12:00:00.000Z');
    expect(next).toEqual({ news: { addedBy: null, addedAt: '2026-06-06T12:00:00.000Z' } });
  });

  it('returns undefined (stored as absence) when nothing is provenanced', () => {
    expect(applyTagProvenance(['legacy'], undefined, ['legacy'], 'operator', 'now')).toBeUndefined();
    expect(applyTagProvenance(['a'], { a: { addedBy: 'operator', addedAt: 'now' } }, [], null, 'now')).toBeUndefined();
  });

  it('does not mutate the inputs it is given (safe to re-run in a retry loop)', () => {
    const existingTags = ['news'];
    const existingProvenance = { news: { addedBy: 'operator', addedAt: 'then' } };
    applyTagProvenance(existingTags, existingProvenance, ['news', 'sport'], 'operator', 'now');
    applyTagProvenance(existingTags, existingProvenance, ['news', 'sport'], 'operator', 'now');
    expect(existingTags).toEqual(['news']);
    expect(existingProvenance).toEqual({ news: { addedBy: 'operator', addedAt: 'then' } });
  });
});

describe('tagProvenanceFor (read)', () => {
  it('reads a tag with no stored provenance as addedBy null and addedAt null', () => {
    expect(tagProvenanceFor({ tags: ['legacy'], tagProvenance: undefined })).toEqual({
      legacy: { addedBy: null, addedAt: null }
    });
  });

  it('returns exactly one entry per current tag, ignoring a stale entry', () => {
    const read = tagProvenanceFor({
      tags: ['news'],
      tagProvenance: {
        news: { addedBy: 'operator', addedAt: 'then' },
        // Membership is the source of truth, so an orphan entry is not returned.
        removed: { addedBy: 'operator', addedAt: 'then' }
      }
    });
    expect(read).toEqual({ news: { addedBy: 'operator', addedAt: 'then' } });
  });

  it('returns an empty map for an asset with no tags at all', () => {
    expect(tagProvenanceFor({ tags: undefined, tagProvenance: undefined })).toEqual({});
  });
});

describe('InMemoryAssetRepository tag provenance', () => {
  it('records the actor and the time for a tag that is new on the asset', async () => {
    const repo = new InMemoryAssetRepository();
    const asset = await repo.create({ name: 'clip' });
    const updated = await repo.update(asset.id, { tags: ['news'], tagsAddedBy: 'operator' });
    expect(updated?.tags).toEqual(['news']);
    expect(updated?.tagProvenance?.news.addedBy).toBe('operator');
    expect(updated?.tagProvenance?.news.addedAt).toMatch(ISO);
  });

  it('leaves provenance unchanged when an existing tag is added again', async () => {
    const repo = new InMemoryAssetRepository();
    const asset = await repo.create({ name: 'clip' });
    const first = await repo.update(asset.id, { tags: ['news'], tagsAddedBy: 'operator' });
    const firstEntry = first?.tagProvenance?.news;
    // Second write merges the same tag in, exactly as POST /:id/tags does.
    const merged = normalizeTags([...(first?.tags ?? []), 'news']);
    const second = await repo.update(asset.id, { tags: merged, tagsAddedBy: 'a-later-actor' });
    expect(second?.tags).toEqual(['news']);
    expect(second?.tagProvenance?.news).toEqual(firstEntry);
  });

  it('removes provenance together with the tag', async () => {
    const repo = new InMemoryAssetRepository();
    const asset = await repo.create({ name: 'clip' });
    await repo.update(asset.id, { tags: ['news', 'sport'], tagsAddedBy: 'operator' });
    const after = await repo.update(asset.id, { tags: ['sport'], tagsAddedBy: 'operator' });
    expect(after?.tags).toEqual(['sport']);
    expect(after?.tagProvenance && 'news' in after.tagProvenance).toBe(false);
    expect(tagProvenanceFor(after!)).toEqual({
      sport: { addedBy: 'operator', addedAt: after!.tagProvenance!.sport.addedAt }
    });
  });

  it('keeps provenance for survivors and stamps only the new tags on a wholesale replacement', async () => {
    const repo = new InMemoryAssetRepository();
    const asset = await repo.create({ name: 'clip' });
    const first = await repo.update(asset.id, { tags: ['news', 'sport'], tagsAddedBy: 'first-actor' });
    const survivorEntry = first?.tagProvenance?.news;
    const replaced = await repo.update(asset.id, {
      tags: ['news', 'weather'],
      tagsAddedBy: 'second-actor'
    });
    expect(replaced?.tags).toEqual(['news', 'weather']);
    expect(replaced?.tagProvenance?.news).toEqual(survivorEntry);
    expect(replaced?.tagProvenance?.weather.addedBy).toBe('second-actor');
    expect(replaced?.tagProvenance?.sport).toBeUndefined();
  });

  it('stores a null actor when the write path resolved none', async () => {
    const repo = new InMemoryAssetRepository();
    const asset = await repo.create({ name: 'clip' });
    const updated = await repo.update(asset.id, { tags: ['news'] });
    expect(updated?.tagProvenance?.news.addedBy).toBeNull();
    expect(updated?.tagProvenance?.news.addedAt).toMatch(ISO);
  });

  it('stamps creation-time tags with the supplied actor', async () => {
    const repo = new InMemoryAssetRepository();
    const asset = await repo.create({ name: 'clip', tags: ['news'], tagsAddedBy: 'operator' });
    expect(asset.tagProvenance?.news.addedBy).toBe('operator');
    expect(asset.tagProvenance?.news.addedAt).toMatch(ISO);
  });

  it('leaves provenance absent on an asset created without tags', async () => {
    const repo = new InMemoryAssetRepository();
    const asset = await repo.create({ name: 'clip' });
    expect(asset.tagProvenance).toBeUndefined();
    expect(tagProvenanceFor(asset)).toEqual({});
  });

  it('does not touch provenance on a patch that does not carry tags', async () => {
    const repo = new InMemoryAssetRepository();
    const asset = await repo.create({ name: 'clip', tags: ['news'], tagsAddedBy: 'operator' });
    const before = asset.tagProvenance?.news;
    const renamed = await repo.update(asset.id, { name: 'clip-2' });
    expect(renamed?.tagProvenance?.news).toEqual(before);
  });

  // A tag is any non-empty string up to 128 chars (CONTRACT: `tagSchema` =
  // `z.string().min(1).max(128)`, src/routes/assets.ts:509), so these four
  // `Object.prototype` member names are VALID tags. Adding one to an asset that
  // already carries provenance must store a real entry, not whatever the
  // prototype chain resolves to.
  for (const hostile of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
    it(`stamps a tag named \`${hostile}\` on an asset that already carries provenance`, async () => {
      const repo = new InMemoryAssetRepository();
      const asset = await repo.create({ name: 'clip', tags: ['news'], tagsAddedBy: 'operator' });
      const newsEntry = asset.tagProvenance?.news;
      const merged = normalizeTags([...(asset.tags ?? []), hostile]);
      const updated = await repo.update(asset.id, { tags: merged, tagsAddedBy: 'operator' });
      expect(updated?.tags).toEqual(['news', hostile]);
      // The pre-existing tag is untouched...
      expect(updated?.tagProvenance?.news).toEqual(newsEntry);
      // ...and the hostile tag gets a real, own entry with both members set.
      const entry = tagProvenanceFor(updated!)[hostile];
      expect(entry.addedBy).toBe('operator');
      expect(entry.addedAt).toMatch(ISO);
      // Nothing leaked in from the prototype: exactly the two member tags.
      expect(Object.keys(tagProvenanceFor(updated!)).sort()).toEqual(['news', hostile].sort());
    });

    it(`keeps a tag named \`${hostile}\` idempotent on re-add`, async () => {
      const repo = new InMemoryAssetRepository();
      const asset = await repo.create({
        name: 'clip',
        tags: ['news', hostile],
        tagsAddedBy: 'first-actor'
      });
      const firstEntry = tagProvenanceFor(asset)[hostile];
      expect(firstEntry.addedBy).toBe('first-actor');
      const again = await repo.update(asset.id, {
        tags: ['news', hostile],
        tagsAddedBy: 'second-actor'
      });
      expect(tagProvenanceFor(again!)[hostile]).toEqual(firstEntry);
    });
  }

  it('does not invent provenance for a prototype-member tag on a legacy asset', async () => {
    const repo = new InMemoryAssetRepository();
    // Legacy shape: tags present, no provenance at all (pre-#1360 asset).
    const asset = await repo.create({ name: 'clip', tags: ['constructor', 'toString'] });
    const legacy: Asset = { ...asset, tagProvenance: undefined };
    expect(tagProvenanceFor(legacy)).toEqual({
      constructor: { addedBy: null, addedAt: null },
      toString: { addedBy: null, addedAt: null }
    });
  });

  it('never writes a prototype-derived entry that AssetDocumentSchema would reject', async () => {
    const repo = new InMemoryAssetRepository();
    const asset = await repo.create({ name: 'clip', tags: ['news'], tagsAddedBy: 'operator' });
    const updated = await repo.update(asset.id, {
      tags: ['news', 'constructor', 'toString', 'valueOf', '__proto__'],
      tagsAddedBy: 'operator'
    });
    // `TagProvenanceSchema` members are `z.string().nullable()` and NOT optional
    // (CONTRACT: src/data/asset-document.ts:384), so a `{ addedBy: undefined,
    // addedAt: undefined }` entry — what an unguarded prototype lookup produces
    // — would fail this parse on the CouchDB tier's `toDoc()`.
    const parsed = AssetDocumentSchema.safeParse(toAssetDocument(updated!));
    expect(parsed.success).toBe(true);
  });
});

describe('tag provenance persistence (backward compatible)', () => {
  // A legacy document: written before #1360, so `descriptive.tagProvenance` is
  // absent entirely. Shape taken from AssetDocumentSchema (asset-document.ts).
  const legacyDoc = {
    _id: '01HZZZZZZZZZZZZZZZZZZZZZZZ',
    type: 'asset' as const,
    schemaVersion: ASSET_SCHEMA_VERSION,
    state: 'ready',
    descriptive: { title: 'legacy clip', tags: ['legacy', 'archive'], custom: {} },
    administrative: {
      createdAt: '2025-01-01T00:00:00.000Z',
      updatedAt: '2025-01-01T00:00:00.000Z',
      source: { method: 'upload' as const },
      provenance: [],
      statusHistory: [{ at: '2025-01-01T00:00:00.000Z', from: null, to: 'uploading' }]
    }
  };

  it('parses a document written without any tag provenance', () => {
    const parsed = AssetDocumentSchema.safeParse(legacyDoc);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.descriptive.tagProvenance).toBeUndefined();
  });

  it('loads a legacy asset without failure and reads every tag as unknown', () => {
    const parsed = AssetDocumentSchema.parse(legacyDoc);
    const asset = fromAssetDocument(parsed);
    expect(asset.tags).toEqual(['legacy', 'archive']);
    expect(asset.tagProvenance).toBeUndefined();
    expect(tagProvenanceFor(asset)).toEqual({
      legacy: { addedBy: null, addedAt: null },
      archive: { addedBy: null, addedAt: null }
    });
  });

  it('round-trips provenance through the document mappers', () => {
    const parsed = AssetDocumentSchema.parse(legacyDoc);
    const asset: Asset = {
      ...fromAssetDocument(parsed),
      tags: ['legacy', 'fresh'],
      tagProvenance: { fresh: { addedBy: 'operator', addedAt: '2026-06-06T12:00:00.000Z' } }
    };
    const doc = toAssetDocument(asset);
    expect(doc.descriptive.tagProvenance).toEqual({
      fresh: { addedBy: 'operator', addedAt: '2026-06-06T12:00:00.000Z' }
    });
    const reloaded = fromAssetDocument(AssetDocumentSchema.parse(doc));
    expect(reloaded.tagProvenance).toEqual(asset.tagProvenance);
    // The legacy member is still a member and still reads as unknown.
    expect(tagProvenanceFor(reloaded)).toEqual({
      legacy: { addedBy: null, addedAt: null },
      fresh: { addedBy: 'operator', addedAt: '2026-06-06T12:00:00.000Z' }
    });
  });

  it('writes no provenance field at all when an asset has none (pre-#1360 bytes)', () => {
    const asset = fromAssetDocument(AssetDocumentSchema.parse(legacyDoc));
    const doc = toAssetDocument(asset);
    expect(doc.descriptive.tagProvenance).toBeUndefined();
  });

  it('keeps a legacy tag unknown and stamps only the new tag on a replacement', () => {
    // End-to-end of the backward-compatible case: load a pre-#1360 document,
    // then run the SAME provenance computation both repository tiers run for a
    // PATCH that replaces the tag list (applyTagProvenance, asset-repo.ts).
    const asset = fromAssetDocument(AssetDocumentSchema.parse(legacyDoc));
    const nextTags = normalizeTags(['legacy', 'fresh']);
    const next: Asset = {
      ...asset,
      tags: nextTags,
      tagProvenance: applyTagProvenance(
        asset.tags ?? [],
        asset.tagProvenance,
        nextTags,
        'operator',
        '2026-06-06T12:00:00.000Z'
      )
    };
    expect(tagProvenanceFor(next)).toEqual({
      legacy: { addedBy: null, addedAt: null },
      fresh: { addedBy: 'operator', addedAt: '2026-06-06T12:00:00.000Z' }
    });
    // `archive` was dropped by the replacement, so its membership and any
    // provenance go with it.
    expect(next.tags).toEqual(['legacy', 'fresh']);
  });

  it('accepts a stored entry whose actor and time are both unknown', () => {
    const parsed = AssetDocumentSchema.safeParse({
      ...legacyDoc,
      descriptive: {
        ...legacyDoc.descriptive,
        tagProvenance: { legacy: { addedBy: null, addedAt: null } }
      }
    });
    expect(parsed.success).toBe(true);
  });
});
