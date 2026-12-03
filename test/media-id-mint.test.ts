// Media ID minting — issue #1366, implementing ADR-028
// (docs/architecture/ADR-028-media-id.md).
//
// A Media ID is `<CODE>-<NUMBER>`: a four-character Crockford base32 code
// assigned ONCE per workspace through a registry of write-once claim documents,
// plus a running number from a monotonic per-workspace counter. It is minted on
// asset create, read-only on the API, and never reissued.
//
// This suite asserts the five properties the issue enumerates:
//   1. a new asset read carries a mediaId matching ^[0-9A-HJKMNP-TV-Z]{4}-\d{6,}$;
//   2. 100 concurrent creates in one workspace give 100 distinct consecutive
//      numbers;
//   3. two workspaces get different codes, and a FORCED code collision is
//      rejected by the registry and retried;
//   4. archive + purge of the highest-numbered asset, then a create, reuses
//      nothing;
//   5. numbers grow past 999999 with no format change.
// Plus the read-only guarantee: a client-supplied `mediaId` never lands.
//
// Contracts verified before writing (CLAUDE.md rule 7):
//   * `MEDIA_ID_PATTERN`, `mintMediaId`, `resolveWorkspaceCode`,
//     `allocateMediaNumber`, `mediaCodeClaimId`, `mediaCodeWorkspaceId`,
//     `mediaNumberCounterId`, `MEDIA_CODE_RESOURCE_TYPE`,
//     `MEDIA_NUMBER_MAX_ATTEMPTS`, `InMemoryMediaIdMinter`,
//     `resetMediaCodeMemoForTest` — src/data/media-id.ts.
//   * `CouchAssetRepository.create` / `.get` / `.remove` / `.purgeToTombstone`
//     — src/data/couch-asset-repo.ts:79 (create), :689 (remove), :752
//     (purgeToTombstone, `(id, opts) => Promise<string | undefined>`).
//   * `InMemoryAssetRepository.create` / `.purgeToTombstone(id): boolean`
//     — src/data/asset-repo.ts:1696, :1805.
//   * `Asset.mediaId?: string` — src/data/asset-repo.ts (Asset type).
//   * `administrative.mediaId` — src/data/asset-document.ts (AssetDocumentSchema).
//   * `StackCouch.put(localId, body)` forwards `_rev` only when the caller puts
//     one in `body`, so a put with no `_rev` against an existing `_id` is a
//     409 — src/data/couchdb.ts:82-90; `isUpdateConflict` — :232.
//   * `openapi.json` -> `paths./api/v1/assets/.post.responses.201…schema
//     .properties.mediaId` and the same property on
//     `paths./api/v1/assets/{id}.get.responses.200`.

import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';

import { CouchAssetRepository } from '../src/data/couch-asset-repo.js';
import { InMemoryAssetRepository, type CreateAssetInput } from '../src/data/asset-repo.js';
import type { StoredDoc, StackCouch } from '../src/data/couchdb.js';
import {
  MEDIA_ID_PATTERN,
  MEDIA_CODE_RESOURCE_TYPE,
  MEDIA_CODE_WORKSPACE_RESOURCE_TYPE,
  allocateMediaNumber,
  formatMediaId,
  mediaCodeClaimId,
  mediaCodeWorkspaceId,
  mediaNumberCounterId,
  mintMediaId,
  resolveWorkspaceCode,
  resetMediaCodeMemoForTest
} from '../src/data/media-id.js';
import { AssetTombstoneSchema } from '../src/data/asset-tombstone.js';

// The pattern the issue states, written out independently of the implementation
// constant so a change to the production regex cannot silently relax the test.
const ISSUE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{4}-\d{6,}$/;

// A nano-shaped CouchDB update conflict, matching the real RequestError nano
// throws from db.insert on a stale or duplicate write:
//   { statusCode: 409, error: 'conflict', reason: 'Document update conflict.' }
// (the shape `isUpdateConflict` keys on — src/data/couchdb.ts:232).
function conflictError(): Error {
  const err = new Error('Document update conflict.') as Error & {
    statusCode: number;
    error: string;
    reason: string;
  };
  err.statusCode = 409;
  err.error = 'conflict';
  err.reason = 'Document update conflict.';
  return err;
}

// A stateful StackCouch test double enforcing CouchDB's real optimistic
// concurrency: a put whose `_rev` does not match the stored one — including an
// ABSENT `_rev` against an existing document, which is how a code claim is
// rejected — is a 409. Revs advance monotonically on every accepted write.
// Only the StackCouch surface these paths exercise is implemented.
class FakeCouch {
  private readonly docs = new Map<string, StoredDoc>();
  private revCounter = 0;
  putCount = 0;

  async get(id: string): Promise<StoredDoc | undefined> {
    const doc = this.docs.get(id);
    return doc ? { ...doc } : undefined;
  }

  async put(id: string, body: Record<string, unknown>): Promise<{ id: string; rev: string }> {
    this.putCount += 1;
    const incomingRev = body['_rev'] as string | undefined;
    const current = this.docs.get(id);
    if (current && current._rev !== incomingRev) {
      throw conflictError();
    }
    this.revCounter += 1;
    const rev = `${this.revCounter}-rev`;
    const { _rev: _ignored, ...rest } = body;
    this.docs.set(id, {
      ...(rest as Record<string, unknown>),
      _id: id,
      _rev: rev,
      resourceType: String(body['resourceType'] ?? current?.resourceType ?? 'asset')
    });
    return { id, rev };
  }

  // Only the slug-uniqueness probe uses this; nothing is ever taken.
  async find(): Promise<StoredDoc[]> {
    return [];
  }

  async count(): Promise<number> {
    return 0;
  }

  // Test-only inspection of the raw stored document.
  peek(id: string): StoredDoc | undefined {
    const d = this.docs.get(id);
    return d ? { ...d } : undefined;
  }

  idsOfType(resourceType: string): string[] {
    return [...this.docs.values()]
      .filter((d) => d.resourceType === resourceType)
      .map((d) => String(d._id));
  }

  // Seed a document directly (used to pre-claim a code and force a collision).
  async seed(id: string, body: Record<string, unknown>): Promise<void> {
    await this.put(id, body);
  }
}

function fakeCouch(): { couch: StackCouch; impl: FakeCouch } {
  const impl = new FakeCouch();
  const couch = impl as unknown as StackCouch;
  resetMediaCodeMemoForTest(couch);
  return { couch, impl };
}

function numberOf(mediaId: string): number {
  const [, num] = mediaId.split('-');
  return Number(num);
}

function codeOf(mediaId: string): string {
  return mediaId.split('-')[0];
}

const CREATE: CreateAssetInput = { name: 'clip' };

describe('mediaId on asset create (issue #1366, ADR-028)', () => {
  // ---- 1. a new asset read includes a well-formed mediaId -----------------
  it('mints a mediaId matching the contract pattern, readable back off the asset', async () => {
    const { couch } = fakeCouch();
    const repo = new CouchAssetRepository(() => couch);

    const created = await repo.create({ name: 'first clip' });
    expect(created.mediaId).toMatch(ISSUE_PATTERN);
    expect(created.mediaId).toMatch(MEDIA_ID_PATTERN);

    // The READ path (fromDoc over the persisted administrative namespace) must
    // surface the same value, not just the create return.
    const read = await repo.get(created.id);
    expect(read?.mediaId).toBe(created.mediaId);

    // Canonical form is upper case, hyphenated, six-digit zero-padded start.
    expect(created.mediaId).toBe(created.mediaId!.toUpperCase());
    expect(numberOf(created.mediaId!)).toBe(1);
    expect(created.mediaId!.split('-')[1]).toBe('000001');

    // The ULID id and the slug are unchanged by this feature.
    expect(created.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(created.slug).toBeTruthy();
    expect(created.slug).not.toContain(created.mediaId);

    // The in-memory tier mints the same shape, so a bare local run agrees.
    const mem = new InMemoryAssetRepository();
    const memAsset = await mem.create({ name: 'local clip' });
    expect(memAsset.mediaId).toMatch(ISSUE_PATTERN);
    expect((await mem.get(memAsset.id))?.mediaId).toBe(memAsset.mediaId);
  });

  // ---- read-only: a client-supplied mediaId never lands -------------------
  it('ignores a client-supplied mediaId on create and never accepts one on update', async () => {
    const { couch } = fakeCouch();
    const repo = new CouchAssetRepository(() => couch);

    // `CreateAssetInput` has no `mediaId` member (src/data/asset-repo.ts), and
    // the route body schemas are plain z.objects that strip unknown keys, so
    // this cast is the most hostile input a client could produce.
    const created = await repo.create({
      name: 'smuggler',
      mediaId: 'ZZZZ-999999'
    } as CreateAssetInput);
    expect(created.mediaId).not.toBe('ZZZZ-999999');
    expect(created.mediaId).toMatch(ISSUE_PATTERN);

    const minted = created.mediaId;
    const patched = await repo.update(created.id, {
      name: 'renamed',
      mediaId: 'ZZZZ-999999'
    } as never);
    expect(patched?.mediaId).toBe(minted);
    expect((await repo.get(created.id))?.mediaId).toBe(minted);
  });

  // ---- 2. 100 concurrent creates -> 100 distinct consecutive numbers ------
  it('gives 100 concurrent creates in one workspace 100 distinct consecutive numbers', async () => {
    const { couch } = fakeCouch();
    const repo = new CouchAssetRepository(() => couch);

    const assets = await Promise.all(
      Array.from({ length: 100 }, (_, i) => repo.create({ name: `clip ${i}` }))
    );

    const mediaIds = assets.map((a) => a.mediaId!);
    expect(mediaIds.every((m) => ISSUE_PATTERN.test(m))).toBe(true);

    // One workspace -> one code on every asset.
    expect(new Set(mediaIds.map(codeOf)).size).toBe(1);

    // Distinct AND consecutive: 1..100 with no duplicate and no hole.
    const numbers = mediaIds.map(numberOf).sort((a, b) => a - b);
    expect(new Set(numbers).size).toBe(100);
    expect(numbers).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));

    // The counter ends at next = 101 — monotonic, nothing handed out twice.
    const counter = await couch.get(mediaNumberCounterId());
    expect(counter?.['next']).toBe(101);
  });

  // ---- 3. per-workspace codes + a forced collision is rejected and retried -
  it('assigns different codes to two workspaces', async () => {
    const { couch } = fakeCouch();
    // Two workspace keys against the same database: the mapping document id
    // carries the key, so each resolves its own code.
    const codes = ['AAAA', 'BBBB'];
    let i = 0;
    const a = await resolveWorkspaceCode(couch, {
      workspaceKey: 'ws-a',
      drawCode: () => codes[i++]
    });
    const b = await resolveWorkspaceCode(couch, {
      workspaceKey: 'ws-b',
      drawCode: () => codes[i++]
    });
    expect(a).toBe('AAAA');
    expect(b).toBe('BBBB');
    expect(a).not.toBe(b);

    // Both mappings are write-once documents, and both codes stay claimed.
    expect((await couch.get(mediaCodeWorkspaceId('ws-a')))?.['code']).toBe('AAAA');
    expect((await couch.get(mediaCodeWorkspaceId('ws-b')))?.['code']).toBe('BBBB');
    expect((await couch.get(mediaCodeClaimId('AAAA')))?.['resourceType']).toBe(
      MEDIA_CODE_RESOURCE_TYPE
    );
    expect((await couch.get(mediaCodeClaimId('BBBB')))?.['resourceType']).toBe(
      MEDIA_CODE_RESOURCE_TYPE
    );
  });

  it('rejects a colliding code at the registry and redraws until a free one is claimed', async () => {
    const { couch, impl } = fakeCouch();

    // Pre-claim TAKEN by another workspace, exactly as a real claim document
    // looks. The claim is the authority on whether a code is free.
    await impl.seed(mediaCodeClaimId('TAKN'), {
      resourceType: MEDIA_CODE_RESOURCE_TYPE,
      code: 'TAKN',
      workspaceKey: 'someone-else',
      allocatedAt: new Date().toISOString()
    });

    // Draw the taken code twice before a free one: both draws must be refused
    // by the database (409 on a put with no `_rev` against an existing `_id`),
    // and the loop must retry rather than reuse.
    const draws = ['TAKN', 'TAKN', 'FREE'];
    let drawn = 0;
    const code = await resolveWorkspaceCode(couch, {
      workspaceKey: 'ws-collide',
      drawCode: () => draws[drawn++]
    });

    expect(code).toBe('FREE');
    expect(drawn).toBe(3); // two rejections, then success — proof of the retry
    // The pre-existing claim was NOT overwritten: it still belongs to its owner.
    expect(impl.peek(mediaCodeClaimId('TAKN'))?.['workspaceKey']).toBe('someone-else');
    expect(impl.peek(mediaCodeWorkspaceId('ws-collide'))?.['code']).toBe('FREE');
    expect(impl.peek(mediaCodeWorkspaceId('ws-collide'))?.['resourceType']).toBe(
      MEDIA_CODE_WORKSPACE_RESOURCE_TYPE
    );
    // Both codes remain claimed: a code is never deleted, so never reissued.
    expect(impl.idsOfType(MEDIA_CODE_RESOURCE_TYPE).sort()).toEqual([
      mediaCodeClaimId('FREE'),
      mediaCodeClaimId('TAKN')
    ]);
  });

  it('keeps a code assigned once per workspace across concurrent first creates', async () => {
    const { couch } = fakeCouch();
    const repo = new CouchAssetRepository(() => couch);
    // Racing lazy assignment: whichever claim lands first, the write-once
    // mapping document decides, so every asset carries ONE code.
    const assets = await Promise.all([
      repo.create({ name: 'a' }),
      repo.create({ name: 'b' }),
      repo.create({ name: 'c' })
    ]);
    expect(new Set(assets.map((a) => codeOf(a.mediaId!))).size).toBe(1);
  });

  // ---- 4. no reuse after archive + purge of the highest number ------------
  it('never reuses the number of an archived-and-purged highest-numbered asset', async () => {
    const { couch } = fakeCouch();
    const repo = new CouchAssetRepository(() => couch);

    const first = await repo.create({ name: 'one' });
    const highest = await repo.create({ name: 'two' });
    expect(numberOf(highest.mediaId!)).toBe(numberOf(first.mediaId!) + 1);

    // Archive (soft delete) then purge (document replaced in place by a
    // tombstone). Neither path touches the counter document.
    await repo.remove(highest.id);
    const purgedId = await repo.purgeToTombstone(highest.id);
    expect(purgedId).toBe(highest.id);

    // The tombstone retains the Media ID, so the retired identifier stays
    // inspectable and is provably not re-minted.
    const tombstone = AssetTombstoneSchema.parse(await couch.get(highest.id));
    expect(tombstone.mediaId).toBe(highest.mediaId);

    const next = await repo.create({ name: 'three' });
    expect(next.mediaId).not.toBe(highest.mediaId);
    expect(numberOf(next.mediaId!)).toBeGreaterThan(numberOf(highest.mediaId!));
    expect(numberOf(next.mediaId!)).toBe(numberOf(highest.mediaId!) + 1);

    // Same guarantee on the in-memory tier (counter independent of the store).
    const mem = new InMemoryAssetRepository();
    const m1 = await mem.create({ name: 'one' });
    const m2 = await mem.create({ name: 'two' });
    await mem.remove(m2.id);
    expect(mem.purgeToTombstone(m2.id)).toBe(true);
    const m3 = await mem.create({ name: 'three' });
    expect(numberOf(m3.mediaId!)).toBeGreaterThan(numberOf(m2.mediaId!));
    expect(numberOf(m2.mediaId!)).toBeGreaterThan(numberOf(m1.mediaId!));
  });

  // ---- 5. numbers grow past 999999 with no format change -----------------
  it('widens past 999999 without changing the format', async () => {
    const { couch, impl } = fakeCouch();

    // Fixture code `W1DE` deliberately spells the `I` as `1`: `I` is NOT in the
    // Crockford alphabet (ULID_PATTERN excludes I/L/O/U), so a literal `WIDE`
    // would be an invalid code.
    // Seat the counter just below the rollover point. The counter is a plain
    // document, so this is the same state a long-lived workspace reaches.
    await impl.seed(mediaCodeClaimId('W1DE'), {
      resourceType: MEDIA_CODE_RESOURCE_TYPE,
      code: 'W1DE',
      workspaceKey: 'ws-wide',
      allocatedAt: new Date().toISOString()
    });
    await impl.seed(mediaCodeWorkspaceId('ws-wide'), {
      resourceType: MEDIA_CODE_WORKSPACE_RESOURCE_TYPE,
      workspaceKey: 'ws-wide',
      code: 'W1DE',
      assignedAt: new Date().toISOString()
    });
    await impl.seed(mediaNumberCounterId('ws-wide'), {
      resourceType: 'media-number',
      workspaceKey: 'ws-wide',
      next: 999_999
    });

    const last6 = await mintMediaId(couch, { workspaceKey: 'ws-wide' });
    const first7 = await mintMediaId(couch, { workspaceKey: 'ws-wide' });
    const after = await mintMediaId(couch, { workspaceKey: 'ws-wide' });

    expect(last6).toBe('W1DE-999999');
    expect(first7).toBe('W1DE-1000000');
    expect(after).toBe('W1DE-1000001');

    // Same pattern, no wrap, no truncation — only a wider number half.
    for (const m of [last6, first7, after]) {
      expect(m).toMatch(ISSUE_PATTERN);
      expect(m).toMatch(MEDIA_ID_PATTERN);
    }
    expect(first7.length).toBe(12); // 11 before the rollover, 12 after
    expect(numberOf(first7)).toBe(1_000_000);

    // Ordering must use the persisted number, never the string: '1000000'
    // sorts BEFORE '999999' lexically.
    expect(first7 < last6).toBe(true);
    expect(numberOf(first7) > numberOf(last6)).toBe(true);

    // Rendering is pure padStart, so it is pad-only above the minimum width.
    expect(formatMediaId('W1DE', 1)).toBe('W1DE-000001');
    expect(formatMediaId('W1DE', 1_234_567)).toBe('W1DE-1234567');
  });

  // ---- the allocator's retry budget is explicit, not the default 5 --------
  it('allocates numbers under contention with an explicit retry budget', async () => {
    const { couch } = fakeCouch();
    // 100 concurrent allocations against one counter document. With
    // updateWithRetry's DEFAULT maxAttempts of 5 this throws; the allocator
    // passes MEDIA_NUMBER_MAX_ATTEMPTS instead (ADR-028 §6.2).
    const results = await Promise.all(
      Array.from({ length: 100 }, () => allocateMediaNumber(couch, { workspaceKey: 'ws-burst' }))
    );
    expect(new Set(results).size).toBe(100);
    expect(results.slice().sort((a, b) => a - b)).toEqual(
      Array.from({ length: 100 }, (_, i) => i + 1)
    );
  });

  // ---- the published contract documents mediaId, and never accepts it -----
  // Asserts ONLY what `pnpm generate:openapi` provably emits for a described
  // optional `z.string()`: the property, its `type`, and the `description`
  // carried over from the `.describe()` on `assetSchema.mediaId`
  // (src/routes/assets.ts). Keywords the generator does not emit (`readOnly`,
  // `pattern`, `example`) are deliberately NOT asserted — openapi.json is
  // regenerated and committed on every push to main
  // (.github/workflows/update-openapi.yml), so anything hand-written here
  // would be erased and fail this test on the next unrelated PR. The canonical
  // format lives in MEDIA_ID_PATTERN and is pinned by 'pins the canonical
  // pattern' below, against the code rather than the spec.
  it('documents mediaId on the asset schema and not on any request body', () => {
    const spec = JSON.parse(
      readFileSync(new URL('../openapi.json', import.meta.url), 'utf8')
    ) as Record<string, any>;

    const created =
      spec.paths['/api/v1/assets/'].post.responses['201'].content['application/json'].schema;
    expect(created.properties.mediaId).toBeDefined();
    expect(created.properties.mediaId.type).toBe('string');
    expect(typeof created.properties.mediaId.description).toBe('string');
    // The read-only nature is stated in prose, since the generator emits no
    // `readOnly` keyword.
    expect(created.properties.mediaId.description).toMatch(/read-only/i);

    const read =
      spec.paths['/api/v1/assets/{id}'].get.responses['200'].content['application/json'].schema;
    expect(read.properties.mediaId).toBeDefined();
    expect(read.properties.mediaId.type).toBe('string');
    expect(read.properties.mediaId.description).toBe(created.properties.mediaId.description);

    // Never writable: absent from the create and patch bodies, both of which
    // are additionalProperties: false so a client cannot smuggle one in.
    const createBody =
      spec.paths['/api/v1/assets/'].post.requestBody.content['application/json'].schema;
    expect(createBody.additionalProperties).toBe(false);
    expect(createBody.properties.mediaId).toBeUndefined();

    const patchBody =
      spec.paths['/api/v1/assets/{id}'].patch.requestBody.content['application/json'].schema;
    expect(patchBody.additionalProperties).toBe(false);
    expect(patchBody.properties.mediaId).toBeUndefined();
  });

  // Guard against an accidental relaxation of the stored form.
  it('pins the canonical pattern', () => {
    expect(MEDIA_ID_PATTERN.test('A7KD-000001')).toBe(true);
    expect(MEDIA_ID_PATTERN.test('A7KD-1000000')).toBe(true);
    expect(MEDIA_ID_PATTERN.test('a7kd-000001')).toBe(false); // lower case
    expect(MEDIA_ID_PATTERN.test('A7KI-000001')).toBe(false); // I excluded
    expect(MEDIA_ID_PATTERN.test('A7KL-000001')).toBe(false); // L excluded
    expect(MEDIA_ID_PATTERN.test('A7KO-000001')).toBe(false); // O excluded
    expect(MEDIA_ID_PATTERN.test('A7KU-000001')).toBe(false); // U excluded
    expect(MEDIA_ID_PATTERN.test('A7K-000001')).toBe(false); // short code
    expect(MEDIA_ID_PATTERN.test('A7KD-00001')).toBe(false); // short number
    expect(MEDIA_ID_PATTERN.test('A7KD000001')).toBe(false); // no hyphen
  });
});

// Unused import guard: CREATE documents the minimal create input shape used
// above and keeps the CreateAssetInput contract cited in one place.
void CREATE;
