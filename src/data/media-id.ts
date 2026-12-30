// Media ID minting — ADR-028 (docs/architecture/ADR-028-media-id.md), issue #1366.
//
// A Media ID is the short, human-quotable, permanent identifier of an asset:
//
//     <CODE>-<NUMBER>        e.g.  A7KD-000001        A7KD-1000000
//
// `CODE` is four Crockford base32 characters assigned ONCE per workspace;
// `NUMBER` is a per-workspace running number, zero-padded to six digits and
// WIDENING past 999999 rather than wrapping (ADR-028 D6 / §3.3).
//
// Two guarantees, both structural rather than probabilistic (ADR-028 §5, §6.3):
//
//   * the code is unique because it is claimed as a CouchDB document `_id` in
//     the stack's own database — a claim that answers 409 means the code is
//     taken, so a fresh one is drawn and retried;
//   * the number is unique because it comes from a monotonic single-document
//     counter mutated through the repo's `_rev` conflict-retry primitive, so N
//     concurrent allocations yield N distinct consecutive values.
//
// Nothing here is ever deleted or rewritten, so no Media ID is reissued after
// archive or purge (ADR-028 D5 / §6.9).
//
// Verified contracts used below (CLAUDE.md rule 7):
//   * `StackCouch.put(localId, body)` -> `db.insert` with `_id = localId`,
//     forwarding `_rev` only when the caller puts one in `body`, so a put with
//     NO `_rev` against an existing `_id` is a document-update conflict
//     (CONTRACT: src/data/couchdb.ts:82-90 — `StackCouch.put`; :95 — `get`).
//   * `isUpdateConflict(err)` recognises that 409 as a retryable pure-write
//     race (CONTRACT: src/data/couchdb.ts:232 — `isUpdateConflict`).
//   * `updateWithRetry(couch, id, patchFn, opts)` re-reads the document each
//     attempt, carries the just-read `_rev` into `put`, retries only on
//     `isUpdateConflict`, and returns `undefined` for a MISSING document;
//     `UpdateWithRetryOptions { maxAttempts?, backoffMs?, sleep? }`
//     (CONTRACT: src/data/couchdb.ts:298-305 — `UpdateWithRetryOptions`;
//     :331-363 — `updateWithRetry`).
//   * `DEPLOYMENT_CONTEXT = 'default'` is the single deployment-wide resource
//     context — one workspace is one CouchDB database here (CONTRACT:
//     src/auth/workspace.ts:46 — `DEPLOYMENT_CONTEXT`).
//   * The `resourceType` top-level discriminator keeps non-asset documents out
//     of every `{ resourceType: 'asset' }` Mango selector and read guard
//     (CONTRACT: src/data/couch-asset-repo.ts:72 — `RESOURCE_TYPE`;
//     src/data/storage-quota.ts:220 — `resourceType: 'storage-quota'`).
//   * The counter shape follows the house single-document MVCC counter:
//     `ensure()` swallows the racing-creator conflict then re-reads, `mutate()`
//     wraps the change in `updateWithRetry` (CONTRACT:
//     src/data/storage-quota.ts:215-229 — `CouchStorageQuotaStore.ensure`;
//     :231-258 — `mutate`).
//   * The code alphabet is the one already pinned by `ULID_PATTERN`
//     (`/^[0-9A-HJKMNP-TV-Z]{26}$/`) — digits plus A-Z excluding I, L, O, U, so
//     a code is as safe to read aloud as a ULID (CONTRACT:
//     src/data/asset-repo.ts:1153 — `ULID_PATTERN`).

import { randomInt } from 'node:crypto';
import { DEPLOYMENT_CONTEXT } from '../auth/workspace.js';
import { isUpdateConflict, updateWithRetry, type StackCouch } from './couchdb.js';

// The Crockford base32 symbol set, written out in the SAME order the character
// class `[0-9A-HJKMNP-TV-Z]` enumerates (ULID_PATTERN, asset-repo.ts:1153):
// digits plus the upper-case letters A-Z excluding I, L, O and U.
export const MEDIA_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

// Length of the workspace code half (ADR-028 §3.1).
export const MEDIA_CODE_LENGTH = 4;

// Minimum rendered width of the running number. `padStart` only pads — at
// n = 1000000 the rendering is `1000000`, seven characters, which is why the
// pattern below is `{6,}` and nothing may assume a fixed total length of 11
// (ADR-028 §3.3).
export const MEDIA_NUMBER_MIN_DIGITS = 6;

// Canonical Media ID shape (ADR-028 §3.1). Sibling of `ULID_PATTERN`; the code
// half reuses that regex's character class rather than re-inventing it.
export const MEDIA_ID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9]{6,}$/;

export function isMediaId(value: string): boolean {
  return MEDIA_ID_PATTERN.test(value);
}

// Render a code + number pair in canonical (stored, returned, logged) form.
export function formatMediaId(code: string, n: number): string {
  return `${code}-${String(n).padStart(MEDIA_NUMBER_MIN_DIGITS, '0')}`;
}

// ---------------------------------------------------------------------------
// Inbound normalisation (ADR-028 §3.4, D6 — issue #1368)
// ---------------------------------------------------------------------------

// Crockford homoglyph folds, applied to the CODE half only. These are the
// substitutions Crockford's alphabet defines for the characters it excludes:
// `I` and `L` read as `1`, `O` reads as `0`. `U` is NOT folded — it is excluded
// from the alphabet outright (MEDIA_CODE_ALPHABET), so a `U` is a hard
// validation error rather than a guess at what the reader meant.
export const MEDIA_CODE_HOMOGLYPHS: Readonly<Record<string, string>> = {
  I: '1',
  L: '1',
  O: '0'
};

// Normalise an inbound Media ID (route param, search term, backfill input) to
// the single canonical upper-case representation that is stored in
// `administrative.mediaId` and mirrored at the document's top level — which is
// what makes an exact `$eq` selector correct (ADR-028 §6.7; CouchDB `$eq` on a
// string is case-SENSITIVE).
//
// Order, exactly as ADR-028 §3.4 fixes it:
//   1. strip whitespace (including internal, so a value read aloud and typed
//      with a space survives);
//   2. upper-case;
//   3. Crockford homoglyph fold on the code half only — digits are digits, so
//      the number half is never folded;
//   4. accept the value with OR without the hyphen: the code is fixed-width
//      (MEDIA_CODE_LENGTH), so the split is unambiguous;
//   5. validate against MEDIA_ID_PATTERN.
//
// Returns the canonical form, or `undefined` when the input is not a Media ID
// at all — the caller maps that to 400 (route) or to "no Media ID term"
// (search). It never throws and never guesses a number: `A7KD-1` is rejected
// rather than padded, because the stored form always carries at least six
// digits and padding an arbitrary input would invent an identifier.
export function normaliseMediaId(input: string): string | undefined {
  const compact = input.replace(/\s+/g, '').toUpperCase();
  if (compact.length === 0) {
    return undefined;
  }
  const hyphen = compact.indexOf('-');
  const rawCode = hyphen >= 0 ? compact.slice(0, hyphen) : compact.slice(0, MEDIA_CODE_LENGTH);
  const number = hyphen >= 0 ? compact.slice(hyphen + 1) : compact.slice(MEDIA_CODE_LENGTH);
  // A second hyphen is not a Media ID with a missing separator, it is a
  // different string (e.g. a slug such as `brave-river-042`), so it is rejected
  // rather than silently re-joined.
  if (number.includes('-')) {
    return undefined;
  }
  const code = Array.from(rawCode)
    .map((ch) => MEDIA_CODE_HOMOGLYPHS[ch] ?? ch)
    .join('');
  const candidate = `${code}-${number}`;
  return MEDIA_ID_PATTERN.test(candidate) ? candidate : undefined;
}

// Draw a code from a CSPRNG (`node:crypto.randomInt`, no new dependency) over
// the 32-symbol alphabet. Uniqueness is NEVER left to this draw: the claim in
// `resolveWorkspaceCode` is what enforces it (ADR-028 §3.2).
export function drawMediaCode(): string {
  let out = '';
  for (let i = 0; i < MEDIA_CODE_LENGTH; i += 1) {
    out += MEDIA_CODE_ALPHABET[randomInt(MEDIA_CODE_ALPHABET.length)];
  }
  return out;
}

// ---------------------------------------------------------------------------
// Document ids and discriminators (ADR-028 §5, §6.1)
// ---------------------------------------------------------------------------

// Write-once claim on a code. `_id` IS the code, so the database — not chance —
// enforces uniqueness. Never updated, never deleted.
export const MEDIA_CODE_RESOURCE_TYPE = 'media-code';
export function mediaCodeClaimId(code: string): string {
  return `media-code:${code}`;
}

// Write-once workspace -> code mapping. The authority on WHICH code a
// workspace uses (the claim is the authority on whether a code is free).
export const MEDIA_CODE_WORKSPACE_RESOURCE_TYPE = 'media-code-workspace';
export function mediaCodeWorkspaceId(workspaceKey: string = DEPLOYMENT_CONTEXT): string {
  return `media-code-workspace:${workspaceKey}`;
}

// Per-workspace running-number counter. `next` is the number the NEXT
// allocation returns; it only ever increases.
export const MEDIA_NUMBER_RESOURCE_TYPE = 'media-number';
export function mediaNumberCounterId(workspaceKey: string = DEPLOYMENT_CONTEXT): string {
  return `media-number:${workspaceKey}`;
}

// Claim attempts before `resolveWorkspaceCode` gives up. Matches
// SLUG_MAX_ATTEMPTS (CONTRACT: src/data/asset-repo.ts:1630 —
// `SLUG_MAX_ATTEMPTS`). With one code per workspace the loop effectively never
// fires; exhaustion means the registry is near-full, which is an
// operator-visible condition and so throws rather than falling back silently
// (ADR-028 §5 step 3).
export const MEDIA_CODE_MAX_ATTEMPTS = 25;

// Retry budget for the number allocator. `updateWithRetry`'s default of 5
// (CONTRACT: src/data/couchdb.ts:311 — `DEFAULT_MAX_ATTEMPTS`) is provably too
// small: under n concurrent allocations a writer can lose up to n-1 times, and
// an exhausted conflict THROWS. 128 covers the largest burst a single API
// instance can offer, with headroom (ADR-028 §6.2).
export const MEDIA_NUMBER_MAX_ATTEMPTS = 128;

// Small base backoff. `updateWithRetry` grows it linearly per attempt, so a
// large base would add minutes of sleep across a 100-deep retry chain; the
// jitter below keeps contenders from re-colliding in lockstep (ADR-028 §6.2).
export const MEDIA_NUMBER_BACKOFF_MS = 2;

export class MediaCodeExhaustedError extends Error {
  readonly attempts: number;
  constructor(attempts: number) {
    super(
      `could not claim a media code after ${attempts} attempts — the code registry is near-full`
    );
    this.name = 'MediaCodeExhaustedError';
    this.attempts = attempts;
  }
}

// ---------------------------------------------------------------------------
// Code resolution (ADR-028 §5)
// ---------------------------------------------------------------------------

export type MediaIdMintOptions = {
  /** Workspace key; one workspace is one CouchDB database here (ADR-028 §2). */
  workspaceKey?: string;
  /** Test seam: force the drawn code (e.g. to force a claim collision). */
  drawCode?: () => string;
  /** Test seam: injectable sleep, forwarded to updateWithRetry. */
  sleep?: (ms: number) => Promise<void>;
};

// Per-process memo of the steady-state code lookup, keyed by the StackCouch
// handle (a weak key, so a discarded stack's entry is collectable) and then by
// workspace key. The mapping document is write-once, so a cached value can
// never go stale.
const codeMemo = new WeakMap<StackCouch, Map<string, string>>();

// Test seam: forget the memoised codes so each test starts from a cold process.
// Not used by production code.
export function resetMediaCodeMemoForTest(couch?: StackCouch): void {
  if (couch) {
    codeMemo.delete(couch);
  }
}

function memoGet(couch: StackCouch, ws: string): string | undefined {
  return codeMemo.get(couch)?.get(ws);
}

function memoSet(couch: StackCouch, ws: string, code: string): void {
  let perWorkspace = codeMemo.get(couch);
  if (!perWorkspace) {
    perWorkspace = new Map<string, string>();
    codeMemo.set(couch, perWorkspace);
  }
  perWorkspace.set(ws, code);
}

// Resolve this workspace's code, assigning one lazily on first use. Idempotent
// and safe to run concurrently (ADR-028 §5).
export async function resolveWorkspaceCode(
  couch: StackCouch,
  opts: MediaIdMintOptions = {}
): Promise<string> {
  const ws = opts.workspaceKey ?? DEPLOYMENT_CONTEXT;
  const memoised = memoGet(couch, ws);
  if (memoised) {
    return memoised;
  }
  const mappingId = mediaCodeWorkspaceId(ws);

  // Step 1 — steady state: one `get`, no writes.
  const existing = await couch.get(mappingId);
  const existingCode = existing?.['code'];
  if (typeof existingCode === 'string' && existingCode.length > 0) {
    memoSet(couch, ws, existingCode);
    return existingCode;
  }

  const draw = opts.drawCode ?? drawMediaCode;
  for (let attempt = 1; attempt <= MEDIA_CODE_MAX_ATTEMPTS; attempt += 1) {
    const code = draw();
    const allocatedAt = new Date().toISOString();

    // Step 2b — claim the code. No `_rev`, so an existing `_id` answers 409 and
    // the code is taken: draw again. Any other error propagates.
    try {
      await couch.put(mediaCodeClaimId(code), {
        resourceType: MEDIA_CODE_RESOURCE_TYPE,
        code,
        workspaceKey: ws,
        allocatedAt
      });
    } catch (err) {
      if (isUpdateConflict(err)) {
        continue;
      }
      throw err;
    }

    // Step 2c — map the workspace to the claimed code. Also write-once: if
    // another process mapped this workspace first, THAT code is authoritative
    // and the code claimed here stays permanently claimed (never reissued).
    try {
      await couch.put(mappingId, {
        resourceType: MEDIA_CODE_WORKSPACE_RESOURCE_TYPE,
        workspaceKey: ws,
        code,
        assignedAt: allocatedAt
      });
      memoSet(couch, ws, code);
      return code;
    } catch (err) {
      if (!isUpdateConflict(err)) {
        throw err;
      }
      const winner = await couch.get(mappingId);
      const winnerCode = winner?.['code'];
      if (typeof winnerCode === 'string' && winnerCode.length > 0) {
        memoSet(couch, ws, winnerCode);
        return winnerCode;
      }
      throw err;
    }
  }
  throw new MediaCodeExhaustedError(MEDIA_CODE_MAX_ATTEMPTS);
}

// ---------------------------------------------------------------------------
// Running number (ADR-028 §6)
// ---------------------------------------------------------------------------

function nextFrom(doc: Record<string, unknown> | undefined): number {
  const raw = Number(doc?.['next'] ?? 1);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1;
}

// Create the counter document so `updateWithRetry` — which returns `undefined`
// for a missing document — has something to mutate. Swallows the racing
// creator's conflict then re-reads, exactly as CouchStorageQuotaStore.ensure
// does (CONTRACT: src/data/storage-quota.ts:215-229).
async function ensureCounter(couch: StackCouch, id: string, ws: string): Promise<void> {
  const existing = await couch.get(id);
  if (existing) {
    return;
  }
  try {
    await couch.put(id, {
      resourceType: MEDIA_NUMBER_RESOURCE_TYPE,
      workspaceKey: ws,
      next: 1
    });
  } catch {
    // A racing creator won; its document is the one we mutate below.
  }
}

// Allocate the next running number. Distinctness is total, not probabilistic:
// every allocation commits via a `put` carrying the `_rev` read in the same
// attempt, CouchDB accepts at most one write per revision, and a loser re-reads
// the winner's `next` before re-running (ADR-028 §6.3).
export async function allocateMediaNumber(
  couch: StackCouch,
  opts: MediaIdMintOptions = {}
): Promise<number> {
  const ws = opts.workspaceKey ?? DEPLOYMENT_CONTEXT;
  const id = mediaNumberCounterId(ws);
  await ensureCounter(couch, id, ws);

  let allocated: number | undefined;
  // `patchFn` only assigns to this closure variable and performs no I/O, so
  // re-running it on a retry is harmless — the constraint updateWithRetry
  // states (CONTRACT: src/data/couchdb.ts:325-327). The run that actually
  // commits is the last one, so `allocated` always reflects the committed write.
  const written = await updateWithRetry(
    couch,
    id,
    (current) => {
      const n = nextFrom(current);
      allocated = n;
      return {
        resourceType: MEDIA_NUMBER_RESOURCE_TYPE,
        workspaceKey: ws,
        next: n + 1
      };
    },
    {
      maxAttempts: MEDIA_NUMBER_MAX_ATTEMPTS,
      // Jitter: 0..MEDIA_NUMBER_BACKOFF_MS, so contenders that lost the same
      // revision do not re-collide in lockstep. updateWithRetry multiplies by
      // the attempt number, keeping total sleep bounded across a deep chain.
      backoffMs: Math.max(1, randomInt(MEDIA_NUMBER_BACKOFF_MS + 1)),
      ...(opts.sleep ? { sleep: opts.sleep } : {})
    }
  );
  if (!written || allocated === undefined) {
    // The counter vanished between ensure and mutate (operator action). Not a
    // write race, so it is not papered over.
    throw new Error(`media number counter ${id} is missing`);
  }
  return allocated;
}

// Mint a Media ID: resolve the workspace code (one memoised `get` in steady
// state) and allocate the next number. Called from the asset create path BEFORE
// the asset `put`, so a failed write wastes a number rather than producing an
// asset with no Media ID (ADR-028 §6.4). Gaps are in-contract; reuse is not.
export async function mintMediaId(
  couch: StackCouch,
  opts: MediaIdMintOptions = {}
): Promise<string> {
  const code = await resolveWorkspaceCode(couch, opts);
  const n = await allocateMediaNumber(couch, opts);
  return formatMediaId(code, n);
}

// In-process minter for InMemoryAssetRepository, keeping bare local runs
// working with no CouchDB — the same split InMemoryStorageQuotaStore /
// CouchStorageQuotaStore already uses (CONTRACT: src/data/storage-quota.ts).
// Single-threaded by construction, so the counter needs no MVCC.
export class InMemoryMediaIdMinter {
  private code: string | undefined;
  private next = 1;
  private readonly draw: () => string;

  constructor(opts: { drawCode?: () => string } = {}) {
    this.draw = opts.drawCode ?? drawMediaCode;
  }

  mint(): string {
    if (!this.code) {
      this.code = this.draw();
    }
    const n = this.next;
    this.next += 1;
    return formatMediaId(this.code, n);
  }
}
