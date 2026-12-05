// Immutable creator on the asset document (issue #1369).
//
// This file covers the MODEL half: the stored shape, the two pure helpers, the
// document mappers (including the legacy / no-creator case) and the
// repository-enforced immutability. The HTTP contract — who gets recorded, and
// what a PATCH carrying `createdBy` does — is covered by
// src/routes/assets.created-by.test.ts.
//
// Contract symbols verified before writing (CLAUDE.md rule 7):
//   - `Asset.createdBy` (`CreatedBy | null | undefined`),
//     `CreateAssetInput.createdBy`, `CreatedBy` (`{ id: string; name?: string }`),
//     `normalizeCreatedBy`, `createdByFor`, `UpdateAssetInput` (which has NO
//     `createdBy` member), `InMemoryAssetRepository` — src/data/asset-repo.ts.
//   - Persisted shape `AssetDocumentSchema.administrative.createdBy`
//     (`CreatedBySchema.optional()`, so `id` is required inside the block and
//     the whole block is optional) plus the mappers `toAssetDocument` /
//     `fromAssetDocument` and `ASSET_SCHEMA_VERSION` — src/data/asset-document.ts.

import { describe, it, expect } from 'vitest';

import {
  AssetDocumentSchema,
  ASSET_SCHEMA_VERSION,
  CreatedBySchema,
  fromAssetDocument,
  toAssetDocument
} from './asset-document.js';
import {
  InMemoryAssetRepository,
  createdByFor,
  normalizeCreatedBy,
  type Asset,
  type UpdateAssetInput
} from './asset-repo.js';

// A document written BEFORE #1369: `administrative.createdBy` is absent
// entirely. Shape taken from AssetDocumentSchema (asset-document.ts).
const legacyDoc = {
  _id: '01HZZZZZZZZZZZZZZZZZZZZZZZ',
  type: 'asset' as const,
  schemaVersion: ASSET_SCHEMA_VERSION,
  state: 'ready',
  descriptive: { title: 'legacy clip', tags: [], custom: {} },
  administrative: {
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
    source: { method: 'upload' as const },
    provenance: [],
    statusHistory: [{ at: '2025-01-01T00:00:00.000Z', from: null, to: 'uploading' }]
  }
};

describe('normalizeCreatedBy (pure)', () => {
  it('keeps an id and a name verbatim, trimmed', () => {
    expect(normalizeCreatedBy({ id: '  u-1  ', name: '  Alice Example  ' })).toEqual({
      id: 'u-1',
      name: 'Alice Example'
    });
  });

  it('drops the name key entirely when no name was supplied', () => {
    const normalised = normalizeCreatedBy({ id: 'u-1' });
    expect(normalised).toEqual({ id: 'u-1' });
    expect(normalised && 'name' in normalised).toBe(false);
  });

  it('drops a blank name rather than storing an empty string', () => {
    const normalised = normalizeCreatedBy({ id: 'u-1', name: '   ' });
    expect(normalised).toEqual({ id: 'u-1' });
    expect(normalised && 'name' in normalised).toBe(false);
  });

  // "No creator" has exactly ONE representation: the whole value is null.
  it.each([
    ['undefined', undefined],
    ['null', null],
    ['an empty id', { id: '' }],
    ['a blank id', { id: '   ' }],
    ['a blank id with a name', { id: ' ', name: 'Alice Example' }]
  ])('%s ⇒ null', (_label, value) => {
    expect(normalizeCreatedBy(value as never)).toBeNull();
  });
});

describe('createdByFor (read)', () => {
  it('folds an unset creator onto the null the read contract publishes', () => {
    expect(createdByFor({ createdBy: undefined })).toBeNull();
    expect(createdByFor({ createdBy: null })).toBeNull();
  });

  it('returns the stored creator', () => {
    expect(createdByFor({ createdBy: { id: 'u-1', name: 'Alice Example' } })).toEqual({
      id: 'u-1',
      name: 'Alice Example'
    });
  });

  it('returns no name key when none is stored', () => {
    const read = createdByFor({ createdBy: { id: 'u-1' } });
    expect(read).toEqual({ id: 'u-1' });
    expect(read && 'name' in read).toBe(false);
  });

  it('never throws on a legacy asset', () => {
    const legacy = fromAssetDocument(AssetDocumentSchema.parse(legacyDoc));
    expect(() => createdByFor(legacy)).not.toThrow();
    expect(createdByFor(legacy)).toBeNull();
  });
});

describe('createdBy persistence (backward compatible)', () => {
  it('parses a document written without any creator', () => {
    const parsed = AssetDocumentSchema.safeParse(legacyDoc);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.administrative.createdBy).toBeUndefined();
  });

  // Acceptance 4 of #1369, at the mapper: a legacy asset reads `createdBy: null`
  // (concretely null, not undefined) and nothing fails on it.
  it('loads a legacy asset as createdBy null', () => {
    const asset = fromAssetDocument(AssetDocumentSchema.parse(legacyDoc));
    expect(asset.createdBy).toBeNull();
    expect(asset.createdAt).toBe('2025-01-01T00:00:00.000Z');
  });

  it('round-trips a creator with a name through the mappers', () => {
    const asset: Asset = {
      ...fromAssetDocument(AssetDocumentSchema.parse(legacyDoc)),
      createdBy: { id: 'u-1', name: 'Alice Example' }
    };
    const doc = toAssetDocument(asset);
    expect(doc.administrative.createdBy).toEqual({ id: 'u-1', name: 'Alice Example' });
    expect(fromAssetDocument(AssetDocumentSchema.parse(doc)).createdBy).toEqual({
      id: 'u-1',
      name: 'Alice Example'
    });
  });

  it('round-trips a creator with no name, storing no name key', () => {
    const asset: Asset = {
      ...fromAssetDocument(AssetDocumentSchema.parse(legacyDoc)),
      createdBy: { id: 'u-1' }
    };
    const doc = toAssetDocument(asset);
    expect(doc.administrative.createdBy).toEqual({ id: 'u-1' });
    expect(
      doc.administrative.createdBy && 'name' in doc.administrative.createdBy
    ).toBe(false);
  });

  // Both "unknown" states are ONE set of bytes: identical to a pre-#1369
  // document, so nothing is migrated and nothing diverges in storage.
  it.each([
    ['null', null],
    ['undefined', undefined]
  ])('writes no creator field at all when the asset has %s', (_label, value) => {
    const asset: Asset = {
      ...fromAssetDocument(AssetDocumentSchema.parse(legacyDoc)),
      createdBy: value
    };
    expect(toAssetDocument(asset).administrative.createdBy).toBeUndefined();
  });

  it('survives a JSON round-trip (the real CouchDB path) and re-validates', () => {
    const asset: Asset = {
      ...fromAssetDocument(AssetDocumentSchema.parse(legacyDoc)),
      createdBy: { id: 'u-1', name: 'Alice Example' }
    };
    const stored = JSON.parse(JSON.stringify(toAssetDocument(asset)));
    const parsed = AssetDocumentSchema.safeParse(stored);
    expect(parsed.success).toBe(true);
    expect(parsed.success && fromAssetDocument(parsed.data).createdBy).toEqual({
      id: 'u-1',
      name: 'Alice Example'
    });
  });

  // `id` is required INSIDE the block: a half-recorded creator is not storable,
  // which is what keeps `null` the single representation of "unknown".
  it('rejects a stored creator with no id', () => {
    expect(CreatedBySchema.safeParse({ name: 'Alice Example' }).success).toBe(false);
    expect(CreatedBySchema.safeParse({ id: '' }).success).toBe(false);
  });
});

describe('createdBy on the repository create path', () => {
  it('records the supplied creator', async () => {
    const repo = new InMemoryAssetRepository();
    const asset = await repo.create({ name: 'clip', createdBy: { id: 'u-1', name: 'Alice Example' } });
    expect(asset.createdBy).toEqual({ id: 'u-1', name: 'Alice Example' });
    expect((await repo.get(asset.id))?.createdBy).toEqual({ id: 'u-1', name: 'Alice Example' });
  });

  it('records null when the caller has no principal', async () => {
    const repo = new InMemoryAssetRepository();
    const asset = await repo.create({ name: 'clip' });
    expect(asset.createdBy).toBeNull();
    expect(createdByFor(asset)).toBeNull();
  });

  it('stores the value AS GIVEN, so it is a snapshot and not a live lookup', async () => {
    const repo = new InMemoryAssetRepository();
    const supplied = { id: 'u-1', name: 'Alice Example' };
    const asset = await repo.create({ name: 'clip', createdBy: supplied });
    // Mutating the caller's object afterwards must not reach the stored record.
    supplied.name = 'Renamed Later';
    expect((await repo.get(asset.id))?.createdBy).toEqual({ id: 'u-1', name: 'Alice Example' });
  });
});

describe('createdBy is immutable through the repository patch path', () => {
  it('leaves the stored creator untouched by an ordinary patch', async () => {
    const repo = new InMemoryAssetRepository();
    const asset = await repo.create({ name: 'clip', createdBy: { id: 'u-1', name: 'Alice Example' } });
    const updated = await repo.update(asset.id, { name: 'clip-renamed', tags: ['news'] });
    expect(updated?.name).toBe('clip-renamed');
    expect(updated?.createdBy).toEqual({ id: 'u-1', name: 'Alice Example' });
    expect((await repo.get(asset.id))?.createdBy).toEqual({ id: 'u-1', name: 'Alice Example' });
  });

  // `UpdateAssetInput` has no `createdBy` member, so this shape is only
  // reachable by a caller that bypasses the type — which is exactly what the
  // repository-tier re-assert exists to defeat.
  it('ignores an off-contract createdBy smuggled into a patch object', async () => {
    const repo = new InMemoryAssetRepository();
    const asset = await repo.create({ name: 'clip', createdBy: { id: 'u-1', name: 'Alice Example' } });
    const smuggled = { name: 'clip-renamed', createdBy: { id: 'attacker' } } as UpdateAssetInput;
    const updated = await repo.update(asset.id, smuggled);
    expect(updated?.createdBy).toEqual({ id: 'u-1', name: 'Alice Example' });
    expect((await repo.get(asset.id))?.createdBy).toEqual({ id: 'u-1', name: 'Alice Example' });
  });

  it('keeps a legacy asset creator-less across a patch instead of stamping the patcher', async () => {
    const repo = new InMemoryAssetRepository();
    const asset = await repo.create({ name: 'clip' });
    const updated = await repo.update(asset.id, { name: 'clip-renamed' });
    expect(createdByFor(updated!)).toBeNull();
  });
});
