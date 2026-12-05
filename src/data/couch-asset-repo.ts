// CouchDB-backed asset repository (issue #3).
//
// Implements AssetRepository on top of WorkspaceCouch, which enforces the
// workspace partition and ownership re-check. This class adds the asset
// lifecycle state machine, the append-only statusHistory audit trail, and the
// parent/child rules on top of that storage layer.
//
// DELETE STRATEGY — SOFT DELETE (default):
//   DELETE /api/v1/assets/:id transitions the asset to `status = archived`
//   rather than destroying the CouchDB document or removing the MinIO payload.
//   Rationale:
//     - Renditions (children) may still reference a source asset; hard-deleting
//       the document would orphan them and lose the audit trail.
//     - MinIO payloads can be large and may be referenced by packaged outputs;
//       reclaiming storage is a separate lifecycle concern (retention policy /
//       garbage collection), not an interactive API call.
//     - Soft delete keeps the statusHistory intact for compliance/audit.
//   A future hard-delete (purge document + remove MinIO objects via
//   WorkspaceStorage.removeObject) is intentionally NOT wired here; see the
//   open questions in the issue report and the OSC friction log.

import { ulid } from 'ulid';
import {
  type Asset,
  type AssetReadState,
  type AssetRepository,
  type AssetReviewState,
  type AssetStatus,
  type AttachExternalIdInput,
  type CreateAssetInput,
  type ExternalIdentifier,
  type ListOptions,
  type ListResult,
  type MediaIdAssignment,
  type RehydratePhase,
  type SetDeleteLockInput,
  type StorageByteClass,
  type StorageTier,
  type UpdateAssetInput,
  applyDeleteLock,
  applyMetadata,
  applyRestore,
  applyReviewState,
  applyStatus,
  applyStorageTier,
  beginRehydrate,
  completeRehydrate,
  clampLimit,
  generateUniqueSlug,
  initialHistory,
  initialProvenance,
  applyTagProvenance,
  normalizeCreatedBy,
  normalizeTags,
  provenanceForPatch,
  MAX_LIMIT,
  ExternalIdConflictError,
  ParentNotFoundError
} from './asset-repo.js';
import {
  AssetDocumentSchema,
  fromAssetDocument,
  toAssetDocument,
  type AssetDocument
} from './asset-document.js';
import {
  ASSET_TOMBSTONE_TYPE,
  AssetTombstoneSchema,
  isTombstoneDoc,
  toTombstoneDocument
} from './asset-tombstone.js';
import {
  isUpdateConflict,
  updateWithRetry,
  type MangoIndexDef,
  type StoredDoc,
  type StackCouch
} from './couchdb.js';
import { mintMediaId, normaliseMediaId } from './media-id.js';
import { currentDocumentStackName } from '../services/request-stack-context.js';

const RESOURCE_TYPE = 'asset';

// Covering json index for the Media ID equality lookup (ADR-028 §6.5, issue
// #1368). Fields in index order: the `resourceType` discriminator every asset
// selector pins (couch-asset-repo.ts RESOURCE_TYPE) then the top-level `mediaId`
// mirror toDoc() writes. Declared through StackCouch.ensureIndex
// (CONTRACT: src/data/couchdb.ts:31 — `MangoIndexDef`; :164 — `ensureIndex`),
// exported so the search backend declares the SAME index rather than a second
// one over the same fields.
export const MEDIA_ID_LOOKUP_INDEX: MangoIndexDef = {
  ddoc: 'assets-by-media-id',
  name: 'assets-by-media-id',
  fields: ['resourceType', 'mediaId']
};

// Write attempts for the Media ID backfill's conditional put (issue #1367).
// Only an `isUpdateConflict` 409 is retried, and each retry RE-READS and may
// abandon the write (see assignMediaIdIfMissing), so the budget only has to
// cover a handful of writers racing one asset document — unlike the number
// allocator's 128 (MEDIA_NUMBER_MAX_ATTEMPTS), which races every concurrent
// create in the workspace on ONE counter document.
export const MEDIA_ID_BACKFILL_WRITE_ATTEMPTS = 8;

// Base backoff before a retried conditional put, grown linearly per attempt —
// the same shape updateWithRetry applies (couchdb.ts DEFAULT_BACKOFF_MS = 25).
export const MEDIA_ID_BACKFILL_BACKOFF_MS = 25;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A factory returning the stack's StackCouch, reusing one shared CouchDB
// connection (nano ServerScope).
export type CouchFactory = () => StackCouch;

export class CouchAssetRepository implements AssetRepository {
  constructor(private readonly couchFor: CouchFactory) {}

  async create(input: CreateAssetInput): Promise<Asset> {
    const couch = this.couchFor();
    if (input.parentId) {
      const parent = await couch.get(input.parentId);
      if (!parent || parent.resourceType !== RESOURCE_TYPE) {
        throw new ParentNotFoundError(input.parentId);
      }
    }
    const now = new Date().toISOString();
    // ULID local id (ADR-005 / issue #53): time-sortable + URL-safe.
    const localId = ulid();
    const method = input.sourceMethod ?? 'upload';
    // Human-readable slug (issue #131), unique within this stack's database.
    // OSC provisions one CouchDB instance per tenant (ADR-003), so a slug
    // existence check against this database is inherently workspace-scoped.
    const slug = await generateUniqueSlug(
      (s) => this.slugTaken(couch, s),
      input.slug
    );
    // Media ID (ADR-028 §6.4, issue #1366): resolve the workspace code (one
    // memoised `get` in steady state) and allocate the running number BEFORE the
    // asset `put`, so a failed write wastes a number rather than producing an
    // asset with no Media ID. Gaps are in-contract; reuse is not. Never taken
    // from `input` — CreateAssetInput has no `mediaId` field.
    const mediaId = await mintMediaId(couch);
    const asset: Asset = {
      id: localId,
      name: input.name,
      slug,
      mediaId,
      description: input.description,
      status: 'uploading',
      parentId: input.parentId,
      versionOfAssetId: input.versionOfAssetId,
      versionGroupId: input.versionGroupId,
      objectKey: input.objectKey,
      statusHistory: initialHistory(now),
      metadata: input.metadata,
      tags: input.tags ? normalizeTags(input.tags) : undefined,
      // Per-tag provenance for creation-time tags (issue #1360), identical to
      // the in-memory tier (src/data/asset-repo.ts): every tag on a fresh asset
      // is new, so each is stamped with the supplied actor (or null) at `now`.
      tagProvenance: input.tags
        ? applyTagProvenance([], undefined, normalizeTags(input.tags), input.tagsAddedBy ?? null, now)
        : undefined,
      sourceMethod: method,
      originUri: input.originUri,
      provenance: initialProvenance(now, method),
      // Durable stack identity (issue #1097): the stack this asset is being
      // created against, so post-upload work (metadata extraction, thumbnails)
      // can re-enter it even with no ambient context. Undefined outside a
      // request, which preserves the previous default-stack behaviour.
      stackName: input.stackName ?? currentDocumentStackName(),
      // Immutable creator (issue #1369), identical to the in-memory tier
      // (src/data/asset-repo.ts): recorded verbatim as supplied, or `null` when
      // the caller had no resolvable principal — which the document mapper
      // stores as ABSENCE, so a create with no creator writes pre-#1369 bytes.
      createdBy: normalizeCreatedBy(input.createdBy),
      createdAt: now,
      updatedAt: now
    };
    await couch.put(localId, toDoc(asset));
    return asset;
  }

  async get(id: string): Promise<Asset | undefined> {
    const couch = this.couchFor();
    const doc = await couch.get(id);
    if (!doc || doc.resourceType !== RESOURCE_TYPE) {
      // A tombstone (resourceType === ASSET_TOMBSTONE_TYPE) is NOT an asset, so
      // it reads as `undefined` here — every non-410 caller (delivery, files,
      // pipeline) sees a purged asset as not-found, which is the safe default.
      // The 410-aware read path uses getState() below instead.
      return undefined;
    }
    return fromDoc(doc);
  }

  async getState(id: string): Promise<AssetReadState> {
    const couch = this.couchFor();
    const doc = await couch.get(id);
    if (!doc) {
      return { kind: 'not-found' };
    }
    if (isTombstoneDoc(doc)) {
      return { kind: 'tombstone' };
    }
    if (doc.resourceType !== RESOURCE_TYPE) {
      // Some other resource sharing the id space (should not happen for asset
      // ids) — treat as not-found rather than leaking a foreign document.
      return { kind: 'not-found' };
    }
    return { kind: 'asset', asset: fromDoc(doc) };
  }

  // Resolve by slug (issue #132). Queries the top-level `slug` mirror emitted by
  // toDoc() with the same Mango selector style as slugTaken(). OSC provisions one
  // CouchDB instance per tenant (ADR-003), so the lookup is inherently
  // workspace-scoped. Slugs are unique within the database (generateUniqueSlug),
  // so at most one document matches.
  async getBySlug(slug: string): Promise<Asset | undefined> {
    const couch = this.couchFor();
    const matches = await couch.find({ resourceType: RESOURCE_TYPE, slug }, { limit: 1 });
    const doc = matches.find((d) => d.resourceType === RESOURCE_TYPE);
    if (!doc) {
      return undefined;
    }
    return fromDoc(doc);
  }

  // Resolve by Media ID (ADR-028 §6.6, issue #1368). Queries the top-level
  // `mediaId` mirror emitted by toDoc() below with the same selector style as
  // getBySlug(). OSC provisions one CouchDB instance per tenant (ADR-003), so
  // the lookup is inherently workspace-scoped: a Media ID minted in another
  // workspace lives in another database and cannot be reached from here, which
  // is what makes the route's 404 leak-free rather than conditional.
  //
  // The value is normalised to the canonical upper-case form first
  // (normaliseMediaId, data/media-id.ts): the mirror is always canonical and a
  // Mango `$eq` on a string is exact and case-sensitive, so a lower- or
  // mixed-case input would otherwise miss. An input that is not a Media ID at
  // all never reaches the database.
  //
  // Media IDs are unique within the database by construction (ADR-028 §5/§6), so
  // at most one document matches and `limit: 1` costs nothing.
  async getByMediaId(mediaId: string): Promise<Asset | undefined> {
    const canonical = normaliseMediaId(mediaId);
    if (!canonical) {
      return undefined;
    }
    const couch = this.couchFor();
    // Covering index for the equality lookup (ADR-028 §6.5). Best effort and
    // never fatal: an equality `_find` works without it, and a database whose
    // runtime credential cannot write design documents must still serve the
    // read — the same contract couch-pipeline-repo.ts:289 declares its index
    // under. `StackCouch.ensureIndex` memoises success AND failure per process
    // (couchdb.ts:164), so this costs at most one `POST _index` per cooldown.
    try {
      await couch.ensureIndex(MEDIA_ID_LOOKUP_INDEX);
    } catch {
      // Swallowed on purpose: the equality query below needs no index.
    }
    const matches = await couch.find(
      { resourceType: RESOURCE_TYPE, mediaId: { $eq: canonical } },
      { limit: 1 }
    );
    const doc = matches.find((d) => d.resourceType === RESOURCE_TYPE);
    if (!doc) {
      return undefined;
    }
    return fromDoc(doc);
  }

  // Backfill one asset's Media ID (ADR-028, issue #1367).
  //
  // Reuses the live minting path verbatim — `mintMediaId(couch)`
  // (data/media-id.ts), the same write-once per-workspace code claim and the
  // same monotonic number counter `create()` above allocates from — so there is
  // exactly ONE mechanism and a backfilled identifier cannot collide with a
  // minted one. One CouchDB database is one workspace here (ADR-028 §2), so the
  // code and counter this resolves are this workspace's.
  //
  // ORDER OF OPERATIONS, and why it is not `updateWithRetry`:
  //   1. Read the document. Absent or not an asset (e.g. a purged tombstone,
  //      which carries ASSET_TOMBSTONE_TYPE) -> `not-found`, no mint.
  //   2. Already carries `administrative.mediaId` -> `already-set`, returning
  //      BEFORE `mintMediaId`, so no number is allocated and the counter does
  //      not move. This is the branch a re-run takes for every asset, and it is
  //      what makes a second run cost nothing but reads.
  //   3. Mint ONCE, then write under the `_rev` read in the same attempt.
  //
  // `updateWithRetry` (couchdb.ts) cannot express step 3's guard: its `patchFn`
  // must return a body to put, so it has no way to ABANDON the write after
  // re-reading. This loop needs exactly that — on a conflict it re-reads and, if
  // a concurrent writer (a live create, or another backfill worker) has since
  // assigned a Media ID, it keeps THAT value and writes nothing. Hence the
  // explicit loop, which otherwise follows updateWithRetry's shape: carry the
  // just-read `_rev`, retry only `isUpdateConflict`, bounded attempts, growing
  // backoff. The already-minted number is reused across attempts rather than
  // re-minted, so a conflict costs no numbers.
  //
  // A number minted and then abandoned leaves a GAP in the sequence. ADR-028
  // §6.4 puts gaps in contract and reuse out of it, so losing the race is a
  // skipped number, never a duplicate identifier.
  async assignMediaIdIfMissing(id: string): Promise<MediaIdAssignment> {
    const couch = this.couchFor();
    const preflight = await couch.get(id);
    if (!preflight || preflight.resourceType !== RESOURCE_TYPE) {
      return { outcome: 'not-found' };
    }
    const existing = fromDoc(preflight).mediaId;
    if (existing) {
      return { outcome: 'already-set', mediaId: existing };
    }

    const mediaId = await mintMediaId(couch);

    let current: StoredDoc | undefined = preflight;
    for (let attempt = 1; attempt <= MEDIA_ID_BACKFILL_WRITE_ATTEMPTS; attempt += 1) {
      if (!current || current.resourceType !== RESOURCE_TYPE) {
        // The document vanished (or was replaced by a tombstone) between the
        // preflight read and this attempt. Not a conflict to retry.
        return { outcome: 'not-found' };
      }
      const asset = fromDoc(current);
      if (asset.mediaId) {
        // Lost the race. Never overwrite, never reissue: the winner's value
        // stands and the number minted above is left as a gap.
        return { outcome: 'already-set', mediaId: asset.mediaId };
      }
      try {
        await couch.put(id, { ...toDoc({ ...asset, mediaId }), _rev: current._rev });
        return { outcome: 'assigned', mediaId };
      } catch (err) {
        if (!isUpdateConflict(err) || attempt === MEDIA_ID_BACKFILL_WRITE_ATTEMPTS) {
          throw err;
        }
        await sleepMs(MEDIA_ID_BACKFILL_BACKOFF_MS * attempt);
        current = await couch.get(id);
      }
    }
    // Unreachable: the loop above either returns or throws on the last attempt.
    return { outcome: 'not-found' };
  }

  // Resolve by external identifier (issue #576, ADR-019). The persisted document
  // carries the correlation set under the four-namespace `administrative`
  // namespace as `administrative.externalIdentifiers[]`, each entry a
  // `{ namespace, id }` object (asset-document.ts: toAssetDocument attaches the
  // block only when present). We push the pair down as a dotted Mango `$elemMatch`
  // selector so CouchDB filters WITHIN the tenant database — this is the same
  // index-backed array-push-down the TAMS flow lookup uses
  // (couch-search-repo.ts: `structural.tams.flowIds` -> `$elemMatch`), NOT a
  // client-side page walk. `(namespace, id)` uniqueness is out of scope here
  // (#577), so at most one match is expected; we take the first document.
  async getByExternalId(namespace: string, id: string): Promise<Asset | undefined> {
    const couch = this.couchFor();
    const matches = await couch.find(
      {
        resourceType: RESOURCE_TYPE,
        'administrative.externalIdentifiers': { $elemMatch: { namespace, id } }
      },
      { limit: 1 }
    );
    const doc = matches.find((d) => d.resourceType === RESOURCE_TYPE);
    if (!doc) {
      return undefined;
    }
    return fromDoc(doc);
  }

  // Attach or change an external identifier (issue #577, ADR-019). DEDICATED
  // system write path for `administrative.externalIdentifiers`, distinct from
  // update() (which never touches external ids) — mirroring the setDeleteLock /
  // setStorageTier seams. The read-modify-write is routed through updateWithRetry
  // (src/data/couchdb.ts) for the same concurrent-write safety as the other
  // dedicated write paths (issues #278/#279/#281): the patch is pure and re-runs
  // safely per attempt.
  //
  // PER-NAMESPACE UNIQUENESS: the conflict is detected against the CANONICAL
  // CouchDB store via getByExternalId — the Mango `$elemMatch` push-down over
  // `administrative.externalIdentifiers` — NOT the disposable PostgreSQL search
  // projection (ADR-005: CouchDB is canonical; the PG projection may lag the
  // `_changes` feed and must never be the uniqueness authority). The check is
  // re-run INSIDE the retry closure so a racing attach of the same pair on a
  // different asset is caught on the refetched attempt rather than slipping
  // through a stale pre-loop read. In advisory mode (enforceUniqueness falsy) the
  // check is skipped entirely and a duplicate is allowed, preserving pre-#577
  // behaviour. Attach is idempotent: a pair the asset already carries is a no-op.
  async attachExternalId(
    id: string,
    input: AttachExternalIdInput
  ): Promise<Asset | undefined> {
    const couch = this.couchFor();
    const preflight = await couch.get(id);
    if (!preflight || preflight.resourceType !== RESOURCE_TYPE) {
      return undefined;
    }
    let updated: Asset | undefined;
    // The patchFn is async and read-only (no write side-effects) so it is safe
    // for updateWithRetry to re-run per attempt — the canonical-store conflict
    // check (getByExternalId) and the idempotency check are both re-evaluated on
    // each retry against the freshly refetched document.
    const written = await updateWithRetry(couch, id, async (current) => {
      const existing = fromDoc(current);
      // Idempotent no-op: the asset already carries this exact pair.
      const already = existing.externalIdentifiers?.some(
        (e) => e.namespace === input.namespace && e.id === input.id
      );
      if (already) {
        updated = existing;
        return toDoc(existing);
      }
      // Canonical-store uniqueness gate (only when enforced). A pair resolving to
      // a DIFFERENT asset is a conflict; a resolve to THIS asset is the
      // idempotent no-op handled above. Reads the canonical CouchDB store via
      // getByExternalId, never the PG projection (ADR-005). Throwing aborts the
      // write and propagates as 409 `external_id_conflict`.
      if (input.enforceUniqueness) {
        const owner = await this.getByExternalId(input.namespace, input.id);
        if (owner && owner.id !== id) {
          throw new ExternalIdConflictError(input.namespace, input.id, owner.id);
        }
      }
      const now = new Date().toISOString();
      const next: Asset = {
        ...existing,
        externalIdentifiers: [
          ...(existing.externalIdentifiers ?? []),
          { namespace: input.namespace, id: input.id }
        ],
        updatedAt: now
      };
      updated = next;
      return toDoc(next);
    });
    return written ? updated : undefined;
  }

  // Detach an external identifier (issue #867, ADR-019). The inverse of
  // attachExternalId above and the same kind of DEDICATED system write path for
  // `administrative.externalIdentifiers` — update() never touches the set. The
  // read-modify-write is routed through updateWithRetry (src/data/couchdb.ts) for
  // the same concurrent-write safety as every other dedicated write seam
  // (issues #278/#279/#281); the patch is pure and re-runs safely per attempt.
  //
  // IDEMPOTENT: the removal is a filter over the persisted array, so detaching a
  // pair the asset does not carry writes the document back unchanged and still
  // reports success. No uniqueness gate is involved (that is #577's concern on
  // the attach side only) — ALL entries equal to `ref` are removed, so a
  // duplicate accumulated in advisory mode is cleared too. Returns undefined
  // only when the id is unknown.
  async detachExternalId(id: string, ref: ExternalIdentifier): Promise<Asset | undefined> {
    const couch = this.couchFor();
    const preflight = await couch.get(id);
    if (!preflight || preflight.resourceType !== RESOURCE_TYPE) {
      return undefined;
    }
    let updated: Asset | undefined;
    const written = await updateWithRetry(couch, id, (current) => {
      const existing = fromDoc(current);
      const before = existing.externalIdentifiers ?? [];
      const remaining = before.filter((e) => !(e.namespace === ref.namespace && e.id === ref.id));
      // Idempotent no-op: nothing matched, so the document is written back as-is
      // (no `updatedAt` bump) and the route still reports success.
      if (remaining.length === before.length) {
        updated = existing;
        return toDoc(existing);
      }
      const next: Asset = {
        ...existing,
        // An empty set is persisted as an ABSENT `administrative.externalIdentifiers`
        // block, matching #575's round-trip model (asset-document.ts:504-506 only
        // attaches the block when non-empty, and fromDoc maps absent/empty back to
        // undefined at asset-document.ts:712-715).
        externalIdentifiers: remaining.length > 0 ? remaining : undefined,
        updatedAt: new Date().toISOString()
      };
      updated = next;
      return toDoc(next);
    });
    return written ? updated : undefined;
  }

  async list(opts: ListOptions = {}): Promise<ListResult> {
    const couch = this.couchFor();
    const limit = clampLimit(opts.limit);
    const offset = Math.max(0, opts.offset ?? 0);
    const selector = buildSelector(opts);
    const [docs, total] = await Promise.all([
      couch.find(selector, { limit, skip: offset }),
      couch.count(selector)
    ]);
    const items = docs
      .filter((d) => d.resourceType === RESOURCE_TYPE)
      .map(fromDoc)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return { items, limit, offset, total };
  }

  async search(query: string): Promise<Asset[]> {
    // Substring match over name/description via Mango regex. Full-text search
    // proper is delegated to the PostgreSQL index in a later issue; this keeps
    // parity with the in-memory repo for now.
    const couch = this.couchFor();
    const docs = await couch.find({ resourceType: RESOURCE_TYPE }, { limit: MAX_LIMIT });
    const q = query.toLowerCase();
    return docs
      .map(fromDoc)
      .filter(
        (a) =>
          a.name.toLowerCase().includes(q) ||
          (a.description?.toLowerCase().includes(q) ?? false)
      );
  }

  async update(
    id: string,
    patch: UpdateAssetInput
  ): Promise<Asset | undefined> {
    const couch = this.couchFor();
    // Not-found / wrong-resource-type guard, preserved exactly (returns
    // undefined). Done before the retry loop so a genuinely absent (or
    // non-asset) document never enters the read-modify-write path.
    const preflight = await couch.get(id);
    if (!preflight || preflight.resourceType !== RESOURCE_TYPE) {
      return undefined;
    }
    // Concurrent-write safety (issues #278/#279/#281): route the read-modify-write
    // through the shared conflict-retry wrapper (updateWithRetry, src/data/couchdb.ts).
    // A `Document update conflict.` (HTTP 409) from a concurrent writer racing on
    // the same _rev — e.g. a thumbnail write landing between this method's read
    // and put, or the re-drive path of issue #281 racing an in-flight
    // extraction — is refetched and re-applied rather than surfacing as a
    // terminal failure. Patch application is extracted into `applyPatch` (issue
    // #278), which is pure (no writes) so it is safe to re-run per attempt,
    // exactly as updateWithRetry requires.
    let updated: Asset | undefined;
    const written = await updateWithRetry(couch, id, (current) => {
      const next = this.applyPatch(fromDoc(current), patch);
      // Capture the in-memory result to return; updateWithRetry carries _rev and
      // performs the put (put() forces the partition).
      updated = next;
      return toDoc(next);
    });
    // updateWithRetry returns undefined only when the document vanished between
    // the preflight read and the loop (a concurrent delete); patchFn never ran,
    // so `updated` is still undefined too. Preserve the not-found contract.
    return written ? updated : undefined;
  }

  // Pure patch application (issue #278/#281): given the current asset and a
  // patch, compute the next asset. NO writes and NO side effects, so it is safe
  // to run more than once inside updateWithRetry's retry loop.
  private applyPatch(existing: Asset, patch: UpdateAssetInput): Asset {
    const now = new Date().toISOString();
    const next: Asset = { ...existing, updatedAt: now };
    // Immutable creator (issue #1369) — the same repository-enforced re-assert
    // the in-memory tier does (src/data/asset-repo.ts `update`): the value comes
    // from the freshly re-read document on every retry attempt, so a conflict
    // retry cannot resurrect or drop it either.
    next.createdBy = existing.createdBy;
    if (patch.name !== undefined) next.name = patch.name;
    if (patch.description !== undefined) next.description = patch.description;
    if (patch.objectKey !== undefined) next.objectKey = patch.objectKey;
    // Recorded ingest size (issue #1059) — same invariant as the in-memory repo
    // (data/asset-repo.ts): the size describes the key, so a key change with no
    // new size clears it.
    if (patch.sourceSizeBytes !== undefined) {
      // Non-positive == "nothing recorded" (same sentinel as the in-memory repo
      // and as a stored `0` read back by fromAssetDocument), so a finalize that
      // could not learn the length clears a stale one.
      next.sourceSizeBytes = patch.sourceSizeBytes > 0 ? patch.sourceSizeBytes : undefined;
    } else if (patch.objectKey !== undefined && patch.objectKey !== existing.objectKey) {
      next.sourceSizeBytes = undefined;
    }
    if (patch.technicalMetadata !== undefined) {
      next.technicalMetadata = patch.technicalMetadata;
      if (patch.technicalMetadata !== null) {
        next.technicalMetadataError = undefined;
      }
    }
    if (patch.technicalMetadataError !== undefined) {
      next.technicalMetadataError = patch.technicalMetadataError;
    }
    if (patch.manifestUrls !== undefined) {
      next.manifestUrls = patch.manifestUrls;
      next.packagingError = undefined;
      // ...and the packaged-output-stale marker (issue #1290) — same invariant
      // as the in-memory repo (data/asset-repo.ts): a manifests repoint resolves
      // the recorded disagreement with `renditions`, whoever writes it.
      next.packagedOutputStale = undefined;
    }
    if (patch.packagingError !== undefined) {
      next.packagingError = patch.packagingError;
    }
    if (patch.packagedOutput !== undefined) {
      next.packagedOutput = patch.packagedOutput;
    }
    // Packaged-output staleness (issue #1290). `true` marks, `false` clears —
    // stored as absence, same sentinel handling as the in-memory repo.
    if (patch.packagedOutputStale !== undefined) {
      next.packagedOutputStale = patch.packagedOutputStale ? true : undefined;
    }
    if (patch.renditions !== undefined) {
      next.renditions = patch.renditions;
    }
    if (patch.thumbnails !== undefined) {
      next.thumbnails = patch.thumbnails;
    }
    // Multi-size variants (issue #1303). Empty list -> absence, so the document
    // of an asset that never ran multi-size is byte-identical to one whose
    // scaled jobs all failed. Mirrors InMemoryAssetRepository.update.
    if (patch.thumbnailSizes !== undefined) {
      next.thumbnailSizes = patch.thumbnailSizes.length > 0 ? patch.thumbnailSizes : undefined;
    }
    if (patch.metadata !== undefined) {
      next.metadata = applyMetadata(existing.metadata, patch.metadata, patch.replaceMetadata ?? false);
    }
    if (patch.tags !== undefined) {
      next.tags = normalizeTags(patch.tags);
      // Per-tag provenance (issue #1360). `applyTagProvenance` is pure, so it is
      // safe to re-run on every updateWithRetry attempt: each attempt recomputes
      // from the freshly refetched document's tags + provenance.
      next.tagProvenance = applyTagProvenance(
        existing.tags ?? [],
        existing.tagProvenance,
        next.tags,
        patch.tagsAddedBy ?? null,
        now
      );
    }
    if (patch.audioTracks !== undefined) {
      next.audioTracks = patch.audioTracks;
    }
    if (patch.subtitleTracks !== undefined) {
      next.subtitleTracks = patch.subtitleTracks;
    }
    if (patch.subtitlesError !== undefined) {
      // `null` clears the error (successful attach); a string records a failure.
      next.subtitlesError = patch.subtitlesError ?? undefined;
    }
    if (patch.sceneMetadata !== undefined) {
      next.sceneMetadata = patch.sceneMetadata;
      // A successful detection clears any stale error.
      if (patch.sceneMetadata !== null) {
        next.sceneDetectionError = undefined;
      }
    }
    if (patch.sceneDetectionError !== undefined) {
      next.sceneDetectionError = patch.sceneDetectionError;
    }
    // DRM protection state (issue #1264). Replaced wholesale, same as the
    // in-memory repo (data/asset-repo.ts); `toDoc` is what gates it on
    // `DRM_ENABLED` and maps it to `structural.drm` (data/asset-document.ts).
    if (patch.drm !== undefined) {
      next.drm = patch.drm;
    }
    if (patch.versionGroupId !== undefined) {
      next.versionGroupId = patch.versionGroupId;
    }
    if (patch.status !== undefined) {
      // `patch.statusReason` (issue #1085) annotates the appended history entry
      // so a background settle says WHY — see UpdateAssetInput.statusReason,
      // src/data/asset-repo.ts.
      const applied = applyStatus(
        existing.status,
        patch.status,
        existing.statusHistory,
        now,
        patch.statusReason
      );
      next.status = applied.status;
      next.statusHistory = applied.statusHistory;
    }
    // Append provenance for whichever namespaces this patch touched (issue #53).
    const entries = provenanceForPatch(patch, now);
    if (entries.length > 0) {
      next.provenance = [...(existing.provenance ?? []), ...entries];
    }
    return next;
  }

  async transitionReviewState(
    id: string,
    to: AssetReviewState
  ): Promise<Asset | undefined> {
    const couch = this.couchFor();
    const doc = await couch.get(id);
    if (!doc || doc.resourceType !== RESOURCE_TYPE) {
      return undefined;
    }
    const existing = fromDoc(doc);
    const applied = applyReviewState(existing.reviewState, to);
    const now = new Date().toISOString();
    const next: Asset = { ...existing, reviewState: applied.reviewState, updatedAt: now };
    // Carry _rev so CouchDB accepts the update; put() forces the partition.
    await couch.put(id, { ...toDoc(next), _rev: doc._rev });
    return next;
  }

  // Dedicated delete-lock write path (ADR-020 decision 3, issue #568). Distinct
  // from update() (the editorial path, which never touches the lock), so the
  // system-owned `administrative.deleteLock` flag can only be set/cleared here.
  // Routed through updateWithRetry for the same conflict-retry safety as the
  // other read-modify-write paths (issues #278/#279/#281); applyDeleteLock is
  // pure so it re-runs safely per attempt. Appends a `lock`/`unlock` provenance
  // entry (ADR-005 append-only). Returns undefined when the id is unknown.
  async setDeleteLock(id: string, input: SetDeleteLockInput): Promise<Asset | undefined> {
    const couch = this.couchFor();
    const preflight = await couch.get(id);
    if (!preflight || preflight.resourceType !== RESOURCE_TYPE) {
      return undefined;
    }
    let updated: Asset | undefined;
    const written = await updateWithRetry(couch, id, (current) => {
      const existing = fromDoc(current);
      const now = new Date().toISOString();
      const applied = applyDeleteLock(existing, input, now);
      const next: Asset = {
        ...existing,
        deleteLock: applied.deleteLock,
        provenance: applied.provenance,
        updatedAt: now
      };
      updated = next;
      return toDoc(next);
    });
    return written ? updated : undefined;
  }

  // Dedicated storage-tier write path (ADR-019 D1/D3, issue #557). Distinct from
  // update() (the editorial/pipeline path) so a byte-location flip never rides on
  // an editorial write and — critically — never touches lifecycle
  // `status`/`statusHistory` (the ADR-019 D6 tier/status firewall: a cold-tiered
  // asset keeps a non-`archived` status and stays structurally invisible to the
  // retention purge). Routed through updateWithRetry for the same conflict-retry
  // safety as the other read-modify-write paths; applyStorageTier is pure so it
  // re-runs safely per attempt. Only `storageTiering`/`updatedAt` change; the
  // metadata document is otherwise untouched and searchable. Returns undefined
  // when the id is unknown.
  async setStorageTier(
    id: string,
    overrides: Partial<Record<StorageByteClass, StorageTier>>
  ): Promise<Asset | undefined> {
    const couch = this.couchFor();
    const preflight = await couch.get(id);
    if (!preflight || preflight.resourceType !== RESOURCE_TYPE) {
      return undefined;
    }
    let updated: Asset | undefined;
    const written = await updateWithRetry(couch, id, (current) => {
      const existing = fromDoc(current);
      const now = new Date().toISOString();
      const next: Asset = {
        ...existing,
        storageTiering: applyStorageTier(existing.storageTiering, overrides),
        updatedAt: now
      };
      updated = next;
      return toDoc(next);
    });
    return written ? updated : undefined;
  }

  // Dedicated rehydrate-state write path (ADR-019 D4, issue #558). Routed through
  // updateWithRetry like setStorageTier so the read-modify-write is conflict-safe;
  // beginRehydrate/completeRehydrate are pure and re-run safely per attempt. Only
  // `storageTiering`/`updatedAt` change; lifecycle `status`/`statusHistory` are
  // NEVER touched (the ADR-019 D6 tier/status firewall). Returns undefined when
  // the id is unknown.
  async setRehydrateState(
    id: string,
    byteClass: StorageByteClass,
    phase: RehydratePhase
  ): Promise<Asset | undefined> {
    const couch = this.couchFor();
    const preflight = await couch.get(id);
    if (!preflight || preflight.resourceType !== RESOURCE_TYPE) {
      return undefined;
    }
    let updated: Asset | undefined;
    const written = await updateWithRetry(couch, id, (current) => {
      const existing = fromDoc(current);
      const now = new Date().toISOString();
      const tiering =
        phase === 'begin'
          ? beginRehydrate(existing.storageTiering, byteClass, now)
          : completeRehydrate(existing.storageTiering, byteClass);
      const next: Asset = { ...existing, storageTiering: tiering, updatedAt: now };
      updated = next;
      return toDoc(next);
    });
    return written ? updated : undefined;
  }

  // Upload-liveness heartbeat (issue #731, unblocks #726). Refreshes ONLY the
  // `updatedAt` clock on a still-`uploading` asset so a slow-but-progressing
  // upload is distinguishable from an abandoned one. Distinct from update() (no
  // editorial provenance) and — like the tier seams — NEVER touches lifecycle
  // `status`/`statusHistory`. A non-`uploading` asset is a NO-OP: the preflight
  // status guard short-circuits before any write, so a settled record's clock is
  // never resurrected. Routed through updateWithRetry for the same conflict-retry
  // safety as the other read-modify-write paths; the patchFn re-checks status
  // under the loop so a concurrent settle that lands between preflight and write
  // is honoured (the doc is written back unchanged). Returns undefined when the
  // id is unknown.
  async touchUploadProgress(id: string): Promise<Asset | undefined> {
    const couch = this.couchFor();
    const preflight = await couch.get(id);
    if (!preflight || preflight.resourceType !== RESOURCE_TYPE) {
      return undefined;
    }
    // Cheap guard on the preflight read: skip the write entirely for the common
    // non-uploading case so a heartbeat against a settled asset costs no put.
    if (fromDoc(preflight).status !== 'uploading') {
      return fromDoc(preflight);
    }
    let updated: Asset | undefined;
    const written = await updateWithRetry(couch, id, (current) => {
      const existing = fromDoc(current);
      // Re-check under the retry loop: a concurrent transition may have settled
      // the asset since preflight. If so, keep its clock as-is (no resurrection)
      // and write the doc back unchanged; otherwise bump `updatedAt`.
      const next: Asset =
        existing.status === 'uploading'
          ? { ...existing, updatedAt: new Date().toISOString() }
          : existing;
      updated = next;
      return toDoc(next);
    });
    return written ? updated : undefined;
  }

  // Workspace-scoped slug existence check (issue #131). Queries the top-level
  // `slug` mirror emitted by toDoc() so the lookup is a simple Mango selector.
  private async slugTaken(couch: StackCouch, slug: string): Promise<boolean> {
    const matches = await couch.find({ resourceType: RESOURCE_TYPE, slug }, { limit: 1 });
    return matches.length > 0;
  }

  async countChildren(id: string): Promise<number> {
    const couch = this.couchFor();
    // Archived children no longer block deletion — they are already soft-deleted.
    return couch.count({ resourceType: RESOURCE_TYPE, derivedFrom: id, state: { $ne: 'archived' } });
  }

  async listVersions(id: string): Promise<Asset[] | undefined> {
    const couch = this.couchFor();
    const doc = await couch.get(id);
    if (!doc || doc.resourceType !== RESOURCE_TYPE) {
      return undefined;
    }
    const asset = fromDoc(doc);
    // No lineage yet: the asset is its own (single-member) chain.
    if (!asset.versionGroupId) {
      return [asset];
    }
    const docs = await couch.find(
      { resourceType: RESOURCE_TYPE, versionGroupId: asset.versionGroupId },
      { limit: MAX_LIMIT }
    );
    return docs
      .filter((d) => d.resourceType === RESOURCE_TYPE)
      .map(fromDoc)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  async remove(id: string): Promise<Asset | undefined> {
    // Soft delete (see file header): archive rather than destroy.
    return this.update(id, { status: 'archived' });
  }

  // Undo an archive within the retention window (issue #328, part of #323).
  // Sibling to remove(): moves an already-`archived` asset back to a live status
  // (`ready` when the pre-archive status was `ready`, otherwise `failed`) and
  // appends an audited `archived -> <target>` statusHistory entry. Deliberately
  // BYPASSES the state machine — the ordinary PATCH path cannot leave `archived`
  // (ALLOWED_TRANSITIONS.archived stays `[]`) so this is the one sanctioned exit,
  // consistent with ADR-005 (append the audit entry, never rewrite history).
  //
  // Routed through updateWithRetry for the same conflict-retry safety the rest of
  // the read-modify-write paths use (issues #278/#279/#281): the patchFn is pure
  // and re-runnable per attempt. A tombstone (purged) doc carries a non-asset
  // resourceType and so fails the preflight guard, reading as undefined here — the
  // route maps that to 410 via getState(). Returns undefined when the id is
  // unknown, purged, or not currently `archived` (nothing to restore).
  async restore(id: string): Promise<Asset | undefined> {
    const couch = this.couchFor();
    const preflight = await couch.get(id);
    if (!preflight || preflight.resourceType !== RESOURCE_TYPE) {
      return undefined;
    }
    if (fromDoc(preflight).status !== 'archived') {
      return undefined;
    }
    let restored: Asset | undefined;
    const written = await updateWithRetry(couch, id, (current) => {
      const existing = fromDoc(current);
      // Guard again inside the retry: a concurrent writer could have moved the
      // asset out of `archived` between the preflight read and this attempt.
      if (existing.status !== 'archived') {
        restored = undefined;
        return toDoc(existing);
      }
      const now = new Date().toISOString();
      const applied = applyRestore(existing.statusHistory, now);
      const next: Asset = {
        ...existing,
        status: applied.status,
        statusHistory: applied.statusHistory,
        updatedAt: now,
        provenance: [
          ...(existing.provenance ?? []),
          { at: now, by: 'user', op: 'restore', detail: applied.status }
        ]
      };
      restored = next;
      return toDoc(next);
    });
    return written ? restored : undefined;
  }

  // Purge an archived asset by REPLACING its document in place with a tombstone
  // (issue #326, doc-replace per ADR-005). Exposed so the retention sweep slice
  // (#327) constructs and writes the tombstone through this one path rather than
  // re-deriving the shape; this slice does not call it on any request route. The
  // asset's `_rev` is carried so CouchDB accepts the replacement and the
  // `_changes` feed emits the tombstone body, which drops the asset from the PG
  // search projection. Returns the tombstone's id, or undefined when the id is
  // absent or not a live asset (already purged / never existed).
  async purgeToTombstone(
    id: string,
    opts: { purgedAt?: string } = {}
  ): Promise<string | undefined> {
    const couch = this.couchFor();
    const doc = await couch.get(id);
    if (!doc || doc.resourceType !== RESOURCE_TYPE) {
      return undefined;
    }
    const asset = fromDoc(doc);
    const tombstone = toTombstoneDocument(asset, { purgedAt: opts.purgedAt });
    // Validate the replacement body, then strip the id/rev envelope fields the
    // storage layer owns and carry the live `_rev` so the write is an in-place
    // replacement (not a branch/conflict).
    const validated = AssetTombstoneSchema.parse(tombstone);
    const { _id: _ignoredId, _rev: _ignoredRev, ...body } = validated;
    await couch.put(id, { ...body, resourceType: ASSET_TOMBSTONE_TYPE, _rev: doc._rev });
    return id;
  }
}

function buildSelector(opts: ListOptions): Record<string, unknown> {
  const selector: Record<string, unknown> = { resourceType: RESOURCE_TYPE };
  if (opts.status) {
    // Mirror of `state` for indexable Mango filtering (ADR-005).
    selector['state'] = opts.status as AssetStatus;
  }
  if (opts.parentId !== undefined) {
    // Mirror of structural.derivedFrom for indexable Mango filtering.
    selector['derivedFrom'] = opts.parentId;
  }
  if (opts.versionGroupId !== undefined) {
    // Mirror of structural.versionGroupId for indexable Mango filtering (#118).
    selector['versionGroupId'] = opts.versionGroupId;
  }
  // Created-at range (issue #833), pushed DOWN into Mango rather than applied to
  // the fetched page. `list()` paginates in the database (limit/skip) and counts
  // with the same selector, so filtering after the fetch would only ever narrow
  // the page in hand and leave `total` wrong — the range has to be part of the
  // selector for it to hold across every page.
  //
  // CONTRACT (verified, not assumed) — Apache CouchDB 3.5 documentation,
  // `ddocs/mango.rst`:
  //   - "Condition Operators" table: `$gte` = "The field is greater than or
  //     equal to the argument", `$lte` = "The field is less than or equal to
  //     the argument", both taking "Any JSON" as the argument, so a string
  //     bound is valid ("Strict type matching is used" — both sides are
  //     strings here).
  //   - `find/subfields`: dot notation addresses a nested field, which is how
  //     `structural.tams.*` is already pushed down in couch-search-repo.ts.
  //   - Note under "Condition Operators": the field "must exist in the document
  //     for the selector to match". `administrative.createdAt` is REQUIRED by
  //     AssetDocumentSchema (asset-document.ts), so it exists on every asset
  //     document and nothing is silently dropped.
  // The bound arrives normalised to the canonical `new Date().toISOString()`
  // shape (created-range.ts) — identical fixed-width form to the stored value —
  // so the comparison is between equally-shaped strings and orders
  // chronologically. There is deliberately no top-level `createdAt` mirror
  // added here: documents written before this change carry no such mirror, and
  // filtering on one would silently exclude every pre-existing asset.
  if (opts.createdFrom !== undefined || opts.createdTo !== undefined) {
    const range: Record<string, string> = {};
    if (opts.createdFrom !== undefined) {
      range['$gte'] = opts.createdFrom;
    }
    if (opts.createdTo !== undefined) {
      range['$lte'] = opts.createdTo;
    }
    selector['administrative.createdAt'] = range;
  }
  return selector;
}

// Map an Asset to the persisted four-namespace document body (ADR-005). The
// CouchDB-managed envelope fields (_id/_rev/workspaceId) are owned by
// WorkspaceCouch.put; here we emit the namespaced model plus a small set of
// top-level mirrors (`resourceType`, `state`, `derivedFrom`) so Mango selectors
// stay simple and indexable. Validated against AssetDocumentSchema before write.
function toDoc(asset: Asset): Record<string, unknown> {
  const document: AssetDocument = toAssetDocument(asset);
  const validated = AssetDocumentSchema.parse(document);
  const { _id: _ignoredId, _rev: _ignoredRev, ...body } = validated;
  return {
    ...body,
    resourceType: RESOURCE_TYPE,
    localId: asset.id,
    state: asset.status,
    derivedFrom: asset.parentId ?? null,
    // Top-level mirror of structural.versionGroupId (issue #118) so enumerating
    // a version lineage is a simple, indexable Mango selector. Omitted for
    // assets not in any version chain.
    ...(asset.versionGroupId ? { versionGroupId: asset.versionGroupId } : {}),
    // Top-level mirror of descriptive.slug (issue #131) so the workspace-scoped
    // uniqueness check is a simple, indexable Mango selector. Omitted for
    // legacy/slug-less assets.
    ...(asset.slug ? { slug: asset.slug } : {}),
    // Top-level mirror of administrative.mediaId (ADR-028 D7, issue #1366) so the
    // by-media-id lookup and the exact-match search filter are simple, indexable
    // Mango selectors. Conditional, so a document with no Media ID carries no key
    // (filtering on the mirror therefore cannot see un-backfilled assets).
    ...(asset.mediaId ? { mediaId: asset.mediaId } : {})
  };
}

// schemaVersion read rule (issue #166, TAMS bridge epic #116).
//
// The TAMS addressing fields (structural.tams.flowIds / .timerange, issue #165)
// are ADDITIVE within schemaVersion 1: they are `.optional()` on
// AssetDocumentSchema, so this is NOT a schemaVersion bump — ASSET_SCHEMA_VERSION
// stays 1 (asset-document.ts) and every pre-#165 document remains a valid v1
// document. There is no ADR-005 file in this clone's docs/architecture/ (only
// ADR-001/007/008); the in-code schemaVersion contract above is the source of
// truth, and it treats new optional fields as additive with a documented default
// of ABSENT (mapped to `undefined` by fromAssetDocument), never a back-filled
// write.
//
// READ RULE: schemaVersion is INJECTED, not read from the stored body. We parse
// with a forced `schemaVersion: 1`, so a legacy document that predates the
// explicit field (absent, or an older integer) still deserializes — the loader
// normalises it to the current v1 shape in memory. Because `get()` only reads
// (this function is pure and never calls couch.put), reading a legacy document
// does NOT mutate it, back-fill the TAMS fields, or churn its CouchDB `_rev`.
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

// `<workspaceId>:<localId>` -> `<localId>`.
function stripPartition(id: string): string {
  const idx = id.indexOf(':');
  return idx >= 0 ? id.slice(idx + 1) : id;
}
