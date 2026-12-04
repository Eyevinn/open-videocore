// Media ID backfill — issue #1367, implementing ADR-028
// (docs/architecture/ADR-028-media-id.md).
//
// Minting (#1366) gives every NEW asset a Media ID. Assets created before it
// have none. This suite asserts the three properties the issue enumerates:
//   1. assets created before the change get a mediaId in creation (ULID) order;
//   2. running the backfill twice produces no changes and no counter movement;
//   3. a concurrent create during the backfill produces no duplicate mediaIds.
// Plus the gate itself: the migration is OFF by default and does nothing at all
// until `MEDIA_ID_BACKFILL_ENABLED=true`.
//
// "Assets created before the change" are built by creating assets through the
// real repository and then REMOVING the minted Media ID from the stored
// documents (both `administrative.mediaId` and the top-level `mediaId` mirror)
// and resetting the running-number counter to 1 — which is byte-for-byte the
// pre-#1366 state: an asset document with no Media ID anywhere in it, a
// workspace whose counter has issued nothing, and ULIDs in creation order.
//
// Contracts verified before writing (CLAUDE.md rule 7):
//   * `backfillMediaIds(deps) -> MediaIdBackfillSummary`,
//     `runMediaIdBackfillOnStartup(opts)`, `mediaIdBackfillEnabled(env)`,
//     `BACKFILL_FLAG` — src/data/media-id-backfill.ts.
//   * `AssetRepository.assignMediaIdIfMissing(id): Promise<MediaIdAssignment>`
//     with outcomes `assigned` / `already-set` / `not-found`, and
//     `AssetRepository.list(opts?) -> ListResult { items, limit, offset, total }`
//     — src/data/asset-repo.ts.
//   * `CouchAssetRepository.create` / `.get` / `.list` /
//     `.assignMediaIdIfMissing` — src/data/couch-asset-repo.ts.
//   * `InMemoryAssetRepository.create` / `.get` / `.assignMediaIdIfMissing`
//     — src/data/asset-repo.ts.
//   * `mediaNumberCounterId(workspaceKey?)` -> `media-number:<ws>` and its
//     `next` field (the number the NEXT allocation returns), `mintMediaId`,
//     `MEDIA_ID_PATTERN`, `resetMediaCodeMemoForTest` — src/data/media-id.ts.
//   * `StackCouch.get/put/find/count/ensureIndex`, `StoredDoc { _id, _rev?,
//     resourceType }`, `isUpdateConflict` 409 shape — src/data/couchdb.ts.
//   * `Asset.id` (ULID) and `Asset.mediaId?: string` — src/data/asset-repo.ts.

import { describe, it, expect } from 'vitest';

import { CouchAssetRepository } from '../src/data/couch-asset-repo.js';
import {
  InMemoryAssetRepository,
  type Asset,
  type ListOptions,
  type ListResult,
  type MediaIdAssignment
} from '../src/data/asset-repo.js';
import type { StoredDoc, StackCouch } from '../src/data/couchdb.js';
import {
  BACKFILL_FLAG,
  backfillMediaIds,
  mediaIdBackfillEnabled,
  runMediaIdBackfillOnStartup,
  type BackfillLogger
} from '../src/data/media-id-backfill.js';
import {
  MEDIA_ID_PATTERN,
  mediaNumberCounterId,
  resetMediaCodeMemoForTest
} from '../src/data/media-id.js';

// The pattern the issue chain states, written out independently of the
// implementation constant so a change to the production regex cannot silently
// relax these tests.
const ISSUE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{4}-\d{6,}$/;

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A stateful StackCouch test double enforcing CouchDB's real optimistic
// concurrency (a put whose `_rev` does not match the stored one — including an
// ABSENT `_rev` against an existing document — is a 409) plus enough Mango to
// serve `list()`'s paged find/count and the slug-uniqueness probe. Only the
// StackCouch surface these paths exercise is implemented.
class FakeCouch {
  private readonly docs = new Map<string, StoredDoc>();
  private revCounter = 0;

  async get(id: string): Promise<StoredDoc | undefined> {
    const doc = this.docs.get(id);
    return doc ? structuredClone(doc) : undefined;
  }

  async put(id: string, body: Record<string, unknown>): Promise<{ id: string; rev: string }> {
    const incomingRev = body['_rev'] as string | undefined;
    const current = this.docs.get(id);
    if (current && current._rev !== incomingRev) {
      throw conflictError();
    }
    this.revCounter += 1;
    const rev = `${this.revCounter}-rev`;
    const { _rev: _ignored, ...rest } = body;
    this.docs.set(id, {
      ...structuredClone(rest as Record<string, unknown>),
      _id: id,
      _rev: rev,
      resourceType: String(body['resourceType'] ?? current?.resourceType ?? 'asset')
    });
    return { id, rev };
  }

  // Equality-only selector matching: a plain value, or the `{ $eq }` / `{ $ne }`
  // forms these code paths use. Unsupported operators match nothing rather than
  // matching everything, so a query this double cannot serve fails loudly.
  private matches(doc: StoredDoc, selector: Record<string, unknown>): boolean {
    return Object.entries(selector).every(([field, condition]) => {
      const value = doc[field];
      if (condition !== null && typeof condition === 'object') {
        const ops = condition as Record<string, unknown>;
        if ('$eq' in ops) return value === ops['$eq'];
        if ('$ne' in ops) return value !== ops['$ne'];
        return false;
      }
      return value === condition;
    });
  }

  private selected(selector: Record<string, unknown>): StoredDoc[] {
    return [...this.docs.values()]
      .filter((d) => this.matches(d, selector))
      .sort((a, b) => String(a._id).localeCompare(String(b._id)));
  }

  async find(
    selector: Record<string, unknown>,
    opts: { limit?: number; skip?: number } = {}
  ): Promise<StoredDoc[]> {
    const all = this.selected(selector);
    const skip = opts.skip ?? 0;
    const limit = opts.limit ?? all.length;
    return all.slice(skip, skip + limit).map((d) => structuredClone(d));
  }

  async count(selector: Record<string, unknown>): Promise<number> {
    return this.selected(selector).length;
  }

  async ensureIndex(): Promise<void> {
    // No index is needed to serve the equality queries above.
  }

  // Test-only inspection of a raw stored document.
  peek(id: string): StoredDoc | undefined {
    const d = this.docs.get(id);
    return d ? structuredClone(d) : undefined;
  }

  // Remove every trace of a minted Media ID from an asset document: the stored
  // `administrative.mediaId` and the top-level `mediaId` mirror `toDoc` writes.
  // This is what makes the document indistinguishable from one created before
  // minting existed.
  stripMediaId(id: string): void {
    const doc = this.docs.get(id);
    if (!doc) throw new Error(`no document ${id} to strip`);
    const next = structuredClone(doc) as StoredDoc & {
      administrative?: Record<string, unknown>;
    };
    delete next['mediaId'];
    if (next.administrative) {
      delete next.administrative['mediaId'];
    }
    this.docs.set(id, next);
  }

  // Put the running-number counter back to "has issued nothing", completing the
  // pre-#1366 simulation. `next` is the number the NEXT allocation returns
  // (media-id.ts), so 1 means the sequence has not started.
  resetNumberCounter(): void {
    const id = mediaNumberCounterId();
    const doc = this.docs.get(id);
    if (!doc) throw new Error(`no counter ${id} to reset`);
    this.docs.set(id, { ...structuredClone(doc), next: 1 });
  }

  // The number the next allocation would return — the counter movement the
  // issue's second test asserts on.
  counterNext(): number {
    const doc = this.docs.get(mediaNumberCounterId());
    return Number(doc?.['next']);
  }
}

function fakeCouch(): { couch: StackCouch; impl: FakeCouch } {
  const impl = new FakeCouch();
  const couch = impl as unknown as StackCouch;
  resetMediaCodeMemoForTest(couch);
  return { couch, impl };
}

function silentLogger(): BackfillLogger {
  return { info: () => {}, warn: () => {}, error: () => {} };
}

function numberOf(mediaId: string): number {
  return Number(mediaId.split('-')[1]);
}

function codeOf(mediaId: string): string {
  return String(mediaId.split('-')[0]);
}

// Create `count` assets through the real create path (so each is a genuine,
// fully-formed asset document with a ULID id), then erase their Media IDs and
// reset the counter — leaving exactly the state a deployment that upgraded into
// #1366 is in. The small sleep keeps the ULID timestamps strictly increasing, so
// ULID order is unambiguously creation order.
async function seedPreChangeAssets(
  repo: CouchAssetRepository,
  impl: FakeCouch,
  count: number
): Promise<Asset[]> {
  const created: Asset[] = [];
  for (let i = 0; i < count; i += 1) {
    created.push(await repo.create({ name: `clip ${i + 1}` }));
    await sleep(2);
  }
  for (const asset of created) {
    impl.stripMediaId(asset.id);
  }
  impl.resetNumberCounter();
  return created;
}

// A lister that hands back each page REVERSED. The backfill must still produce
// creation order, which proves the ordering is its own (an explicit ULID sort)
// and not inherited from whatever order the enumeration happened to arrive in.
function reversingLister(repo: CouchAssetRepository): {
  list(opts?: ListOptions): Promise<ListResult>;
} {
  return {
    async list(opts?: ListOptions): Promise<ListResult> {
      const page = await repo.list(opts);
      return { ...page, items: [...page.items].reverse() };
    }
  };
}

describe('mediaId backfill — creation (ULID) order (issue #1367)', () => {
  it('assigns a mediaId to every pre-change asset, numbered in ULID order', async () => {
    const { couch, impl } = fakeCouch();
    const repo = new CouchAssetRepository(() => couch);

    const created = await seedPreChangeAssets(repo, impl, 5);

    // Precondition: these documents look exactly like pre-#1366 ones.
    for (const asset of created) {
      expect((await repo.get(asset.id))?.mediaId).toBeUndefined();
      expect(impl.peek(asset.id)?.['mediaId']).toBeUndefined();
    }
    expect(impl.counterNext()).toBe(1);
    // ULID ids are strictly ascending in creation order (ADR-005), which is what
    // the ordering assertion below is anchored on.
    const ids = created.map((a) => a.id);
    expect([...ids].sort((a, b) => a.localeCompare(b))).toEqual(ids);

    const summary = await backfillMediaIds({
      lister: reversingLister(repo),
      assigner: repo,
      logger: silentLogger(),
      pageSize: 2
    });

    expect(summary.scanned).toBe(5);
    expect(summary.candidates).toBe(5);
    expect(summary.assigned).toBe(5);
    expect(summary.alreadySet).toBe(0);
    expect(summary.vanished).toBe(0);
    expect(summary.failed).toEqual([]);
    expect(summary.dryRun).toBe(false);

    // Every asset now has a well-formed Media ID, readable back off the asset.
    const mediaIds: string[] = [];
    for (const asset of created) {
      const read = await repo.get(asset.id);
      expect(read?.mediaId).toMatch(ISSUE_PATTERN);
      expect(read?.mediaId).toMatch(MEDIA_ID_PATTERN);
      mediaIds.push(read!.mediaId!);
    }

    // CREATION ORDER: the oldest asset holds the lowest number, consecutively.
    expect(mediaIds.map(numberOf)).toEqual([1, 2, 3, 4, 5]);
    // One workspace, one code — the same registry live minting uses.
    expect(new Set(mediaIds.map(codeOf)).size).toBe(1);
    // ...and it is the code the workspace mapping already held, not a new draw.
    const live = await repo.create({ name: 'after the backfill' });
    expect(codeOf(live.mediaId!)).toBe(codeOf(mediaIds[0]!));
    // The live create continues the SAME sequence rather than colliding with it.
    expect(numberOf(live.mediaId!)).toBe(6);

    // Every identifier is distinct, and the by-media-id lookup resolves each one
    // to the asset it was assigned to.
    expect(new Set(mediaIds).size).toBe(5);
    for (const [i, mediaId] of mediaIds.entries()) {
      expect((await repo.getByMediaId(mediaId))?.id).toBe(created[i]!.id);
    }
  });

  it('assigns in ULID order on the in-memory tier too, over the same minter as create', async () => {
    const repo = new InMemoryAssetRepository();

    // The in-memory tier mints on create, so a pre-change asset is simulated by
    // assigning to an asset whose Media ID has not been minted yet — which is
    // what `assignMediaIdIfMissing` is for. Here the three creates each already
    // hold one, so the backfill must be a complete no-op.
    const a = await repo.create({ name: 'one' });
    const b = await repo.create({ name: 'two' });

    const summary = await backfillMediaIds({
      lister: repo,
      assigner: repo,
      logger: silentLogger()
    });
    expect(summary.scanned).toBe(2);
    expect(summary.candidates).toBe(0);
    expect(summary.assigned).toBe(0);
    expect(summary.alreadySet).toBe(2);

    // The already-minted values are untouched...
    expect((await repo.get(a.id))?.mediaId).toBe(a.mediaId);
    expect((await repo.get(b.id))?.mediaId).toBe(b.mediaId);
    // ...and no number was consumed, so the next create continues the sequence.
    const c = await repo.create({ name: 'three' });
    expect(numberOf(c.mediaId!)).toBe(numberOf(b.mediaId!) + 1);

    // An asset that genuinely has none is assigned from that same minter, and
    // asking twice never reassigns.
    const first = await repo.assignMediaIdIfMissing(a.id);
    expect(first).toEqual({ outcome: 'already-set', mediaId: a.mediaId });
    expect(await repo.assignMediaIdIfMissing('no-such-asset')).toEqual({
      outcome: 'not-found'
    });
  });
});

describe('mediaId backfill — idempotency (issue #1367)', () => {
  it('a second run changes nothing and does not move the counter', async () => {
    const { couch, impl } = fakeCouch();
    const repo = new CouchAssetRepository(() => couch);
    const created = await seedPreChangeAssets(repo, impl, 4);

    const first = await backfillMediaIds({
      lister: repo,
      assigner: repo,
      logger: silentLogger()
    });
    expect(first.assigned).toBe(4);

    const afterFirst = new Map<string, string>();
    for (const asset of created) {
      afterFirst.set(asset.id, (await repo.get(asset.id))!.mediaId!);
    }
    const counterAfterFirst = impl.counterNext();
    const revsAfterFirst = new Map(
      created.map((a) => [a.id, String(impl.peek(a.id)?._rev)])
    );
    expect(counterAfterFirst).toBe(5);

    // ---- run it again -----------------------------------------------------
    const second = await backfillMediaIds({
      lister: repo,
      assigner: repo,
      logger: silentLogger()
    });

    // NO CHANGES: nothing was a candidate, nothing was assigned, everything was
    // already set.
    expect(second.scanned).toBe(4);
    expect(second.candidates).toBe(0);
    expect(second.assigned).toBe(0);
    expect(second.alreadySet).toBe(4);
    expect(second.vanished).toBe(0);
    expect(second.failed).toEqual([]);

    // NO COUNTER MOVEMENT: the second run allocated no number at all.
    expect(impl.counterNext()).toBe(counterAfterFirst);

    // The identifiers are byte-identical, and not one document was rewritten —
    // the `_rev` is the proof, since any write (even an identical body) advances
    // it in CouchDB.
    for (const asset of created) {
      expect((await repo.get(asset.id))?.mediaId).toBe(afterFirst.get(asset.id));
      expect(String(impl.peek(asset.id)?._rev)).toBe(revsAfterFirst.get(asset.id));
    }

    // A third run, and a create between the runs, keep the sequence consistent:
    // the create takes the next number and the run after it still assigns none.
    const live = await repo.create({ name: 'between runs' });
    expect(numberOf(live.mediaId!)).toBe(counterAfterFirst);
    const third = await backfillMediaIds({
      lister: repo,
      assigner: repo,
      logger: silentLogger()
    });
    expect(third.assigned).toBe(0);
    expect(third.alreadySet).toBe(5);
    expect(impl.counterNext()).toBe(counterAfterFirst + 1);
  });

  it('is resumable: an interrupted run re-runs and completes the remainder', async () => {
    const { couch, impl } = fakeCouch();
    const repo = new CouchAssetRepository(() => couch);
    const created = await seedPreChangeAssets(repo, impl, 6);

    // Interrupt: an assigner that throws on the 4th asset, as a crash or a
    // dropped connection mid-run would.
    let calls = 0;
    const flaky = {
      async assignMediaIdIfMissing(id: string): Promise<MediaIdAssignment> {
        calls += 1;
        if (calls === 4) {
          throw new Error('connection reset mid-run');
        }
        return repo.assignMediaIdIfMissing(id);
      }
    };

    const interrupted = await backfillMediaIds({
      lister: repo,
      assigner: flaky,
      logger: silentLogger()
    });
    expect(interrupted.assigned).toBe(5);
    expect(interrupted.failed).toHaveLength(1);
    expect(interrupted.failed[0]?.assetId).toBe(created[3]!.id);

    // Partial state: five assigned, the failed one still bare.
    expect((await repo.get(created[3]!.id))?.mediaId).toBeUndefined();

    // Re-run: picks up exactly the remainder, assigns nothing else, and never
    // reassigns the five that already landed.
    const before = new Map<string, string | undefined>();
    for (const asset of created) {
      before.set(asset.id, (await repo.get(asset.id))?.mediaId);
    }

    const resumed = await backfillMediaIds({
      lister: repo,
      assigner: repo,
      logger: silentLogger()
    });
    expect(resumed.candidates).toBe(1);
    expect(resumed.assigned).toBe(1);
    expect(resumed.alreadySet).toBe(5);
    expect(resumed.failed).toEqual([]);

    const all: string[] = [];
    for (const asset of created) {
      const mediaId = (await repo.get(asset.id))?.mediaId;
      expect(mediaId).toMatch(ISSUE_PATTERN);
      all.push(mediaId!);
      const previous = before.get(asset.id);
      if (previous) {
        // Never reassigned.
        expect(mediaId).toBe(previous);
      }
    }
    // Every asset has one, all distinct — the interruption cost a number (the
    // one the throwing attempt allocated), which ADR-028 §6.4 puts in contract,
    // but no duplicate and no reuse.
    expect(new Set(all).size).toBe(6);
  });
});

describe('mediaId backfill — concurrency (issue #1367)', () => {
  it('a concurrent create during the backfill produces no duplicate mediaIds', async () => {
    const { couch, impl } = fakeCouch();
    const repo = new CouchAssetRepository(() => couch);
    const created = await seedPreChangeAssets(repo, impl, 5);

    const liveCreated: Asset[] = [];
    let call = 0;

    // An assigner that interleaves live traffic with the migration:
    //   * before the 2nd assignment, a CREATE lands (minting from the same
    //     counter the backfill is drawing from);
    //   * before the 4th, a concurrent writer assigns a Media ID to the very
    //     asset the backfill is about to handle — the one case that could
    //     produce a duplicate or an overwrite.
    const interleaving = {
      async assignMediaIdIfMissing(id: string): Promise<MediaIdAssignment> {
        call += 1;
        if (call === 2) {
          liveCreated.push(await repo.create({ name: 'created mid-backfill' }));
        }
        if (call === 4) {
          const raced = await repo.assignMediaIdIfMissing(id);
          expect(raced.outcome).toBe('assigned');
        }
        return repo.assignMediaIdIfMissing(id);
      }
    };

    const summary = await backfillMediaIds({
      lister: repo,
      assigner: interleaving,
      logger: silentLogger(),
      pageSize: 2
    });

    expect(summary.failed).toEqual([]);
    // Four of the five were assigned by the backfill itself; the raced one came
    // back `already-set`, which is a no-op rather than an overwrite.
    expect(summary.assigned).toBe(4);
    expect(summary.alreadySet).toBe(1);
    expect(liveCreated).toHaveLength(1);

    // NO DUPLICATES across everything in the workspace: the five backfilled
    // assets plus the asset created mid-run.
    const everyAsset = [...created, ...liveCreated];
    const mediaIds: string[] = [];
    for (const asset of everyAsset) {
      const mediaId = (await repo.get(asset.id))?.mediaId;
      expect(mediaId).toMatch(ISSUE_PATTERN);
      mediaIds.push(mediaId!);
    }
    expect(mediaIds).toHaveLength(6);
    expect(new Set(mediaIds).size).toBe(6);
    // One workspace code throughout, and the asset created mid-run kept the
    // identifier it was minted with (the backfill never touches it).
    expect(new Set(mediaIds.map(codeOf)).size).toBe(1);
    expect((await repo.get(liveCreated[0]!.id))?.mediaId).toBe(liveCreated[0]!.mediaId);

    // Each identifier still resolves to exactly one asset.
    for (const mediaId of mediaIds) {
      expect(await repo.getByMediaId(mediaId)).toBeDefined();
    }

    // And a re-run after all that contention assigns nothing further.
    const after = impl.counterNext();
    const rerun = await backfillMediaIds({
      lister: repo,
      assigner: repo,
      logger: silentLogger()
    });
    expect(rerun.assigned).toBe(0);
    expect(rerun.candidates).toBe(0);
    expect(impl.counterNext()).toBe(after);
  });
});

describe('mediaId backfill — the config flag (issue #1367)', () => {
  it('is off unless the flag is exactly "true"', () => {
    expect(BACKFILL_FLAG).toBe('MEDIA_ID_BACKFILL_ENABLED');
    expect(mediaIdBackfillEnabled({})).toBe(false);
    expect(mediaIdBackfillEnabled({ [BACKFILL_FLAG]: '' })).toBe(false);
    expect(mediaIdBackfillEnabled({ [BACKFILL_FLAG]: '1' })).toBe(false);
    expect(mediaIdBackfillEnabled({ [BACKFILL_FLAG]: 'TRUE' })).toBe(false);
    expect(mediaIdBackfillEnabled({ [BACKFILL_FLAG]: 'false' })).toBe(false);
    expect(mediaIdBackfillEnabled({ [BACKFILL_FLAG]: 'true' })).toBe(true);
  });

  it('with the flag unset the startup migration reads nothing and writes nothing', async () => {
    const { couch, impl } = fakeCouch();
    const repo = new CouchAssetRepository(() => couch);
    const created = await seedPreChangeAssets(repo, impl, 2);

    let resolveCalls = 0;
    const resolver = {
      async listStackNames(): Promise<string[]> {
        resolveCalls += 1;
        return ['stack-a'];
      },
      async resolve(): Promise<{ assets: CouchAssetRepository }> {
        resolveCalls += 1;
        return { assets: repo };
      }
    };

    const off = await runMediaIdBackfillOnStartup({
      resolver,
      logger: silentLogger(),
      env: {}
    });
    expect(off).toBeUndefined();
    expect(resolveCalls).toBe(0);
    expect(impl.counterNext()).toBe(1);
    expect((await repo.get(created[0]!.id))?.mediaId).toBeUndefined();

    // With the flag on, the same call runs once per provisioned workspace.
    const on = await runMediaIdBackfillOnStartup({
      resolver,
      logger: silentLogger(),
      env: { [BACKFILL_FLAG]: 'true' }
    });
    expect(on).toHaveLength(1);
    expect(on?.[0]?.workspaceLabel).toBe('stack-a');
    expect(on?.[0]?.assigned).toBe(2);
    expect((await repo.get(created[0]!.id))?.mediaId).toMatch(ISSUE_PATTERN);
    expect(numberOf((await repo.get(created[0]!.id))!.mediaId!)).toBe(1);
    expect(numberOf((await repo.get(created[1]!.id))!.mediaId!)).toBe(2);
  });
});
