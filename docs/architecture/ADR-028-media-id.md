# ADR-028: Media ID — globally unique customer code plus per-workspace running number

**Status:** PROPOSED 2026-12-02
**Date:** 2026-12-02
**Author agent:** claude-opus-5 (surface-backend-api)
**Issue:** #1365 (design gate; the Media ID implementation sub-issues are blocked by this ADR)

---

## Numbering note

`docs/architecture/` on this branch contains ADR files up to `ADR-027-scene-detection-on-ffmpeg-s3.md`
(two numbers — 018, 019, 020, 021 — are each used by two documents, which this ADR does not
change). No `ADR-028-*.md` exists, so **028 is the next free integer**.

---

## Summary of the decision

A **Media ID** is a short, human-quotable, permanent identifier for an asset, printable on a
purchase order and speakable over a phone line:

```
<CODE>-<NUMBER>        e.g.  A7KD-000001        A7KD-1000000
```

| # | Decision |
| --- | --- |
| **D1** | **Option (c)**, a narrowing of option (a): the customer code is minted at random and claimed by **creating a registry document whose `_id` is the code**, in the stack's existing CouchDB database — not a new database. A create that answers 409 means the code is taken, so a fresh code is drawn and retried. Uniqueness is enforced by the database, never by chance. |
| **D2** | A **workspace→code mapping document** is written once, never updated, never deleted. Codes are never deleted and never reused. |
| **D3** | Option (b) — a code derived from platform tenant identity — is **rejected**: no tenant identity exists in this process (C9), the one deployment-wide context constant is the literal `'default'`, a derived code could leak a customer's own name into every exported identifier, and a truncation collision forces the random-retry path back in anyway. |
| **D4** | The running number is allocated from a **per-workspace counter document** mutated through the repo's existing `_rev` conflict-retry primitive, with an **explicit `maxAttempts`** (the default of 5 is provably too small — §6.2). 100 concurrent creates yield 100 distinct consecutive numbers (§6.3). |
| **D5** | **No reuse after archive or purge.** The counter is monotonic, lives in its own document, and is read or written by nothing in the archive/purge paths. |
| **D6** | Format: code = **4 Crockford base32 characters** from the alphabet already pinned in this repo (`ULID_PATTERN`, C3); number = decimal, **zero-padded to 6 digits, widening past 999999** rather than wrapping or truncating. Canonical form is **upper case**; input is accepted case-insensitively with Crockford homoglyph folding. |
| **D7** | `mediaId` is persisted at `administrative.mediaId` (system-owned provenance) with a **top-level `mediaId` mirror** for Mango selectors, optional and additive — no `schemaVersion` bump. It is **read-only on the API**: minted by the repo, never accepted in a create or patch body. |
| **D8** | Lookup is a **dedicated `GET /api/v1/assets/by-media-id/{mediaId}`** route. `/:id` must **not** silently accept a Media ID (§6.6: a lower-cased Media ID is a structurally valid slug, so `/:id` would be ambiguous). |
| **D9** | Search gains an **exact-equality `mediaId` filter** pushed down as a Mango `$eq`, normalised before the selector is built. It is never folded into free-text `q`. |
| **D10** | **Backfill** in creation order (`administrative.createdAt`, ULID tie-break), idempotent by candidacy — only assets with no `mediaId` are touched. |
| **D11** | **Scope of the guarantee: one CouchDB database (one workspace / one deployed stack).** Cross-deployment uniqueness is NOT achievable from the verified contracts and requires a platform-level registry — filed as an OSC feature request plus `docs/osc-feedback/incoming-media-id-registry.md`. It does **not** block the implementation (§7). |

No new dependencies. Everything below is built from `StackCouch`, `updateWithRetry`, Zod and the
Node standard library already present.

---

## 1. Context

Asset identity today has three layers and none of them is quotable by a human:

1. `id` — a 26-character ULID, minted per asset (C1). Precise, unguessable, unreadable aloud.
2. `slug` — `adjective-noun-NNN`, generated with a bounded collision-retry loop (C4). Readable,
   but **mutable in practice** (a caller may supply one at create time), re-derived from the
   title, and unique only by a check-then-write race window.
3. `administrative.externalIdentifiers[]` — `{ namespace, id }` foreign keys to *upstream*
   systems (C5). These are identifiers *other* systems own; none of them is ours.

What is missing is an identifier that (a) a customer-facing human can read out, (b) is stable for
the life of the asset including after archive, (c) is never handed to a second asset, and (d)
carries a per-customer prefix so two organisations' identifiers do not look interchangeable when
they meet in a spreadsheet or an invoice.

This ADR fixes that contract. It writes **no code**: the sub-issues implement it.

---

## 2. Verified contracts

Every claim below was read in this worktree before it was written (CLAUDE.md rule 7). Line
numbers are as of this branch.

| ID | Fact | Source file : symbol |
| --- | --- | --- |
| **C1** | Asset local id is a ULID minted in the repo: `const localId = ulid()` inside the create path, then `await couch.put(localId, toDoc(asset))`. | `src/data/couch-asset-repo.ts:91,124` — `CouchAssetRepository.create` |
| **C2** | The persisted document is the four-namespace aggregate `{ _id, _rev?, type, schemaVersion, state, descriptive, technical, administrative, structural }`; `ASSET_SCHEMA_VERSION = 1`; new fields are added **optional** so pre-existing documents still parse with no version bump (stated for `reviewState`, `packagedOutput`, `externalIdentifiers`, `deleteLock`, `stackName`, `tams`, `storageTiering`). | `src/data/asset-document.ts:55` — `ASSET_SCHEMA_VERSION`; `:380-521` — `AssetDocumentSchema`; `:410-447` — `administrative` |
| **C3** | A ULID is 26 characters of Crockford base32 — digits plus upper-case A–Z excluding `I`, `L`, `O`, `U`: `const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/`, exposed as `isUlid`. The comment states the ULID and slug character sets "never overlap". | `src/data/asset-repo.ts:1153` — `ULID_PATTERN`; `:1155` — `isUlid` |
| **C4** | Slugs are lower-case `[a-z0-9]` runs joined by `-`, generated by `generateUniqueSlug(isTaken, base?)` with `SLUG_MAX_ATTEMPTS = 25` and a random base36 tail fallback; the uniqueness check is a check-then-write `find` (`slugTaken`), not a database constraint. A caller-supplied `slug` is normalised by `slugify` and used as the stem. | `src/data/asset-repo.ts:1630` — `SLUG_MAX_ATTEMPTS`; `:1640` — `slugify`; `:1669` — `generateUniqueSlug`; `src/data/couch-asset-repo.ts:649` — `slugTaken`; `:96-99` — create-time call |
| **C5** | External identifiers are a SET of `{ namespace, id }` under `administrative.externalIdentifiers`, resolved by `getByExternalId` with a dotted Mango `$elemMatch` push-down, and per-namespace uniqueness is an opt-in mode (`'advisory' \| 'enforced'`) raising `ExternalIdConflictError` with `statusCode = 409`. | `src/data/asset-document.ts:278` — `ExternalIdentifierSchema`; `src/data/asset-repo.ts:1182` — `AssetRepository.getByExternalId`; `:1092-1105` — `ExternalIdConflictError`; `src/data/external-id-uniqueness.ts:38` — `ExternalIdUniquenessMode`; `src/data/couch-asset-repo.ts:183-197` — `$elemMatch` selector |
| **C6** | `StackCouch.put(localId, body)` calls `db.insert` with `_id = localId`; it forwards `_rev` only when the caller puts one in `body`. So a put with **no `_rev` against an existing `_id` is a CouchDB document-update conflict** — exactly the 409 this design claims codes on. | `src/data/couchdb.ts:73` — `class StackCouch`; `:82-90` — `put` |
| **C7** | A CouchDB conflict is detected by `isUpdateConflict(err)`, keyed on `statusCode/status === 409`, `error === 'conflict'`, or `reason === 'Document update conflict.'` — documented as "a pure-write race, NOT a validation or transport failure, so it is safe to re-read and retry". | `src/data/couchdb.ts:231` — `isUpdateConflict` |
| **C8** | `updateWithRetry(couch, id, patchFn, opts)` is the read→apply→write loop: it re-reads the document each attempt, carries the just-read `_rev` into `put`, retries only on `isUpdateConflict`, sleeps `backoffMs * attempt`, and **returns `undefined` when the document does not exist**. Defaults: `DEFAULT_MAX_ATTEMPTS = 5`, `DEFAULT_BACKOFF_MS = 25`; both are overridable via `UpdateWithRetryOptions { maxAttempts?, backoffMs?, sleep? }`. `patchFn` "MUST be free of write side-effects, since it can run more than once". | `src/data/couchdb.ts:298` — `UpdateWithRetryOptions`; `:311-312` — `DEFAULT_MAX_ATTEMPTS`, `DEFAULT_BACKOFF_MS`; `:331-363` — `updateWithRetry` |
| **C9** | There is **no tenant identity in this process**. `DEPLOYMENT_CONTEXT` is the literal constant `'default'`, documented as "the single, deployment-wide resource context … it is NOT a tenant/workspace identifier derived from the request", and `requireAuth` is a bearer-token **presence** gate that inspects no identity and scopes nothing. | `src/auth/workspace.ts:46` — `DEPLOYMENT_CONTEXT`; `:52` — `requireAuth` |
| **C10** | A single-document MVCC counter is already the house pattern for an atomic running total: `quotaCounterId(context = DEPLOYMENT_CONTEXT)` → `storage-quota:<context>`; `CouchStorageQuotaStore.ensure()` creates the document and **swallows the racing-creator conflict** then re-reads; `mutate()` wraps every change in `updateWithRetry`, documented as "two concurrent reservations that race are serialized — the loser retries against the winner's new total". It is wired in `main.ts` against `new StackCouch(couchServer(COUCHDB_URL), COUCHDB_ASSETS_DB ?? 'assets')`. | `src/data/storage-quota.ts:69` — `quotaCounterId`; `:197` — `CouchStorageQuotaStore`; `:215-229` — `ensure`; `:231-258` — `mutate`; `src/main.ts:904-907` — wiring |
| **C11** | Non-asset documents coexist in the same database, discriminated by a top-level `resourceType` mirror: assets use `RESOURCE_TYPE = 'asset'`, the quota counter uses `resourceType: 'storage-quota'`, a purged asset uses `ASSET_TOMBSTONE_TYPE = 'asset-tombstone'`. Every asset Mango selector and every read guard filters on `resourceType === 'asset'`, so a new document type is invisible to existing queries. | `src/data/couch-asset-repo.ts:72` — `RESOURCE_TYPE`; `src/data/storage-quota.ts:220` — `resourceType: 'storage-quota'`; `src/data/asset-tombstone.ts:36` — `ASSET_TOMBSTONE_TYPE` |
| **C12** | `toDoc` emits the namespaced body plus **top-level mirrors** (`resourceType`, `localId`, `state`, `derivedFrom`, and conditionally `versionGroupId`, `slug`) "so Mango selectors stay simple and indexable". The `slug` mirror is explicitly the mechanism behind the uniqueness check and the slug lookup. The same file warns that a mirror is absent on documents written before it existed, so filtering on one "would silently exclude every pre-existing asset". | `src/data/couch-asset-repo.ts:822-841` — `toDoc`; `:158-171` — `getBySlug`; `:801-804` — the mirror caveat |
| **C13** | Archive is a **soft delete** (`remove(id)` → `update(id, { status: 'archived' })`). Purge **replaces the document in place** with a tombstone that keeps the same `_id` and retains only `slug`, `derivedFrom`, `versionGroupId`, `versionOfAssetId`, `sourceMethod`, `originUri`, `createdAt`, `archivedAt`, `purgedAt` and a truncated `statusHistory`. Neither path reads or writes any counter. | `src/data/couch-asset-repo.ts:681-684` — `remove`; `:744-776` — `purgeToTombstone`; `src/data/asset-tombstone.ts:49-80` — `AssetTombstoneSchema` |
| **C14** | `/:id` resolution is: ULID-shaped → `repo.get` (with the tombstone→410 distinction via `getState`), otherwise → `repo.getBySlug`. The comment justifies this by the disjoint character sets. Dedicated resolver routes are registered **before** the `/:id` param route so the static segment is not shadowed — the precedent for a new `by-…` route. | `src/routes/assets.ts:4999-5006` — `resolveAsset`; `:5008-5039` — `GET '/:id'`; `:4686` — `'/by-tams-address'`; `:4757` — `'/by-external-id/:namespace/:id'` |
| **C15** | `SearchQuery` already carries exact-match fields (`status`, `tamsTimerange`) alongside the case-insensitive free-text `q` "matched against name/description". `buildSelector` pushes them down as `selector['state'] = query.status` and `selector['structural.tams.timerange'] = { $eq: query.tamsTimerange }`. | `src/data/search-repo.ts:17-60` — `SearchQuery`; `:359` — `matchesQuery`; `src/data/couch-search-repo.ts:87-150` — `buildSelector`; `:114`, `:132` |
| **C16** | The published create contract is `POST /api/v1/assets/` with request body properties exactly `{ name, slug, description, parentId, objectKey, metadata, tags }`, `required: ["name"]`, **`additionalProperties: false`**. The asset response object's properties are `id, name, slug, description, status, reviewState, deleteLock, storageTiering, parentId, versionOfAssetId, versionGroupId, objectKey, sourceSizeBytes, statusHistory, technicalMetadata, technicalMetadataError, sceneMetadata, sceneDetectionError, manifestUrls, packagingError, packagedOutputStale, renditions, thumbnails, metadata, audioTracks, subtitleTracks, tags, retention, createdAt, updatedAt` — **there is no `mediaId` today**. `components.schemas` is empty: every schema is inline. | `openapi.json` → `paths./api/v1/assets/.post.requestBody.content.application-json.schema`; same path `.responses.201…schema.properties` |
| **C17** | Creation order is already expressed in this repo as `createdAt` then id: `.sort((a, b) => a.createdAt.localeCompare(b.createdAt) \|\| a.id.localeCompare(b.id))`. Pagination over a workspace is `list({ limit, offset })` capped by `MAX_LIMIT = 200`. | `src/data/couch-asset-repo.ts:324`, `:678`; `src/data/asset-repo.ts:1140` — `MAX_LIMIT`; `:1223` — `AssetRepository.list` |
| **C18** | The idempotent-backfill house pattern: a dependency-injected module whose candidacy rule is "only assets whose field is MISSING are candidates — an asset that already carries one is left untouched (this is what makes a re-run a no-op)", plus a thin CLI. | `src/data/objectkey-backfill.ts:1-55` (header + contract citations); `scripts/objectkey-backfill.ts`; `scripts/tams-backfill.ts` |
| **C19** | A Mango json index can be declared idempotently from a read path: `StackCouch.ensureIndex(def)` POSTs `_index` once per process, memoising success and (for a cooldown) failure. | `src/data/couchdb.ts:164` — `ensureIndex`; `:31` — `MangoIndexDef` |

Two further facts, verified and relevant to scope:

* Each stack resolves **its own** `StackCouch` lazily per call from the parameter store or the
  env override; there is no shared, cross-stack database handle anywhere in the process
  (`src/data/per-workspace-repos.ts:1-23` header; `src/services/workspace-stack.ts:174`,
  `:257-280`). The header states plainly: "OSC provides structural tenant isolation (ADR-003), so
  there is no workspace parameter to thread."
* Consequently, in this codebase **"workspace" is one CouchDB database**. That is the unit the
  slug uniqueness check already relies on (C4/C12) and the unit this ADR's guarantees attach to.

---

## 3. The identifier

### 3.1 Grammar

```
media-id   := code "-" number
code       := 4 × [0-9A-HJKMNP-TV-Z]        # Crockford base32, C3's alphabet
number     := [0-9]{6,}                     # zero-padded to 6, widening beyond
```

Canonical (stored, returned, logged) form is upper case with the single hyphen:
`A7KD-000001`. The regex is a new named constant beside the existing one, e.g.

```
MEDIA_ID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9]{6,}$/
```

and the code alphabet is **shared with** `ULID_PATTERN`'s character class (C3) rather than
re-invented, so the `I`/`L`/`O`/`U` exclusion that makes a ULID safe to read aloud holds for the
code too.

### 3.2 Why 4 characters is the right code length, and what it costs

`32^4 = 1 048 576` codes. Inside one database that number is not a uniqueness argument at all —
uniqueness there is enforced by the `_id` claim (§5), and the space only governs **how many
retries** a claim costs. One code per workspace means occupancy stays in the single digits for
any realistic installation; the retry loop effectively never fires.

Across deployments the space *is* the only bound, and it is a weak one: by the birthday bound,
~1 200 independently minted codes give a ≈50 % chance that some pair collides. That is the
honest reason D11 exists. Four characters is kept because the issue fixes the format and because
a human-quotable prefix is the entire point; the cross-deployment guarantee is solved by a
platform registry (§7), not by widening the code and breaking the format.

### 3.3 Number width

Stored as an integer in the counter document; rendered with
`String(n).padStart(6, '0')`. At `n = 1 000 000` the rendering is `1000000` — **7 characters, not
a wrap and not a truncation**. `MEDIA_ID_PATTERN` therefore allows `{6,}`, and nothing in the
contract may assume a fixed total length of 11. Comparisons are on the canonical string; any
ordering needs the integer, not the string (`'1000000' < '999999'` lexically), so sort code must
use the persisted number — a sub-issue test should pin this.

### 3.4 Case-insensitive input, upper-case output

Normalisation applied to every inbound Media ID (route param, search filter, backfill input),
in this order:

1. trim, strip internal whitespace;
2. upper-case;
3. Crockford homoglyph fold **on the code half only**: `I`→`1`, `L`→`1`, `O`→`0` (the
   substitutions Crockford's alphabet defines; `U` is excluded from the alphabet, so a `U` is a
   hard validation error, not a fold);
4. accept with or without the hyphen (`a7kd000001` → `A7KD-000001`) — the code is fixed-width,
   so the split is unambiguous;
5. validate against `MEDIA_ID_PATTERN`; reject with 400 otherwise.

The number half is never folded: digits are digits. Output is always canonical upper case —
there is exactly one representation on the wire, in the document, and in the mirror, which is
what makes the `$eq` selector in D9 correct.

---

## 4. Options weighed

### Option (a) — registry documents keyed by the code (the issue's proposal)

Claim a code by creating a document whose `_id` **is** the code; a 409 means taken, so draw
again. Verified viable: `StackCouch.put` with no `_rev` is a plain `db.insert` (C6) and CouchDB
answers an existing `_id` with the conflict `isUpdateConflict` already recognises (C7).
Uniqueness comes from the database.

The issue phrases this as "a registry database or document set". **A separate database is
rejected**: nothing in this codebase provisions a second database (the whole app runs against
`COUCHDB_ASSETS_DB ?? 'assets'`, C10), a second database would need new provisioning owned by
another surface, and it buys nothing — CouchDB `_id` uniqueness is per database either way, and
non-asset documents already coexist safely behind the `resourceType` discriminator (C11).

### Option (b) — code derived from platform tenant identity, with a collision check

**Rejected**, on four grounds, the first of which is decisive:

1. **The identity does not exist in this process.** The only deployment-wide context constant is
   `DEPLOYMENT_CONTEXT = 'default'`, explicitly documented as not a tenant identifier, and
   `requireAuth` deliberately inspects no identity (C9). Deriving from `X-Stack-Name` instead
   would make the code a function of a *mutable operator label* — rename the stack and the
   derivation changes, which is intolerable for an identifier that must never move.
2. **It leaks the customer's name.** A truncated hash is opaque, but any derivation anyone would
   actually ask for ("use their initials") puts organisation names into every exported
   identifier. CLAUDE.md rule 1 forbids commercial product names in this repo's artefacts; a
   derived code manufactures them at runtime.
3. **The collision check is the same registry anyway.** Truncating any derivation to 4 characters
   has the same birthday bound as randomness (§3.2), so a collision must still be resolved by
   "draw something else and claim it" — option (a)'s machinery, now with a second code path.
4. **No determinism benefit survives.** The mapping document (D2) already makes the code a
   one-time lookup; determinism would only matter if the code had to be recomputable without the
   database, which it never is.

### Option (c) — chosen: (a) narrowed, plus an explicit workspace→code mapping

Option (a) for the code, inside the existing database, with the mapping document promoted to a
first-class part of the contract rather than an aside, and with the number allocator specified
separately (§6). This is what the rest of this ADR specifies.

---

## 5. The registry (D1, D2)

Two document types, both carrying a `resourceType` mirror so every existing asset query ignores
them (C11), both in the stack's own database:

| Document | `_id` | `resourceType` | Body | Mutability |
| --- | --- | --- | --- | --- |
| Code claim | `media-code:<CODE>` | `media-code` | `{ code, workspaceKey, allocatedAt }` | **Write-once.** Never updated, never deleted. |
| Workspace mapping | `media-code-workspace:<workspaceKey>` | `media-code-workspace` | `{ workspaceKey, code, assignedAt }` | **Write-once.** Never updated, never deleted. |

`workspaceKey` is `DEPLOYMENT_CONTEXT` (C9), keyed exactly as `quotaCounterId(context)` keys the
quota counter (C10). Because a workspace *is* a database here, this is a singleton per database;
keeping the key in the id (rather than a bare `media-code-workspace` id) costs nothing and
survives a future where one database serves more than one workspace.

**Resolution algorithm** (`resolveWorkspaceCode()`), idempotent and safe to run concurrently:

1. `get('media-code-workspace:<ws>')`. If present → return its `code`. This is the steady-state
   path: one `get`, no writes, memoisable per process.
2. Otherwise, loop at most `MEDIA_CODE_MAX_ATTEMPTS` (proposed 25, matching `SLUG_MAX_ATTEMPTS`,
   C4):
   a. draw a code from a CSPRNG (`node:crypto` `randomInt`, no new dependency) over the 32-symbol
      alphabet;
   b. `put('media-code:<CODE>', { … })` **with no `_rev`**. On `isUpdateConflict` (C6/C7) the code
      is taken → next iteration. Any other error propagates;
   c. on success, `put('media-code-workspace:<ws>', { code, … })` with no `_rev`. On success →
      return the code. On `isUpdateConflict` another process mapped this workspace first → re-read
      the mapping and return **its** code.
3. Exhausting the loop throws. It is not silently papered over: with one code per workspace,
   exhaustion means the registry is near-full, which is an operator-visible condition
   (§8 "Risks").

Two properties fall out, both required by the issue:

* **Uniqueness is the database's, not chance's.** Step 2b cannot succeed twice for the same code.
  Two processes drawing the same code: one gets 201-equivalent, the other gets 409 and redraws.
* **No reuse, ever.** Step 2b's documents are never deleted and never rewritten, so a code
  retired by a lost race in step 2c is still permanently claimed and can never be handed to
  another workspace. Deliberate asymmetry: a wasted code is cheap, a reissued code is a
  correctness bug.

Note the asymmetry with step 2c's conflict handling: the *mapping* is the authority on which
code a workspace uses; the *claim* is the authority on whether a code is free. Neither is ever
updated, so there is no state machine to get wrong.

---

## 6. The running number

### 6.1 Shape

One document per workspace:

| `_id` | `resourceType` | Body |
| --- | --- | --- |
| `media-number:<workspaceKey>` | `media-number` | `{ workspaceKey, next: <integer ≥ 1> }` |

`next` is the number the **next** allocation will return. It only ever increases. The document
is created by an `ensure()` that swallows the racing-creator conflict and re-reads — the exact
pattern `CouchStorageQuotaStore.ensure()` uses (C10), and the reason it is needed is C8:
`updateWithRetry` returns `undefined` for a missing document instead of creating one.

`allocateNumber()`:

```
await ensure()                                  // idempotent, racing-creator-safe
let allocated: number | undefined
await updateWithRetry(couch, id, (current) => { // patchFn is pure and re-runnable (C8)
  const n = readNext(current)                   //   defensive Number(... ?? 1), as counterFrom does
  allocated = n
  return { resourceType: 'media-number', workspaceKey, next: n + 1 }
}, { maxAttempts: MEDIA_NUMBER_MAX_ATTEMPTS, backoffMs: … })
return allocated
```

`patchFn` assigns to a closure variable and performs no I/O, so re-running it on a retry is
harmless — the constraint C8 states. The last run wins and `allocated` always reflects the
attempt that actually committed.

### 6.2 The default retry budget is too small — and that is a real finding

`updateWithRetry`'s defaults are `maxAttempts = 5`, `backoffMs = 25` with linear growth (C8).
Under *n* concurrent allocations against one document, a writer can lose up to *n−1* times, so
five attempts cannot serve 100 concurrent creates: with 100 contenders at least 95 of them must
retry more than four times in the worst ordering, and the exhausted conflict **throws** (C8).

The allocator therefore passes `maxAttempts` explicitly. Proposed
`MEDIA_NUMBER_MAX_ATTEMPTS = 128` (≥ the largest concurrency burst a single API instance can
offer plus headroom) with a **small jittered** `backoffMs` rather than the default's strictly
linear growth, because 100 serialised attempts at `25ms × attempt` would add minutes of sleep.
`UpdateWithRetryOptions` already exposes `maxAttempts`, `backoffMs` and an injectable `sleep`
(C8), so this needs no change to the primitive and no new dependency. The sub-issue that
implements the allocator owns picking the jitter; what this ADR fixes is that **the budget must
be explicit and ≥ the expected burst**, never the default 5.

### 6.3 Worked argument: 100 concurrent creates → 100 distinct consecutive numbers

Let the counter hold `next = k` and let 100 requests call `allocateNumber()` concurrently.

**Safety (distinctness).** Every allocation commits by a `put` that carries the `_rev` read in
the same attempt (C8). CouchDB's MVCC accepts at most one write per revision: for a given
revision `r`, exactly one writer's `put` succeeds and every other writer attempting against `r`
receives a 409 (C6/C7), which `updateWithRetry` answers by **re-reading** the document — thereby
observing the winner's `next` — and re-running `patchFn`. So:

* committed writes against this document form a total order `w_1 < w_2 < … < w_m` (the revision
  chain);
* `w_i` reads `next = k + i − 1` and writes `next = k + i`, because it read the state left by
  `w_{i−1}` (it could not have committed otherwise);
* therefore `w_i` returns `k + i − 1`, and the returned values are pairwise distinct.

A losing attempt never returns a number: its `put` was rejected, so it allocated nothing. There
is no path that returns a value without a committed write, so distinctness is total, not
probabilistic.

**Completeness (all 100 succeed) and consecutiveness.** In any round of concurrent attempts, at
least one attempt commits (CouchDB always accepts the write matching the current revision), so
each round strictly decreases the number of outstanding allocators. After at most 100 rounds all
100 have committed, giving `m = 100` and returned values `k, k+1, …, k+99` — 100 distinct,
consecutive numbers, and `next = k + 100`. With `maxAttempts = 128 ≥ 100` no allocator exhausts
its budget, which is precisely why §6.2 raises it.

**What is *not* claimed.** Consecutiveness is a property of the **allocations**, not of the
assets. If an allocation succeeds and the asset create then fails (validation, storage,
crash), the number is consumed and a gap appears. That is the deliberate trade: gaps are
harmless, reuse is not. The contract is "no number is ever issued twice", never "the set of
live Media IDs has no holes" — and the sub-issue's test must assert exactly the former.

**Cost, stated honestly.** All allocations in a workspace serialise through one document, so
sustained throughput is bounded by one CouchDB write round-trip per asset created, and a burst of
*n* costs O(n²) attempts in the worst ordering. For a create path that already performs several
round-trips (parent check, slug check, document write — C1/C4) this is acceptable. Rejected
alternatives: a block allocator (hand each process a range of 100; simpler contention, but it
creates permanent gaps and makes "consecutive" false by construction) and a CouchDB `_update`
design-document handler (server-side atomic increment; it would need design-document write
credentials the app treats as optional — see `ensureIndex`'s best-effort failure handling, C19 —
and pushes logic out of the repo layer). Both stay available if contention is ever measured as a
problem; neither is needed now.

### 6.4 Where the number and the Media ID are minted

In `CouchAssetRepository.create` (C1), after the parent check and alongside the existing slug
generation: resolve the workspace code (one cached `get`, §5 step 1), allocate the number, and
set `mediaId = ${code}-${pad(number)}`. Order matters only in one respect: **allocate before the
asset `put`**, so a failed `put` wastes a number rather than producing an asset with no Media ID.
`InMemoryAssetRepository` gets the same behaviour over an in-process counter — the exact split
`InMemoryStorageQuotaStore` / `CouchStorageQuotaStore` already uses (C10), which keeps bare local
runs working with no CouchDB.

### 6.5 Persistence (D7)

* Document: `administrative.mediaId?: string`, **optional** → every pre-existing document still
  parses and `ASSET_SCHEMA_VERSION` stays `1` (C2). `administrative` is correct per the
  four-namespace writer-provenance rule: the Media ID is system-minted provenance, not editorial
  content, so it sits beside `externalIdentifiers` and `stackName`, **not** in user-writable
  `descriptive` where `slug` lives (C2/C5). A user must not be able to change it through the
  editorial patch path.
* Mirror: `toDoc` emits a conditional top-level `mediaId`, exactly as it does for `slug` and
  `versionGroupId` (C12), so the lookup and the search filter are simple indexable selectors.
  Conditional, so documents with no Media ID carry no key.
* Flat type: `Asset.mediaId?: string`, mapped in both directions by
  `toAssetDocument` / `fromAssetDocument`.
* API: `mediaId` is added to the asset **response** schema, and **not** to the create or patch
  request bodies. The create body is `additionalProperties: false` (C16), so a client cannot
  smuggle one in; `UpdateAssetInput` must not gain the field, for the same reason
  `externalIdentifiers` is kept out of it (C5).
* Tombstone: `AssetTombstoneSchema` (C13) gains an optional `mediaId`, so a purged asset's
  identifier remains inspectable and provably not reissued. This is additive and optional, like
  the schema's other retained-lineage fields.
* Index: declare a json index on `['resourceType', 'mediaId']` via `ensureIndex` (C19). Equality
  `_find` works without it; the index keeps the lookup O(log n) as a workspace grows.

### 6.6 Lookup route (D8)

**Decision: a dedicated `GET /api/v1/assets/by-media-id/{mediaId}`**, registered before the
`/:id` param route so the static segment is not shadowed — the pattern `/by-tams-address` and
`/by-external-id/:namespace/:id` already establish (C14). It resolves through a new
`AssetRepository.getByMediaId(mediaId)` (Mango `$eq` on the mirror, mirroring `getBySlug`, C12),
returns the asset or 404, and 400 on a value that fails `MEDIA_ID_PATTERN` after normalisation.

`/:id` is **not** extended to accept a Media ID. The reason is concrete, not stylistic: `/:id`
distinguishes id from slug purely by character set (C14), and a lower-cased Media ID
(`a7kd-000001`) is a **structurally valid slug** — `slugify` would pass it through unchanged
(C4). So a `/:id` fallback would have to try slug first (today's order) and silently shadow a
Media ID whenever a slug happened to collide, or try Media ID first and shadow any
caller-supplied slug of that shape. The ambiguity is avoidable; a separate route avoids it.

If a future issue still wants `/:id` to accept one, it is only safe with both of: (i) Media ID
matched **before** slug via `MEDIA_ID_PATTERN` on the *normalised* value, and (ii) create-time
**rejection** of a caller-supplied `slug` matching that pattern, so the two namespaces are
disjoint by construction the way ULIDs and slugs are. That is a deliberate follow-up, not part of
this ADR.

### 6.7 Search (D9)

`SearchQuery` gains `mediaId?: string`, an **exact-equality** filter — the semantics `status` and
`tamsTimerange` already have (C15). `buildSelector` adds
`selector['mediaId'] = { $eq: normalised }` against the top-level mirror, matching the
`$eq` form used for `structural.tams.timerange` (C15). Normalisation (§3.4) happens in the route,
before the selector is built, which is what makes case-insensitive input work against a strictly
upper-case stored value — CouchDB `$eq` on strings is exact and case-sensitive.

The in-process `matchesQuery` path (C15) gets the same equality check so the in-memory and
CouchDB backends agree. The filter is **not** folded into free-text `q`: `q` is a
case-insensitive substring match over name/description (C15), and a partial Media ID match would
be worse than useless — it would return the wrong asset for a near-miss identifier. Searching
for a Media ID is a lookup, and it must behave like one.

Caveat inherited from C12: a top-level mirror is absent on documents written before it existed,
so the filter cannot find un-backfilled assets. That is the reason D10 exists, and the reason
the backfill should run before the filter is advertised.

### 6.8 Backfill (D10)

A dependency-injected module (`src/data/media-id-backfill.ts`) plus a thin CLI in `scripts/`,
following `objectkey-backfill.ts` / `tams-backfill.ts` (C18):

* **Candidacy:** an asset with no `mediaId`. An asset that already has one is never touched —
  this is what makes a re-run a no-op and the whole operation **idempotent** (C18's rule).
* **Order:** `createdAt` ascending, ULID tie-break — `a.createdAt.localeCompare(b.createdAt) ||
  a.id.localeCompare(b.id)` (C17) — so numbers are issued in true creation order and the
  resulting sequence reads chronologically.
* **Paging:** `list({ limit, offset })` with `limit ≤ MAX_LIMIT` (C17). Because the backfill
  *writes* the field it filters on, pages must be re-read from offset 0 per batch, or the batch's
  ids collected before any write — otherwise the shifting candidate set skips assets.
* **Allocation:** through the same `allocateNumber()` (§6.1). No separate numbering path, so a
  backfill running while the API serves creates cannot issue a duplicate.
* **Crash behaviour:** assets already written keep their Media ID; numbers allocated for assets
  not yet written are gaps. A re-run continues from the live counter. Gaps are acceptable (§6.3);
  reuse is not.
* **Reporting:** per-asset log plus a summary (`assigned` / `skipped` / `failed`), as the
  objectkey backfill does.

### 6.9 No reuse after archive or purge (D5)

Guaranteed structurally, not by convention:

* The counter is **monotonic** — `allocateNumber` only ever writes `next + 1` (§6.1).
* The counter lives in **its own document**, keyed `media-number:<workspaceKey>`, independent of
  every asset document.
* Nothing in the lifecycle paths reads or writes it: archive is `update(id, { status:
  'archived' })` and purge replaces the asset document in place with a tombstone (C13).
* A purged asset's tombstone keeps the `_id` and (per §6.5) the `mediaId`, so the retired
  identifier stays visible and is demonstrably never re-minted.
* Codes are never deleted either (§5), so a Media ID is unique over the **lifetime** of the
  workspace, not merely over its live asset set.

A sub-issue test should assert this directly: create → archive → purge → create, and the second
asset's number is strictly greater than the purged one's.

---

## 7. Scope of the guarantee (D11), and the platform gap

**What is guaranteed.** Within one CouchDB database — which in this codebase is one workspace and
one deployed stack (`per-workspace-repos.ts` header; ADR-003 structural isolation) — a Media ID
identifies at most one asset, ever:

* the code is unique because it is a document `_id` in that database (§5);
* the number is unique because it comes from a monotonic single-document counter in that same
  database (§6);
* neither is ever deleted or reused.

**What is not guaranteed.** Uniqueness across deployments. Two installations each mint their own
code from the same 1 048 576-value space with no shared registry, because no shared registry
exists to consult: every stack resolves its **own** `StackCouch` lazily, from its own parameter
store entry or env override, and the process holds no cross-stack database handle
(`src/services/workspace-stack.ts`, `src/data/per-workspace-repos.ts`). There is also no tenant
identity in the request path to partition the space by (C9). So the collision probability is the
birthday bound of §3.2 — small for a handful of deployments, not small at a few hundred.

**Therefore:** a cross-deployment (platform-wide) uniqueness guarantee **requires the OSC
platform**. The capability needed is minimal — an allocate-unique-token / claim-a-name primitive
scoped to a service (`create` succeeds once per token, returns conflict thereafter, with a
read-back of the caller's existing allocation) — and it is a platform concern precisely because
no individual service instance can see the others.

Actions, per the issue:

* A feature request filed against the OSC platform app repo (`Eyevinn/osaas-app`) describing the
  allocate-unique-token primitive.
* A friction entry at `docs/osc-feedback/incoming-media-id-registry.md` (written with this ADR,
  and mirrored into the agent-team repo's `docs/osc-feedback/` for the weekly consolidation), per
  the "log OSC friction" rule.

**This does not block the implementation.** Every sub-issue ships against the per-database
guarantee. If the platform primitive later arrives, it slots in at exactly one place — step 2b of
`resolveWorkspaceCode` (§5), the code *claim* — because the mapping document already pins the
workspace's code immutably and no asset document would need rewriting. If it never arrives,
operators of multi-deployment estates can still achieve global uniqueness administratively by
seeding `media-code-workspace:<ws>` with a code assigned out of band; the write-once mapping
document makes that a supported one-time operation rather than a hack.

---

## 8. Consequences

**Gained**

* A quotable, permanent, per-workspace-consecutive identifier, with uniqueness enforced by the
  database rather than asserted.
* Survives archive and purge; cannot be reissued.
* No new dependency: `StackCouch`, `updateWithRetry`, `node:crypto`, Zod.
* No new provisioning: documents live in the existing database behind the `resourceType`
  discriminator, invisible to every existing asset query (C11).
* No schema version bump: all additions are optional and additive (C2).

**Costs and risks**

| Risk | Mitigation |
| --- | --- |
| Per-asset create cost grows by one `get` (cached) + one counter write round-trip. | Accepted; the create path already does several round-trips (C1/C4). Measure before optimising. |
| Counter contention serialises creates per workspace. | Explicit `maxAttempts` + jitter (§6.2); block allocation and an `_update` handler documented as the escalation path (§6.3). |
| 4-character code space is small (§3.2). | Per-database uniqueness is enforced regardless; cross-deployment risk is escalated to the platform (§7). An operator-visible error on claim exhaustion rather than a silent fallback (§5 step 3). |
| A mirror is absent on pre-existing documents, so search/lookup miss un-backfilled assets (C12). | Backfill (§6.8) before advertising the filter; document the ordering in the sub-issues. |
| A lower-cased Media ID is a valid slug shape (C4). | Dedicated lookup route; no `/:id` overload (§6.6). |
| Gaps in the number sequence after a failed create or crashed backfill. | Explicitly in-contract (§6.3): no reuse is the invariant, no holes is not. |

**Out of scope here:** the OpenAPI edit itself (owned by `ux`), provisioning (owned by
`surface-infra`), and any change to `updateWithRetry`'s defaults (the allocator passes its own
options; the shared primitive is left alone).

---

## 9. Follow-up sub-issues this ADR unblocks

1. Registry + code resolution (`media-code:` / `media-code-workspace:` documents,
   `resolveWorkspaceCode`), with a concurrency test proving a forced collision redraws.
2. Number allocator (`media-number:` counter, explicit retry budget), with the 100-concurrent
   test of §6.3 asserting 100 distinct consecutive values.
3. Document + flat-type + mirror + tombstone fields, with a round-trip test and a
   pre-existing-document parse test (no version bump).
4. Mint on create in both repository implementations.
5. `GET /api/v1/assets/by-media-id/{mediaId}` + `getByMediaId` + normalisation + 400/404 cases.
6. Exact-match search filter (CouchDB `$eq` and the in-process path), plus `ensureIndex`.
7. Idempotent creation-order backfill module + CLI.
8. OSC feature request for the platform allocate-unique-token primitive (does not block 1–7).
