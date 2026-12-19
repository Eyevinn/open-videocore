// Workspace-scoped search router (issue #10).
//
// GET /api/v1/search?q=&tags=&mimeType=&createdBy=&tamsFlowId=&tamsTimerange=&sort=&order=&page=&pageSize=
// — full-text + metadata search over the caller's assets. Behind `authenticate`,
// so each handler runs with a validated request.workspaceId and the search repo
// scopes every query to that workspace. `tags` may be repeated or comma-separated.
//
// Creator filter (issue #1371): `createdBy` is repeatable and its values combine
// as OR, matched by exact equality against the asset's immutable recorded
// creator id. An asset with no recorded creator (`createdBy: null`) never
// matches.
//
// TAMS address lookup (issue #168, epic #116): `tamsFlowId` (a flow UUID) and
// `tamsTimerange` (ADR-008 TAI grammar) let a caller find an asset by its TAMS
// address. The addressing is projected into the search index from the asset's
// `structural.tams` block, so the index stays disposable/replayable (rebuildable
// from asset state alone). A malformed value is a 400 at the boundary.
//
// Free-form operator metadata (issue #12) is filtered with `metadata.<key>=<value>`
// query params (e.g. ?metadata.genre=documentary&metadata.language=sv). Each pair
// is an exact-match (string) filter; an asset matches when it carries all of them.

import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { WorkspaceAccessError } from '../data/guard.js';
import { TamsFlowIdSchema, TamsTimerangeSchema } from '../data/asset-document.js';
import { ASSET_STATUSES, type Asset } from '../data/asset-repo.js';
// Per-asset retention window on the read contract (issue #1034). This endpoint
// serves archived assets (`?status=archived` below), and the deprecated alias
// `GET /api/v1/assets/search` — which advertises THIS endpoint as its
// `successor-version` — already carries `retention` on its hits, so the window
// is projected here too rather than leaving the successor poorer than the alias
// it replaces. Shape and projection are the SAME shared definitions the assets
// router uses (src/data/asset-retention.ts), not a parallel declaration.
import {
  assetRetentionWindow,
  AssetRetentionWindowSchema,
  type AssetRetentionWindow
} from '../data/asset-retention.js';
// Boot/fallback resolution of the archived-asset retention window from the
// environment (12-factor), used when the router is wired without a live getter —
// identical to src/routes/assets.ts.
import { archiveRetentionMsFromEnv } from './retention.js';
import {
  CreatedFromSchema,
  CreatedToSchema,
  resolveCreatedRange
} from '../data/created-range.js';
import {
  MAX_PAGE_SIZE,
  SEARCH_SORT_FIELDS,
  SEARCH_SORT_ORDERS,
  isUnmatchableMimeTypeFilter,
  supportedMimeTypeFilters,
  type SearchRepository
} from '../data/search-repo.js';
import { authGate } from '../auth/middleware.js';
// Bound of a forwarded principal identifier (issue #1361) — reused as the bound
// of one `createdBy` filter value (issue #1371) so the filter accepts exactly
// the identifiers that can actually have been recorded as a creator, instead of
// declaring a second, divergent length limit.
// CONTRACT: `USER_ID_MAX_LENGTH` = 256 (src/auth/principal.ts).
import { USER_ID_MAX_LENGTH } from '../auth/principal.js';
// Media ID normalisation (ADR-028 §3.4, issue #1368) — the SAME definition the
// `/api/v1/assets/by-media-id/{mediaId}` resolver route and the shared matcher
// use, so an identifier accepted by the lookup is accepted here on identical
// terms.
import { normaliseMediaId } from '../data/media-id.js';

const errorSchema = z.object({ error: z.string(), message: z.string().optional() });

const transitionSchema = z.object({
  at: z.string(),
  from: z.string().nullable(),
  to: z.string(),
  // Why a background settle moved the asset (issue #1085). Mirrors the same
  // optional member on the assets router's transition schema
  // (src/routes/assets.ts) so a hit's history reads identically here.
  reason: z.string().optional()
});

const audioTrackSchema = z.object({
  index: z.number(),
  codec: z.string(),
  channels: z.number(),
  sampleRateHz: z.number()
});

const technicalMetadataSchema = z.object({
  codec: z.string(),
  width: z.number(),
  height: z.number(),
  durationSeconds: z.number(),
  bitrateBps: z.number(),
  containerFormat: z.string(),
  audioTracks: z.array(audioTrackSchema),
  extractedAt: z.string(),
  // Same two optional probe fields the asset read exposes (issue #1066): declared
  // here as well so a hit reports the same technical metadata as GET /assets/{id}
  // instead of silently dropping them from the projection.
  frameRate: z.number().optional(),
  startTimecode: z.string().optional()
});

const manifestUrlsSchema = z.object({
  hls: z.string().optional(),
  dash: z.string().optional()
});

const renditionSchema = z.object({
  id: z.string(),
  label: z.string(),
  width: z.number(),
  height: z.number(),
  objectKey: z.string(),
  codec: z.string().optional(),
  bitrateBps: z.number().optional()
});

const assetSchema = z.object({
  id: z.string(),
  // Canonical editorial title of the asset (issue #347) — the same single
  // documented location for title as GET /assets/:id. Whether a client set the
  // title through the ingest `title` field or the legacy `name` alias, it is
  // persisted to `descriptive.title` and surfaced here as `name`.
  name: z
    .string()
    .describe(
      'Canonical editorial title of the asset (persisted at ' +
        '`descriptive.title`). The free-text `q` parameter matches against ' +
        'this field regardless of whether the client set the title through ' +
        'the ingest `title` field or the legacy `name` alias.'
    ),
  description: z.string().optional(),
  // Media ID (ADR-028, issue #1368) — the same read-only, server-minted
  // identifier `assetSchema` in src/routes/assets.ts publishes, projected here
  // so a caller that searched BY Media ID (`?mediaId=` or `?q=<media id>`) can
  // read back the value that matched instead of correlating by `id`. Optional:
  // an asset created before the Media ID existed carries none until the
  // backfill runs.
  mediaId: z
    .string()
    .optional()
    .describe(
      'Short, human-quotable permanent identifier of the asset: a ' +
        'four-character workspace code (Crockford base32, no I/L/O/U) plus a ' +
        'per-workspace running number, zero-padded to six digits and widening ' +
        'past 999999 — do not assume a fixed total length. Minted server-side ' +
        'on create and never reissued. Read-only.'
    ),
  status: z.string(),
  parentId: z.string().optional(),
  objectKey: z.string().optional(),
  statusHistory: z.array(transitionSchema),
  technicalMetadata: technicalMetadataSchema.nullish(),
  technicalMetadataError: z.string().optional(),
  manifestUrls: manifestUrlsSchema.optional(),
  packagingError: z.string().optional(),
  renditions: z.array(renditionSchema).optional(),
  metadata: z.record(z.unknown()).optional(),
  // Per-asset retention window (issue #1034). Derived, read-only, and present
  // ONLY while `status === 'archived'` — the same optional member, from the same
  // shared schema, that `assetSchema` in src/routes/assets.ts publishes, so a
  // caller reading an archived asset gets the identical shape from the asset
  // read, the asset list, the deprecated `/assets/search` alias and this
  // canonical search endpoint.
  retention: AssetRetentionWindowSchema.optional(),
  createdAt: z.string(),
  // Who created the asset (issue #1369) — the same immutable creator the
  // single-asset read and the asset list publish, projected here so a search hit
  // carries WHO alongside the `createdAt` WHEN it already carries, instead of
  // forcing a per-hit follow-up GET.
  //
  // CONTRACT: `Asset.createdBy` / `CreatedBy` (src/data/asset-repo.ts),
  // persisted at `administrative.createdBy` (`CreatedBySchema`,
  // src/data/asset-document.ts) and published by `createdBySchema` in
  // src/routes/assets.ts. Declared locally for the same reason every other
  // member of this schema is (this router owns its own projection), with the
  // identical `{ id, name? } | null` shape and the same `.default(null)` so a
  // hit on a pre-#1369 asset serializes as `null` and never fails the search.
  createdBy: z
    .object({
      id: z.string(),
      name: z.string().optional()
    })
    .nullable()
    .default(null)
    .describe(
      'Who created the asset, captured once at creation time. `null` means no ' +
        'creator was recorded, and on its own does NOT mean the asset was ' +
        'created anonymously: an asset created before this field existed reads ' +
        '`null`, so does an asset created on a path with no resolvable ' +
        'principal, and so does an asset created through a path that does not ' +
        'record a creator yet (today every asset-creating path except `POST ' +
        '/api/v1/assets` — ingest by URL, watch-folder ingest, the clip and ' +
        'export paths that create child assets, and the compatibility encode ' +
        'route). Immutable and read-only; it cannot be set through any search ' +
        'or update parameter.'
    ),
  updatedAt: z.string()
});

// A collection projected into the search surface (issue #561). Carries a
// `type: 'collection'` discriminator so a client can tell collection hits apart
// from asset hits (asset hits carry `type: 'asset'`), plus the descriptive
// projection from issue #559 (description/tags/custom). Collections have no
// technical or TAMS metadata, so only descriptive fields are surfaced.
const collectionHitSchema = z.object({
  type: z.literal('collection'),
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  tags: z.array(z.string()).optional(),
  custom: z.record(z.unknown()).optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});

const searchResultSchema = z.object({
  // Asset hits, each stamped with `type: 'asset'` so the discriminator is
  // symmetric with collection hits (issue #561). The rest of the asset shape is
  // unchanged, so existing clients that ignore `type` keep working.
  assets: z.array(assetSchema.extend({ type: z.literal('asset') })),
  // Collection hits, surfaced distinctly from asset hits (issue #561).
  collections: z.array(collectionHitSchema),
  // Count of matching ASSETS (unchanged pagination contract).
  total: z.number(),
  // Count of matching COLLECTIONS (issue #561), reported separately from `total`.
  collectionTotal: z.number(),
  page: z.number()
});

// `tags` accepts repeated query params (?tags=a&tags=b) or a comma-separated
// list (?tags=a,b). Normalised to a trimmed, non-empty string array.
const tagsSchema = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform((v) => {
    if (v === undefined) return undefined;
    const raw = Array.isArray(v) ? v : [v];
    const flattened = raw
      .flatMap((s) => s.split(','))
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return flattened.length > 0 ? flattened : undefined;
  });

// Maximum number of creator ids one request may ask for (issue #1371). A
// generous bound for "the handful of people whose work I am looking at", and low
// enough that a single request cannot push an unbounded `$in` list into the
// database selector. Over the bound is a 400 from the schema, not a truncated
// filter: silently dropping ids would answer with a narrower set than asked for.
const MAX_CREATED_BY_FILTERS = 50;

// `createdBy` accepts the parameter REPEATED (?createdBy=u-1&createdBy=u-2) and
// combines the values as OR (issue #1371).
//
// Deliberately NOT comma-separated, unlike `tags` above: a tag is a controlled
// editorial token, whereas these values are opaque principal identifiers whose
// grammar this API does not own (`CreatedBy.id` is whatever the trusted fronting
// layer forwarded as `X-User-Id`, src/auth/principal.ts). Splitting on `,` would
// silently mangle any id containing one into two ids that match nothing, so a
// comma is kept verbatim as part of the value.
//
// Values are trimmed (a padded query value is a caller formatting artefact, not
// part of the identity) and de-duplicated preserving first-seen order; a value
// that is empty after trimming is dropped, and an all-blank parameter normalises
// to `undefined` — i.e. no filter at all, which is what `?createdBy=` means,
// rather than a filter that matches nothing.
const createdBySchema = z
  .union([
    z.string().max(USER_ID_MAX_LENGTH),
    z.array(z.string().max(USER_ID_MAX_LENGTH)).max(MAX_CREATED_BY_FILTERS)
  ])
  .optional()
  .transform((v) => {
    if (v === undefined) return undefined;
    const raw = Array.isArray(v) ? v : [v];
    const out: string[] = [];
    for (const value of raw) {
      const id = value.trim();
      if (id.length > 0 && !out.includes(id)) {
        out.push(id);
      }
    }
    return out.length > 0 ? out : undefined;
  });

const searchQuerySchema = z
  .object({
    q: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe(
        'Case- and accent-insensitive free-text query matched against the ' +
          'asset title (the canonical `name` field, persisted at ' +
          '`descriptive.title`) and description. Matches title whether the ' +
          'client set it through the ingest `title` field or the legacy ' +
          '`name` alias (issue #347). Accents are ignored on both sides of the ' +
          'comparison, so `cafe` finds `Café`, `muller` finds `Müller` and ' +
          '`ole` finds `Olé` (and the reverse: an accented query finds the ' +
          'unaccented title). EXCEPTION: `å`, `ä` and `ö` are letters of their ' +
          'own, not accented `a`/`o` — `a` never matches `å`/`ä` and `o` never ' +
          'matches `ö`, in either direction. Composition does not matter: a ' +
          'query and a title that differ only in Unicode normal form (NFC vs ' +
          'NFD) match (issue #1406). An all-ASCII query over ASCII content ' +
          'answers exactly the set it did before. This applies to the ' +
          'canonical endpoint only; the deprecated ' +
          '`GET /api/v1/assets/search` alias is case-insensitive but NOT ' +
          'accent-insensitive. A ' +
          'term that is a COMPLETE Media ID (`A7KD-000001`, in any case, hyphen ' +
          'optional) additionally matches the asset carrying it by exact ' +
          'equality, so pasting a quoted Media ID here finds that asset ' +
          '(ADR-028). A partial Media ID matches nothing: an identifier lookup ' +
          'is exact, never a prefix or substring match.'
      ),
    // Media ID exact-equality filter (ADR-028 D9, issue #1368). A plain
    // non-empty string on the wire, not a `.regex()`: the accepted grammar is
    // deliberately wider than the canonical stored form (case-insensitive,
    // hyphen optional — ADR-028 §3.4), so it is validated AFTER normalisation
    // in the handler, which answers 400 `invalid_media_id` for a value that is
    // not a Media ID at all. Same bound and same reasoning as the resolver
    // route's param (src/routes/assets.ts mediaIdParamsSchema).
    mediaId: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe(
        "Exact-match Media ID filter (`<CODE>-<NUMBER>`, e.g. `A7KD-000001`). " +
          'Case-insensitive and the hyphen may be omitted; the code half folds ' +
          'the Crockford homoglyphs `I`/`L` to `1` and `O` to `0`. Exact ' +
          'equality only — never a partial or prefix match — and applied ' +
          'independently of `q`. Asset-only: supplying it excludes all ' +
          'collection hits, since a collection is never minted a Media ID. A ' +
          'value that is not a Media ID is rejected with 400 ' +
          '`invalid_media_id`. For a single-asset lookup prefer ' +
          '`GET /api/v1/assets/by-media-id/{mediaId}`, which answers 404 when ' +
          'nothing carries it.'
      ),
    tags: tagsSchema,
    mimeType: z
      .string()
      // Trim BEFORE the length check so a whitespace-only value is a 400 rather
      // than a filter the matcher has to interpret (it would otherwise pass
      // `.min(1)` and the repo would have to decide what a blank filter means).
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe(
        'Container-format filter, matched against the probe-extracted ' +
          '`technicalMetadata.containerFormat`. Accepts either a bare container ' +
          'token (`mp4`, `mov`, `webm`, `matroska`) or a common media MIME type ' +
          '(`video/mp4`), which is resolved onto the ffprobe container family it ' +
          'names — so `video/mp4` matches an asset stored as `mov,mp4,m4a` ' +
          '(issue #822). Matching is case-insensitive and per family token. A ' +
          'MIME-shaped value that neither maps to a container family nor names a ' +
          'content type this API accepts on upload can never match any asset, ' +
          'and is rejected with 400 `unsupported_mime_type` rather than silently ' +
          'returning an empty result set.'
      ),
    // Lifecycle status (issue #833). Reuses the SAME enum the assets endpoint
    // accepts — `ASSET_STATUSES` from data/asset-repo.ts, which is what
    // `openapi.json` -> `paths./api/v1/assets/.get.parameters[name=status]`
    // renders as `enum: [uploading, processing, ready, failed, archived]` —
    // rather than re-declaring the list, so the two surfaces cannot drift. The
    // match is exact and is applied independently of `q`.
    status: z
      .enum(ASSET_STATUSES)
      .optional()
      .describe(
        'Exact-match lifecycle status filter, identical in accepted values and ' +
          'match semantics to `GET /api/v1/assets/?status=`. Applied ' +
          'independently of `q`, so the same status answers the same asset set ' +
          'with or without a free-text term. Asset-only: supplying it excludes ' +
          'all collection hits, since a collection has no lifecycle status.'
      ),
    // Creator filter (issue #1371). Exact-equality on the asset's recorded
    // creator id, repeatable with OR between the values — see createdBySchema
    // above for why it is not comma-separated.
    createdBy: createdBySchema.describe(
      'Filter the asset hits by WHO created them: exact, case-sensitive ' +
        'equality against `createdBy.id` on the hit (the immutable creator ' +
        'recorded at creation time). REPEATABLE, and repeated values combine as ' +
        'OR: `?createdBy=u-1` returns only that principal\'s assets, ' +
        '`?createdBy=u-1&createdBy=u-2` returns the assets of either. The ' +
        'parameter is ANDed with every other filter, so combining it with `q`, ' +
        '`status` or a date range narrows within one creator. Values are NOT ' +
        'comma-separated — a principal id is an opaque string this API does not ' +
        'own, so a comma is part of the value; repeat the parameter instead. An ' +
        'asset whose `createdBy` is `null` NEVER matches: no creator was ' +
        'recorded for it, which is not an answer to "created by this ' +
        'principal" (that covers assets created before the field existed, ' +
        'assets created with no resolvable principal, and the creation paths ' +
        'that do not record a creator yet). There is no filter for "no ' +
        'recorded creator". Asset-only: supplying it excludes all collection ' +
        'hits, since a collection has no creator. Applied to the whole matched ' +
        'set before pagination, so it narrows `total` and every page. At most ' +
        `${MAX_CREATED_BY_FILTERS} values per request.`
    ),
    // Inclusive created-at range (issue #833). Shared grammar/semantics with
    // `GET /api/v1/assets/` (data/created-range.ts).
    from: CreatedFromSchema.optional(),
    to: CreatedToSchema.optional(),
    // TAMS address lookup (issue #168, epic #116). Reuse the field validation
    // from the asset model (asset-document.ts) rather than re-declaring it:
    // `tamsFlowId` is a single flow UUID and `tamsTimerange` the ADR-008 TAI
    // grammar. A malformed value fails here at the boundary (400) before any
    // repo call, matching the ADR-010 query contract.
    tamsFlowId: TamsFlowIdSchema.optional(),
    tamsTimerange: TamsTimerangeSchema.optional(),
    // Server-side sort (issue #1356). Both enums are the SHARED definitions from
    // data/search-repo.ts (SEARCH_SORT_FIELDS / SEARCH_SORT_ORDERS) — the same
    // values the repository's comparator switches on — rather than a second list
    // declared here, so the wire contract and the matcher cannot drift (the same
    // choice `status` makes with ASSET_STATUSES). An unrecognised value fails
    // schema validation at the boundary (400) before any repo call.
    sort: z
      .enum(SEARCH_SORT_FIELDS)
      .optional()
      .describe(
        'Sort the asset hits server-side, across the whole matched set rather ' +
          'than within the page in hand, so a page continues where the previous ' +
          'one ended. `title` sorts on the canonical editorial title (the `name` ' +
          'field) case-insensitively; `createdAt`/`updatedAt` on the ISO ' +
          'timestamps; `duration` on the probe-extracted ' +
          '`technicalMetadata.durationSeconds`. An asset with no extracted ' +
          'duration sorts LAST in both directions — it is unknown, not zero. ' +
          'Ties break on the asset id, so paging is stable and no asset can ' +
          'appear on two pages. Omit the parameter to get the existing default ' +
          'order, which is unchanged. Collection hits are unaffected and keep ' +
          'their own ordering.'
      ),
    order: z
      .enum(SEARCH_SORT_ORDERS)
      .optional()
      .describe(
        'Direction of `sort`. Defaults per field: `desc` for `createdAt`, ' +
          '`updatedAt` and `duration` (newest and longest first), `asc` for ' +
          '`title` (A-Z). Ignored when `sort` is omitted.'
      ),
    page: z.coerce.number().int().min(1).optional(),
    pageSize: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).optional()
  })
  // Allow `metadata.<key>=<value>` filter params through (issue #12); extracted
  // from the raw query below since their key names are dynamic.
  .passthrough();

// Pull `metadata.<key>=<value>` pairs out of the raw query object into a flat
// metadata filter. Only the first value is used when a key is repeated.
function extractMetadataFilter(
  query: Record<string, unknown>
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(query)) {
    if (!key.startsWith('metadata.')) {
      continue;
    }
    const field = key.slice('metadata.'.length);
    if (field.length === 0) {
      continue;
    }
    out[field] = Array.isArray(value) ? value[0] : value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

type SearchRouterOptions = {
  repository: SearchRepository;
  // The EFFECTIVE instance-global archived-asset retention window, in ms, read
  // as a GETTER so every request sees the live value PATCH
  // /api/v1/retention/config hot-swaps (issue #1034). main.ts binds it to the
  // same `archiveRetentionMs` instance global the purge loop ticks on and the
  // assets router reads, so the window this endpoint reports, the window
  // /api/v1/assets reports, and the window the sweep enforces are ONE value.
  // Optional: when omitted it falls back to `archiveRetentionMsFromEnv()`,
  // evaluated per call — the SAME env var main.ts boots from. Used only to
  // derive the read-only `retention` member of an archived asset hit.
  retentionMs?: () => number;
};

export const searchRouter: FastifyPluginAsync<SearchRouterOptions> = async (fastify, opts) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const repo = opts.repository;

  // Live read of the effective archived-asset retention window (issue #1034),
  // mirroring src/routes/assets.ts: called per request so the derived
  // `retention` member reflects a hot-swapped PATCH /api/v1/retention/config.
  const retentionMsNow = opts.retentionMs ?? archiveRetentionMsFromEnv;

  // Attach the derived, read-only retention window to an asset hit. A no-op for
  // any asset that is not `archived`: assetRetentionWindow returns undefined and
  // the hit simply carries no `retention` member (the field is optional).
  function withRetentionWindow(asset: Asset): Asset & { retention?: AssetRetentionWindow } {
    const retention = assetRetentionWindow(asset, retentionMsNow());
    return retention ? { ...asset, retention } : asset;
  }

  // 401 presence gate (issue #711): reject anonymous requests to this
  // workspace-scoped router. Plugin-scoped so it does not affect public routers.
  // See src/routes/assets.ts for the full rationale.
  app.addHook('preHandler', authGate(app));

  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof WorkspaceAccessError) {
      return reply.code(err.statusCode).send({ error: 'forbidden', message: err.message });
    }
    throw err;
  });

  app.get(
    '/',
    {
      schema: {
        tags: ['search'],
        summary: 'Search assets and collections',
        description:
          'The single canonical search endpoint. Combines an exact-filter tier ' +
          '(`tags`, `mimeType`, `metadata.<key>`, `tamsFlowId`, `tamsTimerange`) with a ' +
          'free-text tier (`q`, matched case-insensitively over name and description). ' +
          'All filters are ANDed; omit them all to list every asset and collection in ' +
          'the workspace. Both assets AND collections are searched (issue #561): a ' +
          "collection matches on its `name`/`description`/`tags` and its open `custom` " +
          'bag (via `metadata.<key>`). Asset-only filters (`mimeType`, `tamsFlowId`, ' +
          '`tamsTimerange`) never match a collection. Asset hits and collection hits ' +
          'are returned in separate arrays and each carries a `type` discriminator ' +
          "(`'asset'` | `'collection'`) so they are unambiguously distinguishable. " +
          '`mimeType` filters on the extracted container format and accepts either ' +
          'a container token (`mp4`) or a common media MIME type (`video/mp4`), ' +
          'which is resolved onto the container family it names (issue #822). ' +
          'Results are paginated via `page`/`pageSize` and returned as ' +
          '`{ assets, collections, total, collectionTotal, page }`. The ' +
          'exact-filter tier also carries `status` (exact lifecycle match, ' +
          'asset-only) and an inclusive created-at range `from`/`to` (issue ' +
          '#833); both are applied to the whole matched set before pagination, ' +
          'so they narrow `total` and every page rather than the page in hand. ' +
          'Results are ALWAYS CURRENT and there is no reindex step (issue #929): ' +
          'this endpoint reads the stored assets and collections per request ' +
          'rather than consulting a separately maintained index, so an edit made ' +
          'through `PATCH /api/v1/assets/{id}` or `PATCH /api/v1/collections/{id}` ' +
          '— a rename included — is reflected by the next search with nothing ' +
          'called in between. An asset hit that is `archived` additionally ' +
          'carries the derived read-only `retention` window (issue #1034) — ' +
          '`archivedAt`/`purgeAfter`/`retentionMs`, identical in shape and ' +
          'meaning to the member on `GET /api/v1/assets/{id}` — so ' +
          '`?status=archived` answers "when may this be purged?" without a ' +
          'second call. The member is absent on every non-archived hit. ' +
          'MEDIA ID (ADR-028, issue #1368): an asset is findable by its ' +
          'human-quotable Media ID two ways — `?mediaId=` (an exact-equality ' +
          'filter in the exact-filter tier, asset-only) and `?q=` when the ' +
          'free-text term IS a complete Media ID, which matches that asset by ' +
          'exact equality in addition to the usual name/description substring ' +
          'match. Both accept the identifier in ANY case and with the hyphen ' +
          'omitted, and both are exact: a partial Media ID matches nothing, ' +
          'because an identifier lookup must not answer with a near-miss ' +
          "asset. Matching is scoped to the caller's workspace, so a Media ID " +
          'minted in another workspace never appears in these results. An ' +
          'asset created before Media IDs existed carries none until the ' +
          'backfill runs and cannot be found this way. ' +
          'CREATOR (issue #1371): `createdBy` filters the asset hits by the ' +
          'immutable creator recorded on each asset. It is REPEATABLE and ' +
          'repeated values combine as OR — `?createdBy=u-1` returns only that ' +
          "principal's assets, `?createdBy=u-1&createdBy=u-2` the assets of " +
          'either — while still being ANDed with every other filter. Matching ' +
          'is exact and case-sensitive on `createdBy.id`; an asset whose ' +
          '`createdBy` is `null` never matches, and there is no filter for "no ' +
          'recorded creator". Asset-only, like `status`: a collection has no ' +
          'creator, so supplying it excludes all collection hits. ' +
          'SORTING (issue #1356): `sort` (`title` | `createdAt` | `updatedAt` | ' +
          '`duration`) with `order` (`asc` | `desc`) orders the ASSET hits ' +
          'server-side over the whole matched set before pagination, so ' +
          '`?sort=title&order=asc&page=2` returns exactly the titles that follow ' +
          'page 1 and no asset appears on two pages (ties break on the asset ' +
          'id). `title` compares case-insensitively; an asset with no extracted ' +
          'duration sorts last in both directions. Omitting `sort` leaves the ' +
          'existing order untouched, and collection hits keep their own ' +
          'placement either way.',
        querystring: searchQuerySchema,
        response: { 200: searchResultSchema, 400: errorSchema }
      }
    },
    async (request, reply) => {
      const {
        q,
        tags,
        mimeType,
        mediaId,
        status,
        createdBy,
        from,
        to,
        tamsFlowId,
        tamsTimerange,
        sort,
        order,
        page,
        pageSize
      } = request.query;
      // Normalise the Media ID filter at the boundary (ADR-028 §3.4, issue
      // #1368) so the repository compares canonical forms and the CouchDB
      // backend can push an exact (case-SENSITIVE) `$eq` down. A value that is
      // not a Media ID is a caller mistake, not an empty result set, so it is
      // named here rather than silently answering zero hits — the same choice
      // the `mimeType` gate below makes and the same `invalid_media_id` code
      // `GET /api/v1/assets/by-media-id/{mediaId}` returns.
      let mediaIdFilter: string | undefined;
      if (mediaId !== undefined) {
        mediaIdFilter = normaliseMediaId(mediaId);
        if (!mediaIdFilter) {
          return reply.code(400).send({
            error: 'invalid_media_id',
            message:
              `"${mediaId}" is not a Media ID. The format is <CODE>-<NUMBER>: ` +
              'four Crockford base32 characters (0-9, A-Z excluding I, L, O, U) ' +
              'then at least six digits, e.g. A7KD-000001. Case does not matter ' +
              'and the hyphen may be omitted.'
          });
        }
      }
      // Reject a `mimeType` that can never match any asset here (issue #822):
      // MIME-shaped, no container family resolves it, AND it is not a content
      // type this API accepts on upload. The filter compares against ffprobe's
      // format_name, which never contains `/`, so such a value would return an
      // empty page indistinguishable from "no assets match"; failing at the
      // boundary names the problem instead. A type the API DOES ingest is
      // excluded from this gate — a real asset can carry it, so it gets an
      // ordinary result rather than being called unsupported.
      if (mimeType !== undefined && isUnmatchableMimeTypeFilter(mimeType)) {
        return reply.code(400).send({
          error: 'unsupported_mime_type',
          message:
            `Unsupported mimeType filter "${mimeType}". This filter matches the ` +
            'container format extracted from the media, so it accepts a container ' +
            'token (e.g. "mp4", "mov", "webm", "matroska") or one of these MIME ' +
            `types: ${supportedMimeTypeFilters().join(', ')}.`
        });
      }
      const metadata = extractMetadataFilter(request.query as Record<string, unknown>);
      // An inverted range is a caller mistake, not an empty result (issue #833).
      const created = resolveCreatedRange({ from, to });
      if (!created.ok) {
        return reply.code(400).send({ error: 'invalid_created_range', message: created.message });
      }
      const result = await repo.search({
        q,
        tags,
        mimeType,
        // Canonical form only (issue #1368); undefined when the caller sent none.
        mediaId: mediaIdFilter,
        metadata,
        status,
        // Normalised creator ids, or undefined when the caller asked for none
        // (issue #1371). The repository ORs them and excludes null-creator
        // assets (matchesCreatedBy, data/search-repo.ts).
        createdBy,
        ...created.range,
        tamsFlowId,
        tamsTimerange,
        // Sort passed through as given (issue #1356); the repository resolves the
        // per-field default direction (defaultSortOrder, data/search-repo.ts) so
        // a direct repository caller gets the same defaults as an HTTP caller.
        sort,
        order,
        page,
        pageSize
      });
      // Stamp the `type: 'asset'` discriminator on each asset hit so the shape is
      // symmetric with collection hits (issue #561). Collection hits already
      // carry `type: 'collection'` from the projection (toCollectionHit).
      // Each hit also carries the derived `retention` window while it is
      // archived (issue #1034) — same helper, same shape as the assets router,
      // so `?status=archived` here answers with the same retention detail the
      // deprecated `GET /api/v1/assets/search` alias returns.
      return {
        ...result,
        assets: result.assets.map((a) => ({ ...withRetentionWindow(a), type: 'asset' as const }))
      };
    }
  );
};
