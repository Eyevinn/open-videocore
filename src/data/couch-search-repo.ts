// CouchDB-backed asset search (issue #10).
//
// Implements SearchRepository on top of WorkspaceCouch. Structured filters
// (mimeType, tags) are pushed down into a partitioned Mango query (/_find) so
// CouchDB does the work and never scans another workspace's partition. Free-text
// (`q`) is applied with the shared matchesQuery matcher over the candidate set:
// CouchDB's Lucene full-text index is optional and not guaranteed to be present
// on every deployment, so we degrade gracefully to substring matching rather
// than failing the request when no text index is available.

import { type Asset, MAX_LIMIT } from './asset-repo.js';
import { AssetDocumentSchema, fromAssetDocument } from './asset-document.js';
import type { StoredDoc, StackCouch } from './couchdb.js';
import type { CollectionRepository } from './collection-repo.js';
// Media ID normalisation + the free-text Media ID term (ADR-028 §3.4/§6.7,
// issue #1368), and the covering index the asset repository's own Media ID
// lookup declares — imported rather than re-declared so both lookups share one
// index and one definition of the accepted grammar.
import { normaliseMediaId } from './media-id.js';
import { MEDIA_ID_LOOKUP_INDEX } from './couch-asset-repo.js';
import {
  clampPage,
  clampPageSize,
  matchesCollectionQuery,
  matchesQuery,
  mediaIdSearchTerm,
  sortAssetHits,
  toCollectionHit,
  type CollectionHit,
  type SearchQuery,
  type SearchRepository,
  type SearchResult
} from './search-repo.js';

const RESOURCE_TYPE = 'asset';

export type CouchFactory = () => StackCouch;

export class CouchSearchRepository implements SearchRepository {
  constructor(
    private readonly couchFor: CouchFactory,
    // Collection projection source (issue #561). Optional so existing callers
    // that only search assets are unchanged; when absent no collection hits are
    // produced. Injected as the CollectionRepository (not re-implemented here)
    // so collections are reconstructed by the SAME authoritative mapping
    // couch-collection-repo.ts uses — the search and read projections cannot
    // drift, and the projection stays disposable/rebuildable from the document
    // store (couch-collection-repo.list()).
    private readonly collections?: CollectionRepository
  ) {}

  async search(query: SearchQuery): Promise<SearchResult> {
    const couch = this.couchFor();
    const page = clampPage(query.page);
    const pageSize = clampPageSize(query.pageSize);

    // Push structured filters into Mango; free-text is applied in-process.
    const selector = buildSelector(query);
    const docs = await couch.find(selector, { limit: MAX_LIMIT });
    const candidates = await withMediaIdHit(couch, query, docs);
    const matched = candidates
      .filter((d) => d.resourceType === RESOURCE_TYPE)
      .map(fromDoc)
      .filter((a) => matchesQuery(a, query))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

    // Optional server-side sort (issue #1356). Applied in-process, after the
    // default createdAt/id ordering above and BEFORE the page slice, for the
    // same reason `q` is applied in-process: the candidate set is already
    // materialised here (one `_find` capped at MAX_LIMIT), so re-ordering it
    // needs no `sort` clause on the Mango query and therefore no new index —
    // CouchDB requires a matching index for every field in a Mango `sort`, and
    // `sort=duration` would need one over the nested technical-metadata field
    // that no deployment has. A no-op returning the same array when no `sort`
    // was requested, so the default order is unchanged.
    const ordered = sortAssetHits(matched, query);

    const start = (page - 1) * pageSize;

    // Collection projection (issue #561). Reuse the collection repo's list()
    // (a Mango query over resourceType: 'collection'), then apply the shared
    // matchesCollectionQuery in-process — mirroring how the asset path filters
    // the reconstructed Asset with matchesQuery. This keeps the collection
    // projection derived purely from collection documents (rebuildable) and its
    // match rules in lockstep with the in-memory backend.
    let collectionHits: CollectionHit[] = [];
    let collectionTotal = 0;
    if (this.collections) {
      const all = await this.collections.list();
      const matchedCollections = all
        .filter((c) => matchesCollectionQuery(c, query))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      collectionTotal = matchedCollections.length;
      collectionHits = matchedCollections.slice(start, start + pageSize).map(toCollectionHit);
    }

    return {
      assets: ordered.slice(start, start + pageSize),
      collections: collectionHits,
      total: matched.length,
      collectionTotal,
      page
    };
  }
}

// Guarantee the exact Media ID hit for a free-text `q` that IS a Media ID
// (issue #1368), then hand the union to the shared in-process matcher.
//
// Why this is needed: `q` is NOT pushed down (see buildSelector's #345 note), so
// the candidate set above is the first MAX_LIMIT documents of the workspace.
// Past that horizon a free-text term silently misses — tolerable for a substring
// search, NOT tolerable for an identifier lookup, which must either find the one
// asset or honestly say it does not exist. So when `q` normalises to a complete
// Media ID we additionally resolve it with an exact `$eq` on the top-level
// `mediaId` mirror (toDoc, couch-asset-repo.ts) and merge the document in,
// de-duplicated by `_id`. One extra `_find` with `limit: 1`, only for a term
// that is a Media ID, and the shared `matchesQuery` still decides the match — so
// every other filter in the query still applies to the merged document.
//
// The explicit `mediaId` filter needs none of this: buildSelector pushes it down
// as its own `$eq`, so the database returns the single document directly.
async function withMediaIdHit(
  couch: StackCouch,
  query: SearchQuery,
  docs: StoredDoc[]
): Promise<StoredDoc[]> {
  const term = mediaIdSearchTerm(query.q);
  if (!term || docs.some((d) => String(d['mediaId'] ?? '') === term)) {
    return docs;
  }
  await declareMediaIdIndexBestEffort(couch);
  const extra = await couch.find(
    { resourceType: RESOURCE_TYPE, mediaId: { $eq: term } },
    { limit: 1 }
  );
  if (extra.length === 0) {
    return docs;
  }
  const seen = new Set(docs.map((d) => d._id));
  return [...docs, ...extra.filter((d) => !seen.has(d._id))];
}

// Declare the Media ID covering index, best effort — never fails a search. The
// equality `_find` above works without it; a database whose runtime credential
// cannot write design documents simply stays unindexed, the same contract
// couch-pipeline-repo.ts:289 and CouchAssetRepository.getByMediaId declare under.
// The SAME MangoIndexDef the asset repository uses, so the two lookups share one
// index rather than creating a second over identical fields.
async function declareMediaIdIndexBestEffort(couch: StackCouch): Promise<void> {
  try {
    await couch.ensureIndex(MEDIA_ID_LOOKUP_INDEX);
  } catch {
    // Swallowed on purpose: an equality query needs no index.
  }
}

function buildSelector(query: SearchQuery): Record<string, unknown> {
  const selector: Record<string, unknown> = { resourceType: RESOURCE_TYPE };
  // NOTE (issue #345): `mimeType`, `tags`, and free-text `q` are NOT pushed down
  // as Mango selectors. The persisted four-namespace document (ADR-005,
  // asset-document.ts) stores these under `descriptive.tags` and
  // `technical.container` — there is NO top-level `tags` / `technicalMetadata`
  // mirror — so a top-level `{ tags: { $all } }` / `{ technicalMetadata: {...} }`
  // selector matched zero documents and the endpoint returned empty for every
  // tag / mimeType query (and any query combined with one). Instead we fetch the
  // workspace-partitioned asset set and let the shared in-process `matchesQuery`
  // filter on the RECONSTRUCTED Asset (fromDoc -> fromAssetDocument reads the
  // `descriptive` namespace), the same reconstructed shape
  // couch-asset-repo.search() filters on — which keeps the projection
  // replayable from asset state alone.
  //
  // The two endpoints are NOT in lockstep on the free-text rule itself (issue
  // #1406): `matchesQuery` folds accents through search-repo.ts foldForSearch
  // (all combining marks except the ring/diaeresis spelling `å ä ö`), while
  // couch-asset-repo.search() — the deprecated `GET /api/v1/assets/search`
  // alias — still does a plain lower-cased substring match over the raw stored
  // strings. They agree for an all-ASCII query (test/search-parity.test.ts);
  // for an accented one only the canonical endpoint matches accent-insensitively.
  // TAMS address lookup (issue #168, epic #116). The persisted document carries
  // the machine-derived addressing under the four-namespace `structural.tams`
  // block (asset-document.ts: structural.tams.flowIds[] / .timerange). Push both
  // down as dotted Mango selectors so CouchDB filters within the workspace
  // partition. `$elemMatch $eq` matches a single flow UUID against the flowIds
  // array (a source carries many flows, ADR-008, but a query addresses one flow
  // — ADR-010); the timerange is an exact-equality match. The in-process
  // matchesQuery pass re-checks both, so behaviour is identical across backends
  // and the projection stays disposable/replayable (derived only from the doc).
  if (query.tamsFlowId) {
    selector['structural.tams.flowIds'] = { $elemMatch: { $eq: query.tamsFlowId } };
  }
  if (query.tamsTimerange) {
    selector['structural.tams.timerange'] = { $eq: query.tamsTimerange };
  }
  // Lifecycle status + created-at range (issue #833) ARE pushed down, unlike
  // tags/mimeType/metadata above. Both address fields that genuinely exist on
  // the stored document, so neither repeats the #345 mistake:
  //   - `state` is the top-level lifecycle mirror written by
  //     couch-asset-repo.ts `toDoc()` and already used by that repo's own
  //     `buildSelector()` to serve `GET /api/v1/assets/?status=`. Reusing it
  //     here is what makes the two endpoints' status semantics identical.
  //   - `administrative.createdAt` is a REQUIRED field of AssetDocumentSchema
  //     (asset-document.ts); `$gte`/`$lte` over it is the Mango condition-
  //     operator contract cited in couch-asset-repo.ts buildSelector().
  // Pushing them down also matters for completeness, not just speed: this
  // method fetches at most MAX_LIMIT candidates, so narrowing in the database
  // means the cap applies to MATCHING documents rather than to the whole
  // workspace. The in-process `matchesQuery` pass re-checks both, so the match
  // semantics remain identical to the in-memory backend.
  if (query.status) {
    selector['state'] = query.status;
  }
  // Media ID exact-equality filter (ADR-028 D9/§6.7, issue #1368) IS pushed
  // down: `mediaId` is the top-level mirror `toDoc()` writes beside `slug`
  // (couch-asset-repo.ts), so this addresses a field that genuinely exists on
  // the stored document — it does not repeat the #345 mistake. `$eq` matches the
  // `structural.tams.timerange` form above and is exact and case-sensitive,
  // which is why the route normalises to canonical upper case first
  // (normaliseMediaId). The in-process matchesQuery pass re-checks it, so the
  // in-memory and CouchDB backends agree.
  //
  // Caveat inherited from the mirror (couch-asset-repo.ts): a document written
  // before the mirror existed carries no `mediaId` key, so this filter cannot
  // find an un-backfilled asset — which is exactly what ADR-028 D10's backfill
  // is for.
  if (query.mediaId) {
    const canonical = normaliseMediaId(query.mediaId);
    if (canonical) {
      selector['mediaId'] = { $eq: canonical };
    }
  }
  // Creator filter (issue #1371) IS pushed down, for the same reason `state` and
  // `administrative.createdAt` are: it addresses a field that genuinely exists on
  // the stored document — `administrative.createdBy.id` (`CreatedBySchema` under
  // `AssetDocumentSchema.administrative.createdBy`, asset-document.ts) — so it
  // does not repeat the #345 mistake of selecting on a top-level mirror that was
  // never written. `$in` expresses the OR over the requested ids in ONE selector;
  // it is exact and case-sensitive, matching the `mediaId`/timerange `$eq`
  // push-downs, because an identifier lookup must not answer with a near miss.
  //
  // It also gives the null-creator rule for free: CouchDB's condition operators
  // require the field to EXIST in the document, so an asset with no recorded
  // creator (no `administrative.createdBy` block at all — every pre-#1369
  // document, and every asset created on a path that records none) is not
  // selected. The in-process `matchesQuery` pass re-checks the same rule via
  // `matchesCreatedBy`, so the CouchDB and in-memory backends agree.
  if (query.createdBy && query.createdBy.length > 0) {
    selector['administrative.createdBy.id'] = { $in: [...query.createdBy] };
  }
  if (query.createdFrom !== undefined || query.createdTo !== undefined) {
    const range: Record<string, string> = {};
    if (query.createdFrom !== undefined) {
      range['$gte'] = query.createdFrom;
    }
    if (query.createdTo !== undefined) {
      range['$lte'] = query.createdTo;
    }
    selector['administrative.createdAt'] = range;
  }
  // Operator metadata (issue #12) is NOT pushed down either: it is persisted
  // under `descriptive.custom.<key>` (asset-document.ts -> fromAssetDocument maps
  // it to `asset.metadata`), so a top-level `metadata.<key>` selector matched
  // zero documents (same root cause as tags/mimeType, issue #345). The shared
  // `matchesQuery` re-checks `asset.metadata` in-process on the reconstructed
  // Asset, so metadata filtering stays correct without the broken push-down.
  return selector;
}

// Rebuild the Asset from the persisted four-namespace document by parsing it
// through AssetDocumentSchema and delegating to fromAssetDocument — the same
// path couch-asset-repo.ts uses (issue #168). This populates every projected
// field (including the flat tamsFlowIds / tamsTimerange derived from the
// `structural.tams` block) from one authoritative mapping, so search and read
// stay in lockstep rather than maintaining a second, divergent projection.
function fromDoc(doc: StoredDoc): Asset {
  const localId = String(doc['localId'] ?? stripPartition(doc._id));
  const document = AssetDocumentSchema.parse({
    ...doc,
    _id: localId,
    type: 'asset',
    schemaVersion: 1
  });
  return fromAssetDocument(document);
}

function stripPartition(id: string): string {
  const idx = id.indexOf(':');
  return idx >= 0 ? id.slice(idx + 1) : id;
}
