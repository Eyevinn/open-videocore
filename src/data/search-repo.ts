// Asset search repository (issue #10).
//
// Abstracts full-text + metadata search behind a workspace-scoped interface,
// mirroring the AssetRepository split: an in-memory implementation for tests /
// local dev (filters the InMemoryAssetRepository) and a CouchDB implementation
// using Mango queries (see couch-search-repo.ts). Both apply the workspace
// partition so a query can only ever reach the caller's own assets.

// Creator read accessor (issue #1369) — the SAME helper the asset read contract
// uses, imported rather than reading `asset.createdBy` by hand so the filter and
// the published `createdBy` member agree about what an asset's creator IS
// (including folding the in-memory `undefined` onto `null`).
// CONTRACT: `createdByFor(asset): CreatedBy | null`, src/data/asset-repo.ts.
import { createdByFor, type Asset, type AssetStatus } from './asset-repo.js';
import type { Collection } from './collection-repo.js';
import { withinCreatedRange } from './created-range.js';
import { isAcceptedUploadContentType, normaliseContentType } from './media-types.js';
// Media ID normalisation (ADR-028 §3.4, issue #1368) — the SAME definition the
// `/api/v1/assets/by-media-id/{mediaId}` resolver route uses, so an identifier
// accepted by the lookup is accepted by search on identical terms.
import { normaliseMediaId } from './media-id.js';

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

export interface SearchQuery {
  // Free-text query matched against name/description (case-insensitive, and
  // accent-insensitive except for `å ä ö` — see foldForSearch, issue #1406).
  q?: string;
  // Asset tags; an asset matches when it carries all requested tags.
  tags?: string[];
  // Container format filter (issue #822). Matched against the probe-extracted
  // `technicalMetadata.containerFormat`, which ffprobe reports as a
  // comma-separated family ("mov,mp4,m4a"). Accepts either a bare container
  // token ("mp4") or a common media MIME type ("video/mp4"), which is resolved
  // onto that family — the parameter is named `mimeType` on the wire, so it now
  // accepts what its name claims instead of silently matching nothing.
  mimeType?: string;
  // Free-form metadata filter (issue #12). An asset matches when, for every
  // key/value pair given here, its `metadata` carries that exact value
  // (strict equality on top-level keys).
  metadata?: Record<string, unknown>;
  // TAMS address lookup (issue #168, TAMS bridge epic #116). The index projects
  // the asset's machine-derived TAMS addressing (structural.tams, asset-
  // document.ts) so an asset can be looked up by its TAMS address. Both are
  // single-valued QUERY fields, matching the ADR-010 query contract:
  //   - tamsFlowId: a SINGLE flow UUID; an asset matches when this id is a
  //     MEMBER of its tamsFlowIds[] set (a source carries many flows, ADR-008,
  //     but a query addresses one flow at a time — ADR-010).
  //   - tamsTimerange: the canonical TAI timerange string, matched by EQUALITY.
  // The match is derived purely from the asset document, so the index stays
  // disposable/replayable: it can be rebuilt from asset state with no side
  // channel (issue #168 acceptance criterion).
  tamsFlowId?: string;
  tamsTimerange?: string;
  // Media ID (ADR-028 D9/§6.7, issue #1368). EXACT-EQUALITY filter on the
  // asset's `mediaId` — the same semantics `status` and `tamsTimerange` have,
  // and deliberately NOT a substring match: a partial Media ID match would
  // return the wrong asset for a near-miss identifier, and searching for a
  // Media ID is a lookup. Already normalised to the canonical upper-case form by
  // the route (normaliseMediaId, data/media-id.ts); the matcher normalises again
  // defensively so a direct repository caller cannot get a false miss.
  mediaId?: string;
  // Lifecycle status (issue #833). EXACT match on the asset's `status`, the
  // identical semantics `GET /api/v1/assets/` already has via
  // `ListOptions.status` (asset-repo.ts) -> `state` Mango mirror
  // (couch-asset-repo.ts buildSelector). Asset-only: collections have no
  // lifecycle state, so setting it excludes every collection hit.
  status?: AssetStatus;
  // Creator filter (issue #1371). A SET of principal ids; an asset matches when
  // its recorded creator id equals ANY of them (OR within the parameter), while
  // the filter as a whole is still ANDed with every other filter here — the same
  // shape `tags` has, with OR instead of AND between the values because an id
  // identifies one principal and an asset has exactly one creator, so requiring
  // all of them could only ever match nothing.
  //
  // An asset whose creator is `null` (pre-#1369, no resolvable principal, or a
  // creation path that records none — see `Asset.createdBy`, asset-repo.ts) NEVER
  // matches: "created by nobody we recorded" is not an answer to "created by
  // u-1". Asset-only, like `status` and `mediaId`: a collection carries no
  // creator, so asking for one excludes every collection hit.
  //
  // Matching is EXACT and case-sensitive on `CreatedBy.id` (asset-repo.ts), for
  // the same reason `mediaId` is exact: a near-miss identifier must not answer
  // with another user's assets. The display `name` is never matched — it is
  // decoration, never an identity (asset-repo.ts `CreatedBy`).
  createdBy?: string[];
  // Inclusive created-at range (issue #833), already normalised to canonical UTC
  // instants by the route (created-range.ts). Applies to assets AND collections
  // (both carry a `createdAt`), and — like every other filter here — is applied
  // to the whole matched set before the page slice, so it narrows `total` too.
  createdFrom?: string;
  createdTo?: string;
  // Server-side sort of the ASSET hits (issue #1356). Absent means "unsorted":
  // every backend keeps the order it produced before this field existed, so an
  // existing caller sees byte-identical pages (backward compatible). When set,
  // the sort is applied to the WHOLE matched set before the page slice — like
  // every filter here — so page 2 continues page 1 instead of ordering a page
  // in hand. Collection hits are NOT affected: they keep their existing
  // createdAt/id placement (issue #1356: "collection hits keep their current
  // placement").
  sort?: SearchSortField;
  // Direction of `sort`. Absent means the field's natural default
  // (`defaultSortOrder`): descending for the time/duration fields (newest,
  // longest first), ascending for the title. Ignored when `sort` is absent.
  order?: SearchSortOrder;
  page?: number;
  pageSize?: number;
}

// Sortable asset fields (issue #1356). Each name maps to ONE field that already
// exists on the Asset type (src/data/asset-repo.ts `Asset`), so nothing here
// invents storage:
//   - `title`    -> Asset.name          (asset-repo.ts Asset.name, the canonical
//                                        editorial title persisted at
//                                        `descriptive.title`)
//   - `createdAt`-> Asset.createdAt     (asset-repo.ts:858)
//   - `updatedAt`-> Asset.updatedAt     (asset-repo.ts:859)
//   - `duration` -> Asset.technicalMetadata.durationSeconds
//                                       (asset-repo.ts:375 TechnicalMetadata
//                                        .durationSeconds)
export const SEARCH_SORT_FIELDS = ['title', 'createdAt', 'updatedAt', 'duration'] as const;
export type SearchSortField = (typeof SEARCH_SORT_FIELDS)[number];

export const SEARCH_SORT_ORDERS = ['asc', 'desc'] as const;
export type SearchSortOrder = (typeof SEARCH_SORT_ORDERS)[number];

// The direction a field sorts in when the caller named a `sort` but no `order`
// (issue #1356): `desc` for the dates and the duration — newest/longest first is
// what an operator means by "sort by date" — and `asc` for the title, where A-Z
// is the expected reading order.
export function defaultSortOrder(field: SearchSortField): SearchSortOrder {
  return field === 'title' ? 'asc' : 'desc';
}

// The duration a `sort=duration` compares on, or undefined when the asset has
// none. Read defensively (and guarded against a non-finite value) because
// `technicalMetadata` is optional AND nullable on the Asset type — an asset that
// has not been probed, or whose probe failed (`technicalMetadataError`), simply
// has no duration and sorts last in BOTH directions.
export function assetSortDuration(asset: Asset): number | undefined {
  const seconds = asset.technicalMetadata?.durationSeconds;
  return typeof seconds === 'number' && Number.isFinite(seconds) ? seconds : undefined;
}

// Compare two assets on the named field in the named direction (issue #1356).
//
// Two rules make a paged sort usable:
//   - MISSING VALUES SORT LAST IN BOTH DIRECTIONS. Only `duration` can be
//     missing (name/createdAt/updatedAt are required on Asset), and an asset
//     with no duration is not "zero seconds long" — it is unknown, so it is
//     never allowed to lead an ascending page.
//   - TIES BREAK ON ASSET ID, ALWAYS ASCENDING, regardless of `order`. The id is
//     unique per workspace, so the total order is strict: no asset can shift
//     between two equal-keyed neighbours across requests and appear on two pages
//     (issue #1356 acceptance criterion 1). The tie-break direction is NOT
//     flipped with `order` because its job is determinism, not presentation.
export function compareAssetsBySort(
  a: Asset,
  b: Asset,
  sort: SearchSortField,
  order: SearchSortOrder
): number {
  const direction = order === 'asc' ? 1 : -1;
  let primary = 0;
  if (sort === 'duration') {
    const da = assetSortDuration(a);
    const db = assetSortDuration(b);
    if (da === undefined || db === undefined) {
      // Absent-last, evaluated BEFORE `direction` is applied so it holds for
      // `asc` and `desc` alike. Both absent falls through to the id tie-break.
      if (da !== undefined) return -1;
      if (db !== undefined) return 1;
      primary = 0;
    } else {
      primary = da === db ? 0 : da < db ? -1 : 1;
    }
  } else if (sort === 'title') {
    // Case-insensitive (issue #1356): "apple" sorts beside "Apple", not after
    // "Zebra" the way a raw code-unit comparison would order it.
    primary = a.name.toLowerCase().localeCompare(b.name.toLowerCase(), 'en');
  } else {
    // ISO-8601 UTC instants, so lexicographic order IS chronological order —
    // the same comparison the existing default ordering makes
    // (couch-search-repo.ts `a.createdAt.localeCompare(b.createdAt)`).
    const va = sort === 'createdAt' ? a.createdAt : a.updatedAt;
    const vb = sort === 'createdAt' ? b.createdAt : b.updatedAt;
    primary = va.localeCompare(vb);
  }
  if (primary !== 0) {
    return primary * direction;
  }
  return a.id.localeCompare(b.id);
}

// Apply the requested sort to a matched asset set (issue #1356). Shared by both
// SearchRepository implementations (inmemory-search-repo.ts,
// couch-search-repo.ts) so the order a caller gets does not depend on the
// backend — the same reason `matchesQuery` is shared.
//
// With no `sort` the input order is returned UNCHANGED (and the array is not
// copied), which is what keeps the default response byte-identical to the
// pre-#1356 behaviour.
export function sortAssetHits(assets: Asset[], query: SearchQuery): Asset[] {
  const sort = query.sort;
  if (!sort) {
    return assets;
  }
  const order = query.order ?? defaultSortOrder(sort);
  return [...assets].sort((a, b) => compareAssetsBySort(a, b, sort, order));
}

// A collection projected into the search surface (issue #561). Mirrors the
// asset-hit shape but carries only the descriptive projection (name +
// description/tags/custom from issue #559) — collections have no technical or
// TAMS metadata. The projection is derived purely from the collection document,
// so it stays disposable/rebuildable from the document store exactly like the
// asset projection (couch-search-repo.ts): there is no side-channel state.
export interface CollectionHit {
  // Discriminator so collection hits are unambiguously distinguishable from
  // asset hits in the combined response (issue #561 acceptance criterion).
  type: 'collection';
  id: string;
  name: string;
  description?: string;
  tags?: string[];
  custom?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface SearchResult {
  assets: Asset[];
  // Collection hits, surfaced distinctly from asset hits (issue #561). Present
  // as an empty array when nothing matches, so the field is always shaped the
  // same way regardless of backend or query.
  collections: CollectionHit[];
  total: number;
  page: number;
  // Count of matching COLLECTIONS (issue #561). `total` continues to count
  // matching ASSETS so the pre-existing asset pagination contract is unchanged;
  // collection paging is reported separately here.
  collectionTotal: number;
}

export interface SearchRepository {
  search(query: SearchQuery): Promise<SearchResult>;
}

// Project a stored collection into a search hit (issue #561). Pure and derived
// only from the collection document, so the collection projection is disposable
// and rebuildable from the document store — the same property the asset
// projection guarantees (couch-search-repo.ts fromDoc). The `type` discriminator
// is stamped here so every collection hit is distinguishable from an asset hit.
export function toCollectionHit(collection: Collection): CollectionHit {
  return {
    type: 'collection',
    id: collection.id,
    name: collection.name,
    description: collection.description,
    tags: collection.tags,
    custom: collection.custom,
    createdAt: collection.createdAt,
    updatedAt: collection.updatedAt
  };
}

// Collection tags (issue #559/#561). Read defensively — `tags` is optional and
// additive on the Collection type (collection-repo.ts), mirroring assetTags().
export function collectionTags(collection: Collection): string[] {
  const tags = collection.tags;
  return Array.isArray(tags) ? tags.filter((t): t is string => typeof t === 'string') : [];
}

// Combining marks that are ALWAYS stripped by the free-text fold (issue #1406):
// the whole Combining Diacritical Marks block U+0300–U+036F except the ring
// above (U+030A) and the diaeresis (U+0308), which are handled by the second
// alternative below. Written as two ranges around the two exceptions rather than
// as a negated class so the exception is visible in the pattern itself.
//
// The second alternative strips the ring/diaeresis too, but ONLY when it does
// not sit on `a`/`A`/`o`/`O` — i.e. everywhere `å ä ö Å Ä Ö` are not what the
// pair spells. `ü` is folded to `u` by it (the diaeresis follows `u`), `ï` to
// `i`, while `ä` and `ö` keep their mark and recompose.
//
// CONTRACT (CLAUDE.md rule 7): ECMA-262 `String.prototype.normalize` (ES2015,
// §22.1.3.13) with the "NFD"/"NFC" forms, and RegExp lookbehind assertions
// (ES2018) — both platform built-ins on Node >= 22 (package.json `engines.node`:
// ">=22"). Unicode: `a` U+0061 + U+030A = `å` U+00E5, + U+0308 = `ä` U+00E4;
// `o` U+006F + U+0308 = `ö` U+00F6 (and the U+00C5/U+00C4/U+00D6 upper-case
// pairs), which is the canonical decomposition NFD produces and NFC undoes.
//
// KNOWN EDGE (no behaviour change intended): `String.prototype.replace`
// evaluates each lookbehind against the ORIGINAL subject string, not against the
// partially-rewritten output (ECMA-262 §22.2.7.2 RegExpBuiltinExec runs on `S`;
// the replacements are only concatenated afterwards). So in a letter carrying
// SEVERAL combining marks the lookbehind sees the preceding MARK, not the base
// letter: in a decomposed `a` + U+0323 (dot below) + U+0308, the U+0308 is
// preceded by U+0323, `(?<![aAoO])` holds, and the diaeresis is stripped too —
// the sequence folds to `a` rather than recomposing to `ä`. Canonical ordering
// (NFD sorts the below-mark before the above-mark) means this is the form such
// input takes. It only affects multi-mark stacks, which no acceptance criterion
// of issue #1406 covers (those are about single-accent Latin text and `å ä ö`);
// a plain `ä`/`å`/`ö`, composed or decomposed, has exactly one mark and still
// takes the `(?<![aAoO])`-blocked path. Fixing it would mean matching the whole
// base+marks cluster in one pass instead of marks individually — deliberately
// not done here.
const STRIPPED_COMBINING_MARKS = /[̀-̇̉̋-ͯ]|(?<![aAoO])[̈̊]/gu;

// Fold one side of the free-text (`q`) comparison (issue #1406).
//
// Shared by the asset matcher (matchesQuery) and the collection matcher
// (matchesCollectionQuery) and applied to BOTH the stored string and the query,
// so the two surfaces cannot drift and `cafe` finds `Café` the same way on each.
//
// Three steps, in this order:
//   1. NFD — decompose every precomposed letter into base + combining marks, so
//      one rule can see the accent regardless of how the input was composed
//      (criterion 5: a query and a title differing only in NFC vs NFD match).
//   2. Strip the combining marks, EXCEPT the ring above / diaeresis sitting on
//      `a`/`o` — `å ä ö` are letters of their own in Swedish, not accented `a`
//      and `o` (criterion 2: `o` must not find `ö`, `a` must not find `å`/`ä`).
//   3. NFC — recompose. This is load-bearing, not cosmetic: without it a kept
//      `ö` stays the two code points `o` + U+0308, and a substring search for
//      `o` would find the `o` inside it, which is exactly the rule step 2 set
//      out to protect.
// Then lower-case, which is the case-insensitivity this comparison already had
// before this change.
//
// An all-ASCII string is returned unchanged apart from the lower-casing: ASCII
// carries no combining marks and is unaffected by either normalisation form, so
// an all-ASCII query keeps answering exactly the set it answered before
// (criterion 4).
export function foldForSearch(value: string): string {
  return value.normalize('NFD').replace(STRIPPED_COMBINING_MARKS, '').normalize('NFC').toLowerCase();
}

// Does the folded `haystack` contain `needle` (issue #1406)? Only the haystack
// is folded here: `needle` MUST already be folded by the caller, because the
// query term is folded once per request rather than once per candidate string.
// Both call sites (matchesQuery, matchesCollectionQuery) pre-fold it.
// The one place the free-text substring rule lives, so asset and collection
// matching stay in lockstep by construction. `undefined` (an absent
// description) never matches, which is the `?? false` the two call sites had
// before.
export function foldedIncludes(haystack: string | undefined, needle: string): boolean {
  return haystack === undefined ? false : foldForSearch(haystack).includes(needle);
}

// Match a collection against the shared SearchQuery (issue #561), mirroring
// matchesQuery() for assets so collection and asset search rules stay in
// lockstep:
//   - `q` matches case-insensitively, and accent-insensitively except for
//     `å ä ö` (issue #1406), over the collection name and description.
//   - `tags` requires ALL requested tags (AND semantics), like assets.
//   - `metadata.<key>=<value>` matches against the open `custom` bag (issue #559
//     ADR-005 typed-core + open-`custom`), the collection analogue of the asset
//     `descriptive.custom` -> `asset.metadata` projection.
//   - Asset-only filters (mimeType, tamsFlowId, tamsTimerange) can never match a
//     collection (collections carry no technical/TAMS metadata), so any of those
//     being set excludes all collections — a query that addresses assets by
//     container/TAMS is not asking for collections.
export function matchesCollectionQuery(collection: Collection, query: SearchQuery): boolean {
  // `status` joins the asset-only filters (issue #833): a collection has no
  // lifecycle state, so a query that asks for one is not asking for collections.
  // `mediaId` joins the asset-only filters (issue #1368): a Media ID identifies
  // an ASSET (ADR-028), collections are never minted one, so a query that asks
  // for one is not asking for collections.
  // `createdBy` joins them too (issue #1371): the immutable creator is recorded
  // on the ASSET document (`administrative.createdBy`, asset-document.ts) and a
  // collection has no creator field at all (collection-repo.ts `Collection`), so
  // a query that filters on one is not asking for collections — the same
  // reasoning, and the same consequence, as `status`.
  if (
    query.mimeType ||
    query.tamsFlowId ||
    query.tamsTimerange ||
    query.status ||
    query.mediaId ||
    (query.createdBy && query.createdBy.length > 0)
  ) {
    return false;
  }
  // The created-at range (issue #833) is NOT asset-only — a collection carries a
  // `createdAt` of its own, so the range applies to it on the same terms.
  if (!withinCreatedRange(collection.createdAt, query)) {
    return false;
  }
  if (query.q) {
    // Accent-folded on both sides (issue #1406), via the SAME helper the asset
    // matcher uses, so a collection answers a free-text term on identical terms
    // to an asset.
    const q = foldForSearch(query.q);
    const inName = foldedIncludes(collection.name, q);
    const inDescription = foldedIncludes(collection.description, q);
    if (!inName && !inDescription) {
      return false;
    }
  }
  if (query.tags && query.tags.length > 0) {
    const tags = collectionTags(collection);
    if (!query.tags.every((t) => tags.includes(t))) {
      return false;
    }
  }
  if (query.metadata) {
    const custom = collection.custom ?? {};
    for (const [key, value] of Object.entries(query.metadata)) {
      if (custom[key] !== value) {
        return false;
      }
    }
  }
  return true;
}

// Tags are stored as an optional, loosely-typed field on the asset document.
// They are not part of the core Asset lifecycle, so we read them defensively.
export function assetTags(asset: Asset): string[] {
  const tags = asset.tags;
  return Array.isArray(tags) ? tags.filter((t): t is string => typeof t === 'string') : [];
}

// The raw container format the `mimeType` filter matches against: the value
// extracted by the probe (issue #6), read from
// `Asset.technicalMetadata.containerFormat` (asset-repo.ts:312).
export function assetContainerFormat(asset: Asset): string | undefined {
  return asset.technicalMetadata?.containerFormat;
}

// The container format split into its family tokens.
//
// ffprobe reports `format.format_name` as a COMMA-SEPARATED format family, and
// the extractor stores that string verbatim
// (src/pipeline/metadata-extractor.ts:125 `containerFormat: format.format_name`)
// — so a real MP4 is persisted as `mov,mp4,m4a,3gp,3g2,mj2` and a WebM as
// `matroska,webm` (asserted in test/metadata-extraction.test.ts:128,189).
// Comparing the whole string by equality therefore missed the very values an
// operator would type ("mp4"), so we match per token. Tokens are lower-cased;
// comparison is case-insensitive throughout.
export function assetContainerFormatTokens(asset: Asset): string[] {
  const raw = assetContainerFormat(asset);
  if (!raw) {
    return [];
  }
  return raw
    .toLowerCase()
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

// MIME type -> container-format family (issue #822).
//
// The `mimeType` filter is documented and labelled as a MIME type but compares
// against the probe's container format, which is NEVER a MIME type: `video/mp4`
// could not match anything, and the failure was silent (an empty result set).
// Rather than rename the parameter out from under existing callers, we map the
// common media MIME types onto the container family tokens ffprobe actually
// emits, so the filter accepts what it claims AND keeps accepting bare
// container values ("mp4", "webm") as before.
//
// Each entry lists the format_name tokens that legitimately carry that MIME
// type. The mov/mp4/m4a family is one ffprobe format, so `video/mp4` and
// `video/quicktime` both address it (issue #822: "video/mp4 matches an asset
// whose containerFormat is mp4 or mov"). For the same reason `video/3gpp` and
// `video/3gpp2` address it too: the probe output captured in
// test/osc-ffprobe.test.ts:18 ("Input #0, mov,mp4,m4a,3gp,3g2,mj2") shows
// ffprobe reports ONE family string for all of them, so the `3gp`/`3g2` tokens
// are not separable from `mp4`/`mov` after the fact. `video/3gpp` is an accepted
// upload content type (UPLOAD_CONTENT_TYPES), so it has to resolve here rather
// than be told it is unsupported.
const MIME_TYPE_CONTAINER_ALIASES: Readonly<Record<string, readonly string[]>> = {
  'video/mp4': ['mp4', 'mov', 'm4v', 'm4a', '3gp', '3g2', 'mj2', 'isom', 'mp42'],
  'application/mp4': ['mp4', 'mov', 'm4v', 'm4a'],
  'audio/mp4': ['mp4', 'mov', 'm4a'],
  'video/3gpp': ['3gp', '3g2', 'mp4', 'mov', 'm4a'],
  'video/3gpp2': ['3g2', '3gp', 'mp4', 'mov'],
  'video/quicktime': ['mov', 'mp4', 'qt'],
  'video/webm': ['webm', 'matroska'],
  'audio/webm': ['webm', 'matroska'],
  'video/x-matroska': ['matroska', 'mkv', 'webm'],
  'video/x-msvideo': ['avi'],
  'video/mp2t': ['mpegts', 'ts'],
  'video/mpeg': ['mpeg', 'mpegvideo', 'mpegts'],
  'video/ogg': ['ogg', 'ogv'],
  'audio/ogg': ['ogg', 'oga'],
  'video/x-flv': ['flv'],
  'audio/mpeg': ['mp3'],
  'audio/aac': ['aac', 'adts'],
  'audio/flac': ['flac'],
  'audio/wav': ['wav'],
  'audio/x-wav': ['wav'],
  'audio/vnd.wave': ['wav']
};

// A filter value is MIME-shaped when it carries the `type/subtype` separator.
// A container format token never contains `/` (it comes from ffprobe's
// format_name), so a MIME-shaped value can only ever match through the alias
// map above.
export function isMimeTypeShaped(value: string): boolean {
  return value.includes('/');
}

// The container tokens a MIME-shaped filter value addresses, or undefined when
// the value is not a recognised MIME type. Parameters are dropped before lookup
// (e.g. `video/mp4; codecs="avc1.42E01E"`).
export function containerAliasesForMimeType(value: string): readonly string[] | undefined {
  return MIME_TYPE_CONTAINER_ALIASES[normaliseContentType(value)];
}

// Every MIME type the filter can resolve, sorted — surfaced in the 400 message
// so a caller that used an unsupported one is told what IS accepted.
export function supportedMimeTypeFilters(): string[] {
  return Object.keys(MIME_TYPE_CONTAINER_ALIASES).sort();
}

// True when the value can never match ANY asset in this system, which is what
// makes it worth rejecting at the boundary rather than answering with an empty
// page (issue #822 acceptance criterion 3). Three conditions, all required:
//
//   1. it is MIME-shaped — a bare container token like `avi` may simply match
//      nothing today and match tomorrow, so it is a legitimate empty result;
//   2. no alias maps it onto a container family; AND
//   3. it is not a content type this API accepts on upload
//      (UPLOAD_CONTENT_TYPES, data/media-types.ts).
//
// Condition 3 is the one that keeps the claim above honest. An accepted upload
// type CAN be carried by a real asset, so rejecting it would be telling an
// operator that a format this product ingests is unsupported vocabulary — and
// would turn a request that used to answer 200 into a hard error. Such a value
// falls through to an ordinary (possibly empty) result instead. Deriving this
// from the shared array rather than restating it means registering a new upload
// type cannot leave a stale rejection behind.
export function isUnmatchableMimeTypeFilter(value: string): boolean {
  const trimmed = value.trim();
  return (
    isMimeTypeShaped(trimmed) &&
    containerAliasesForMimeType(trimmed) === undefined &&
    !isAcceptedUploadContentType(trimmed)
  );
}

// Match one asset against the `mimeType` filter (issue #822). Accepts either a
// MIME type (mapped onto the container family) or a bare container token, and
// matches per token so the comma-separated ffprobe family string is handled.
export function matchesMimeTypeFilter(asset: Asset, filter: string): boolean {
  const value = filter.trim().toLowerCase();
  if (value.length === 0) {
    // A blank filter is NOT "no filter": returning true here would silently turn
    // `?mimeType=%20` into a request for every asset — the same class of
    // wrong-but-plausible answer issue #822 is about, inverted. The route
    // schema trims and rejects a blank value (400) before reaching here, so this
    // is belt-and-braces for any other caller of the matcher.
    return false;
  }
  const tokens = assetContainerFormatTokens(asset);
  if (tokens.length === 0) {
    return false;
  }
  const aliases = containerAliasesForMimeType(value);
  if (aliases) {
    return aliases.some((alias) => tokens.includes(alias));
  }
  if (isMimeTypeShaped(value)) {
    // A MIME type with no alias cannot be compared against a container token.
    // Where it is also not an accepted upload type the route has already
    // rejected it (isUnmatchableMimeTypeFilter); where it IS one — e.g. an
    // `image/*` still, or `application/octet-stream` — it reaches here and
    // matches nothing, because no MIME type is recoverable from format_name.
    return false;
  }
  // Bare container value. Match a single family token ("mp4" against
  // "mov,mp4,m4a"), or the whole stored string ("mov,mp4,m4a" verbatim) so a
  // caller that already filters on the exact persisted value keeps working.
  return tokens.includes(value) || assetContainerFormat(asset)?.toLowerCase() === value;
}

// TAMS flow ids projected onto the asset for address lookup (issue #168). Read
// defensively — the field is optional/additive (present only on assets bridged
// into a TAMS, epic #116) and predates by no schema bump (asset-repo.ts).
export function assetTamsFlowIds(asset: Asset): string[] {
  const ids = asset.tamsFlowIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
}

// The canonical Media ID a free-text term addresses, or undefined when the term
// is not a Media ID at all (ADR-028 §3.4, issue #1368).
//
// This is what makes `GET /api/v1/search/?q=A7KD-000001` answer with the asset:
// `q` is otherwise a case-insensitive SUBSTRING match over name/description, and
// a Media ID appears in neither. The term must normalise to a COMPLETE Media ID
// — the match is exact equality on `mediaId`, never a partial or prefix match —
// so a near-miss identifier returns nothing rather than someone else's asset
// (the hazard ADR-028 §6.7 names when it rules out folding the Media ID into
// free text as a substring). A term that is not a Media ID leaves `q` behaving
// exactly as before.
export function mediaIdSearchTerm(q: string | undefined): string | undefined {
  return q === undefined ? undefined : normaliseMediaId(q);
}

// Match one asset against the creator filter (issue #1371).
//
// OR over the requested ids: an asset matches when its recorded creator id
// equals any one of them, so `?createdBy=u-1&createdBy=u-2` is "either user".
// An asset with NO recorded creator (`createdBy` null/undefined) never matches,
// which is why the read accessor is used rather than a raw field read: it folds
// both absent representations onto the same `null`.
// CONTRACT: `createdByFor` / `CreatedBy.id` (src/data/asset-repo.ts).
export function matchesCreatedBy(asset: Asset, ids: readonly string[]): boolean {
  const creator = createdByFor(asset);
  if (creator === null) {
    return false;
  }
  return ids.includes(creator.id);
}

// Exact Media ID equality against the asset, on canonical form (issue #1368).
// Normalises the query side so a lower- or mixed-case value matches the stored
// upper-case one; an asset with no `mediaId` (created before #1366, or not yet
// backfilled) can never match.
export function matchesMediaId(asset: Asset, value: string): boolean {
  const canonical = normaliseMediaId(value);
  return canonical !== undefined && asset.mediaId === canonical;
}

export function clampPage(page?: number): number {
  if (page === undefined || Number.isNaN(page)) {
    return 1;
  }
  return Math.max(1, Math.floor(page));
}

export function clampPageSize(pageSize?: number): number {
  if (pageSize === undefined || Number.isNaN(pageSize)) {
    return DEFAULT_PAGE_SIZE;
  }
  return Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(pageSize)));
}

// Shared in-memory matcher used by the in-memory repo and as the CouchDB
// fallback when the text index is unavailable. Keeps match semantics identical
// across backends.
export function matchesQuery(asset: Asset, query: SearchQuery): boolean {
  // Exact-filter tier first, and deliberately INDEPENDENT of `q` (issue #833
  // acceptance criterion: a status filter answers the same set whether or not
  // free text is supplied). Exact match on `Asset.status`, the same comparison
  // `InMemoryAssetRepository.list` makes for `GET /api/v1/assets/?status=`.
  if (query.status && asset.status !== query.status) {
    return false;
  }
  // Media ID exact-equality filter (ADR-028 D9, issue #1368), in the exact-filter
  // tier beside `status` and independent of `q`.
  if (query.mediaId && !matchesMediaId(asset, query.mediaId)) {
    return false;
  }
  // Creator filter (issue #1371), in the exact-filter tier beside `status` and
  // `mediaId` and likewise independent of `q`. An empty array is treated as "no
  // filter" (the route never produces one — it normalises an all-blank value to
  // undefined — so this only guards a direct repository caller).
  if (query.createdBy && query.createdBy.length > 0 && !matchesCreatedBy(asset, query.createdBy)) {
    return false;
  }
  if (!withinCreatedRange(asset.createdAt, query)) {
    return false;
  }
  if (query.q) {
    // Accent-folded on both sides (issue #1406): `cafe` finds `Café`, `muller`
    // finds `Müller`, while `å ä ö` stay letters of their own so `o` never finds
    // `ö`. The fold is applied to the stored name AND description and to the
    // query, through the same helper matchesCollectionQuery uses.
    const q = foldForSearch(query.q);
    const inName = foldedIncludes(asset.name, q);
    const inDescription = foldedIncludes(asset.description, q);
    // A `q` that IS a complete Media ID also matches the asset carrying it
    // (issue #1368), so `?q=A7KD-000001` — in any case, hyphen optional —
    // answers with that asset. Exact equality only: the substring tier above
    // covers name/description, and a partial Media ID deliberately matches
    // nothing (ADR-028 §6.7).
    const mediaIdTerm = mediaIdSearchTerm(query.q);
    const isMediaIdHit = mediaIdTerm !== undefined && asset.mediaId === mediaIdTerm;
    if (!inName && !inDescription && !isMediaIdHit) {
      return false;
    }
  }
  if (query.tags && query.tags.length > 0) {
    const tags = assetTags(asset);
    if (!query.tags.every((t) => tags.includes(t))) {
      return false;
    }
  }
  // Container/MIME filter (issue #822). Delegated so both backends share one
  // definition of "matches": MIME types map onto the ffprobe container family,
  // bare container values match a single family token.
  if (query.mimeType) {
    if (!matchesMimeTypeFilter(asset, query.mimeType)) {
      return false;
    }
  }
  if (query.metadata) {
    const md = asset.metadata ?? {};
    for (const [key, value] of Object.entries(query.metadata)) {
      if (md[key] !== value) {
        return false;
      }
    }
  }
  // TAMS address lookup (issue #168). A query addresses one flow by a single
  // UUID; the asset matches when that id is a MEMBER of its projected flow set.
  if (query.tamsFlowId) {
    if (!assetTamsFlowIds(asset).includes(query.tamsFlowId)) {
      return false;
    }
  }
  // Canonical timerange is matched by exact equality (ADR-010).
  if (query.tamsTimerange) {
    if (asset.tamsTimerange !== query.tamsTimerange) {
      return false;
    }
  }
  return true;
}
