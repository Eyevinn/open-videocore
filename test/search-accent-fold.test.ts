// Accent-insensitive free-text search, with å/ä/ö kept as letters of their own
// (issue #1406).
//
// Exercises the SHARED matchers in src/data/search-repo.ts directly — the single
// place the `q` rule lives — rather than through HTTP. Both SearchRepository
// implementations delegate the free-text decision to these two functions and
// neither pushes `q` into the database:
//   - src/data/inmemory-search-repo.ts: `items.filter((a) => matchesQuery(a, query))`
//     and `.filter((c) => matchesCollectionQuery(c, query))`.
//   - src/data/couch-search-repo.ts: same two calls over the reconstructed
//     documents, with the explicit `buildSelector` note that free-text `q` is
//     NOT pushed down as a Mango selector.
// So asserting on the matchers asserts the behaviour of GET /api/v1/search/ on
// both backends, and does so without the in-memory ASSET repository's known
// create()/list() reconstruction breakage (see the note in
// test/search-collections.test.ts) standing between the test and the rule.
//
// Verified contract (CLAUDE.md rule 7) — nothing on the wire changes here, so
// the contract checked is the internal matcher surface plus the types it reads:
//   - `matchesQuery(asset: Asset, query: SearchQuery): boolean` and
//     `matchesCollectionQuery(collection: Collection, query: SearchQuery): boolean`
//     (src/data/search-repo.ts).
//   - `SearchQuery.q?: string` (src/data/search-repo.ts) — the only field used.
//   - `Asset` requires id/name/status/statusHistory/createdAt/updatedAt, with
//     `description?: string` (src/data/asset-repo.ts:605-880).
//   - `Collection` requires id/name/assetIds/createdAt/updatedAt, with
//     `description?: string` (src/data/collection-repo.ts:28-51).
//   - `AssetStatus` includes 'ready' (src/data/asset-repo.ts).

import { describe, expect, it } from 'vitest';
import {
  foldForSearch,
  matchesCollectionQuery,
  matchesQuery,
  type SearchQuery
} from '../src/data/search-repo.js';
import type { Asset } from '../src/data/asset-repo.js';
import type { Collection } from '../src/data/collection-repo.js';

const AT = '2026-12-01T00:00:00.000Z';

function asset(name: string, description?: string): Asset {
  return {
    id: `asset_${name.replace(/\W+/g, '_').toLowerCase()}`,
    name,
    status: 'ready',
    statusHistory: [],
    ...(description === undefined ? {} : { description }),
    createdAt: AT,
    updatedAt: AT
  };
}

function collection(name: string, description?: string): Collection {
  return {
    id: `collection_${name.replace(/\W+/g, '_').toLowerCase()}`,
    name,
    assetIds: [],
    ...(description === undefined ? {} : { description }),
    createdAt: AT,
    updatedAt: AT
  };
}

// The seed set from the issue's "How to verify", as titles.
const TITLES = ['Café du Nord', 'Müller Interview', 'Olé', 'Öl', 'Ål', 'Äpple', 'Olle'];

// Which titles a free-text term finds. Run through BOTH matchers and assert the
// two agree before answering, so every expectation below is simultaneously an
// assertion that collection hits behave exactly as asset hits (criterion 3).
function hits(q: string, titles: readonly string[] = TITLES): string[] {
  const query: SearchQuery = { q };
  const assetHits = titles.filter((t) => matchesQuery(asset(t), query));
  const collectionHits = titles.filter((t) => matchesCollectionQuery(collection(t), query));
  expect(collectionHits).toEqual(assetHits);
  return assetHits;
}

// Same, with the term carried in the DESCRIPTION instead of the title, so the
// description side of the comparison is folded too (criterion 3).
function descriptionHits(q: string, descriptions: readonly string[] = TITLES): string[] {
  const query: SearchQuery = { q };
  const assetHits = descriptions.filter((d) => matchesQuery(asset('Untitled', d), query));
  const collectionHits = descriptions.filter((d) =>
    matchesCollectionQuery(collection('Untitled', d), query)
  );
  expect(collectionHits).toEqual(assetHits);
  return assetHits;
}

describe('free-text accent folding (issue #1406)', () => {
  // Criterion 1: every accent other than the Swedish three is ignored, in both
  // case directions (unaccented query -> accented title, and the reverse).
  it('finds Café with cafe, Müller with muller and Olé with ole', () => {
    expect(hits('cafe')).toEqual(['Café du Nord']);
    expect(hits('muller')).toEqual(['Müller Interview']);
    expect(hits('ole')).toEqual(['Olé']);
  });

  it('ignores accents regardless of the case typed on either side', () => {
    // Upper-case query against the stored mixed-case title.
    expect(hits('CAFE')).toEqual(['Café du Nord']);
    expect(hits('MULLER')).toEqual(['Müller Interview']);
    expect(hits('OLE')).toEqual(['Olé']);
    // Accented query against an unaccented stored title, and an accented query
    // whose accent differs in case from the stored one.
    expect(matchesQuery(asset('Cafe du Nord'), { q: 'Café' })).toBe(true);
    expect(matchesQuery(asset('CAFÉ DU NORD'), { q: 'café' })).toBe(true);
    expect(matchesQuery(asset('Müller Interview'), { q: 'MÜLLER' })).toBe(true);
    expect(matchesCollectionQuery(collection('Cafe du Nord'), { q: 'CAFÉ' })).toBe(true);
    expect(matchesCollectionQuery(collection('MÜLLER INTERVIEW'), { q: 'muller' })).toBe(true);
  });

  // Criterion 2: å ä ö are letters of their own, both directions, both cases.
  it('does not let o find ö, nor ö find an o-only title', () => {
    expect(hits('o')).toEqual(['Café du Nord', 'Olé', 'Olle']);
    expect(hits('o')).not.toContain('Öl');
    expect(hits('ö')).toEqual(['Öl']);
    expect(hits('ö')).not.toContain('Olle');
  });

  it('does not let a find å or ä, nor å/ä find an a-only title', () => {
    expect(hits('a')).toEqual(['Café du Nord']);
    expect(hits('a')).not.toContain('Ål');
    expect(hits('a')).not.toContain('Äpple');
    expect(hits('å')).toEqual(['Ål']);
    expect(hits('ä')).toEqual(['Äpple']);
    expect(hits('å')).not.toContain('Äpple');
    expect(hits('ä')).not.toContain('Ål');
  });

  it('keeps the Swedish letters distinct with the query in upper case too', () => {
    expect(hits('O')).toEqual(['Café du Nord', 'Olé', 'Olle']);
    expect(hits('Ö')).toEqual(['Öl']);
    expect(hits('A')).toEqual(['Café du Nord']);
    expect(hits('Å')).toEqual(['Ål']);
    expect(hits('Ä')).toEqual(['Äpple']);
  });

  it('keeps the Swedish letters distinct with the stored title in lower case', () => {
    const lower = ['öl', 'ål', 'äpple', 'olle', 'apa'];
    expect(hits('o', lower)).toEqual(['olle']);
    expect(hits('ö', lower)).toEqual(['öl']);
    expect(hits('a', lower)).toEqual(['apa']);
    expect(hits('å', lower)).toEqual(['ål']);
    expect(hits('ä', lower)).toEqual(['äpple']);
  });

  // Criterion 3: the description side folds identically, and collections behave
  // exactly as assets (asserted inside hits()/descriptionHits() for every case).
  it('applies the same fold to the description', () => {
    expect(descriptionHits('cafe')).toEqual(['Café du Nord']);
    expect(descriptionHits('muller')).toEqual(['Müller Interview']);
    expect(descriptionHits('o')).toEqual(['Café du Nord', 'Olé', 'Olle']);
    expect(descriptionHits('ö')).toEqual(['Öl']);
    expect(descriptionHits('å')).toEqual(['Ål']);
  });

  it('matches an accented term found only in the description', () => {
    const a = asset('Untitled clip', 'Interview with Jörgen Müller in a café');
    const c = collection('Untitled set', 'Interview with Jörgen Müller in a café');
    for (const q of ['cafe', 'muller', 'jörgen']) {
      expect(matchesQuery(a, { q })).toBe(true);
      expect(matchesCollectionQuery(c, { q })).toBe(true);
    }
    // `jorgen` must NOT match: the ö is a letter of its own.
    expect(matchesQuery(a, { q: 'jorgen' })).toBe(false);
    expect(matchesCollectionQuery(c, { q: 'jorgen' })).toBe(false);
  });

  it('matches a collection on exactly the terms that match an equivalent asset', () => {
    for (const q of ['cafe', 'CAFE', 'muller', 'ole', 'o', 'ö', 'a', 'å', 'ä', 'nord']) {
      for (const title of TITLES) {
        expect(matchesCollectionQuery(collection(title), { q })).toBe(
          matchesQuery(asset(title), { q })
        );
      }
    }
  });

  // Criterion 4: an all-ASCII query over all-ASCII content is untouched. Each
  // expectation below is the answer the pre-#1406 substring rule
  // (`name.toLowerCase().includes(q.toLowerCase())`) gives for the same input.
  it('answers an all-ASCII query exactly as the plain substring rule did', () => {
    const ascii = ['Olle', 'Cafe du Nord', 'Muller Interview', 'Apple', 'Nordic Noir'];
    expect(hits('ole', ascii)).toEqual([]);
    expect(hits('olle', ascii)).toEqual(['Olle']);
    expect(hits('cafe', ascii)).toEqual(['Cafe du Nord']);
    expect(hits('nord', ascii)).toEqual(['Cafe du Nord', 'Nordic Noir']);
    expect(hits('NORD', ascii)).toEqual(['Cafe du Nord', 'Nordic Noir']);
    expect(hits('o', ascii)).toEqual(['Olle', 'Cafe du Nord', 'Nordic Noir']);
    expect(hits('a', ascii)).toEqual(['Cafe du Nord', 'Apple']);
    expect(hits('zzz', ascii)).toEqual([]);
    expect(hits('du nord', ascii)).toEqual(['Cafe du Nord']);
  });

  it('leaves an all-ASCII string unchanged by the fold apart from case', () => {
    for (const s of ['Olle', 'Cafe du Nord', 'A7KD-000001', 'a-b_c.d/e 123']) {
      expect(foldForSearch(s)).toBe(s.toLowerCase());
    }
  });

  // Criterion 5: NFC vs NFD on either side is not a difference.
  it('matches across an NFC/NFD difference between the query and the title', () => {
    const nfc = 'Café du Nord'.normalize('NFC');
    const nfd = 'Café du Nord'.normalize('NFD');
    // Guard the premise of the test: the two really are different strings.
    expect(nfd).not.toBe(nfc);
    expect(matchesQuery(asset(nfd), { q: nfc })).toBe(true);
    expect(matchesQuery(asset(nfc), { q: nfd })).toBe(true);
    expect(matchesCollectionQuery(collection(nfd), { q: nfc })).toBe(true);
    expect(matchesCollectionQuery(collection(nfc), { q: nfd })).toBe(true);
  });

  it('matches a decomposed å ä ö against a composed one, and still keeps them distinct', () => {
    for (const word of ['Öl', 'Ål', 'Äpple']) {
      const nfc = word.normalize('NFC');
      const nfd = word.normalize('NFD');
      expect(nfd).not.toBe(nfc);
      expect(matchesQuery(asset(nfd), { q: nfc })).toBe(true);
      expect(matchesQuery(asset(nfc), { q: nfd })).toBe(true);
      expect(matchesCollectionQuery(collection(nfd), { q: nfc })).toBe(true);
    }
    // A decomposed stored `Öl` is still not found by `o`: the fold recomposes
    // before comparing, which is what stops the bare `o` inside `o` + U+0308
    // from matching.
    expect(matchesQuery(asset('Öl'.normalize('NFD')), { q: 'o' })).toBe(false);
    expect(matchesQuery(asset('Öl'), { q: 'o'.normalize('NFD') })).toBe(false);
    expect(matchesCollectionQuery(collection('Öl'.normalize('NFD')), { q: 'o' })).toBe(false);
    expect(matchesQuery(asset('Ål'.normalize('NFD')), { q: 'a' })).toBe(false);
    expect(matchesQuery(asset('Äpple'.normalize('NFD')), { q: 'a' })).toBe(false);
  });

  it('folds to NFC so the fold output is composed, not decomposed', () => {
    expect(foldForSearch('Öl')).toBe('öl');
    expect([...foldForSearch('Öl')]).toHaveLength(2);
    expect(foldForSearch('Café')).toBe('cafe');
    expect(foldForSearch('Müller')).toBe('muller');
    expect(foldForSearch('Ångström')).toBe('ångström');
  });

  it('strips accents on letters other than a and o, including stacked marks', () => {
    // Diaeresis/ring on a non-a/o base is an ordinary accent and is folded away.
    expect(foldForSearch('Ïle')).toBe('ile');
    expect(foldForSearch('Ÿ')).toBe('y');
    expect(foldForSearch('ů')).toBe('u');
    // Other diacritics on a/o are folded away as well — only the ring and the
    // diaeresis spell a Swedish letter.
    expect(foldForSearch('Olé')).toBe('ole');
    expect(foldForSearch('Ótúnde')).toBe('otunde');
    expect(foldForSearch('ñ')).toBe('n');
    expect(foldForSearch('Dvořák')).toBe('dvorak');
  });
});
