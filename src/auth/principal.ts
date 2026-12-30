// Principal identity + role resolution (ADR-018, issue #553).
//
// This is the RESOLUTION half of the authorisation model (ADR-018, issue #552):
// read the caller's role off a single trusted request header and attach a
// principal descriptor to the request. It performs NO enforcement — it never
// returns 403, never gates a route, and does not change any endpoint's
// behaviour. Enforcement (the fail-closed 403 on an unrecognised role, header
// stripping at the trust boundary, and the authorize() matrix) is deferred to
// issue #554 (ADR-018 decisions 2 and 5).
//
// Identity is stated honestly per the #551 spike and ADR-018: OSC provides no
// downstream per-request principal identity, so every authenticated caller is
// the same deployment-wide operator principal (`src/auth/workspace.ts:33-42`).
// We therefore do NOT fabricate a user id or store. The descriptor names that
// single operator principal and carries the resolved role so #529's audit log
// can consume a real principal shape instead of a coarse user/system/ai enum.
//
// Contract sources verified before writing (per CLAUDE.md rule 7):
//   - Role header + defaulting rules: ADR-018 decisions 1 & 5
//     (branch issue-552/authorisation-adr,
//     docs/architecture/ADR-018-authorisation-model.md).
//   - Request-decoration pattern mirrored: src/auth/middleware.ts:12-17.
//   - preHandler seam mirrored: src/main.ts:316-329 (x-stack-name resolution).
//   - Single-operator principal / presence-only gate: src/auth/workspace.ts:33-42.

import type { FastifyInstance, FastifyRequest } from 'fastify';

// The three roles ADR-018 decision 1 defines. Within-tenant only (decision 3);
// this slice does not touch tenant/workspace logic — DEPLOYMENT_CONTEXT stays
// 'default'.
export type PrincipalRole = 'viewer' | 'editor' | 'admin';

// The one trusted header ADR-018 decision 5 carries the role in. Fastify
// lowercases header keys, so we read the lowercased form off request.headers
// (mirroring the existing `x-stack-name` trusted-header read at src/main.ts:318).
export const ROLE_HEADER = 'x-ovc-role';

// How the role was arrived at, kept for observability (this slice populates and
// observes only; #554 will act on `unrecognised`).
//   - 'default'      : header absent ⇒ admin (single-operator default, ADR-018
//                      decision 5; preserves today's authenticated-⇒-full-access).
//   - 'header'       : header present and a recognised role.
//   - 'unrecognised' : header present but not one of the three roles. ADR-018
//                      decision 5 says this MUST become a 403 (fail closed) —
//                      but that is ENFORCEMENT, deferred to #554. Here we resolve
//                      to a null role WITHOUT throwing so the value is observable
//                      and no existing behaviour changes; #554 applies the 403.
export type RoleResolutionSource = 'default' | 'header' | 'unrecognised';

// The single deployment-wide operator principal (ADR-018 decision 1 / #551
// spike): there is no downstream identity, so this is a fixed descriptor, not a
// user record. `kind` distinguishes it from future principal kinds a later ADR
// (with a real downstream identity) might introduce, and gives #529's audit log
// an honest, non-fabricated subject to record.
export interface OperatorPrincipal {
  kind: 'operator';
}

// The single operator principal instance. Frozen so no caller can mutate the
// shared descriptor attached to every request.
export const OPERATOR_PRINCIPAL: OperatorPrincipal = Object.freeze({ kind: 'operator' });

// Structured result of resolving the role header. Pure data — no I/O — so it is
// unit-testable in isolation from Fastify.
export interface ResolvedPrincipal {
  // The single deployment-wide operator principal (see OperatorPrincipal).
  principal: OperatorPrincipal;
  // The resolved role. `null` ONLY for an unrecognised header value, which this
  // slice surfaces as an observable sentinel rather than enforcing. #554 turns a
  // null role into a fail-closed 403 (ADR-018 decision 5).
  role: PrincipalRole | null;
  // How `role` was arrived at (observability). See RoleResolutionSource.
  source: RoleResolutionSource;
  // The raw header value exactly as received, retained for observability so #554
  // (and audit logging, #529) can report what the caller supplied. `undefined`
  // when the header was absent.
  rawHeaderValue: string | string[] | undefined;
}

const KNOWN_ROLES: ReadonlySet<string> = new Set<PrincipalRole>(['viewer', 'editor', 'admin']);

// Pure resolver for the caller's role, per ADR-018 decisions 1 & 5.
//
// No I/O, no throwing, no enforcement — it maps a raw header value to a
// structured, observable result:
//   - absent (undefined / empty) ⇒ role 'admin', source 'default'.
//   - a recognised role string   ⇒ that role, source 'header'.
//   - anything else              ⇒ role null, source 'unrecognised'
//                                  (observable sentinel; #554 will 403 on it).
//
// Fastify types a header as `string | string[] | undefined` (a repeated header
// yields an array), so we accept exactly that. A repeated header is treated as
// unrecognised: the trusted fronting layer sets a single value, so multiple
// values are an anomaly we surface rather than pick from.
export function resolvePrincipalRole(rawHeaderValue: string | string[] | undefined): ResolvedPrincipal {
  // Absent header ⇒ single-operator default of admin (ADR-018 decision 5).
  // An empty / whitespace-only string is treated as absent.
  if (rawHeaderValue === undefined || (typeof rawHeaderValue === 'string' && rawHeaderValue.trim().length === 0)) {
    return {
      principal: OPERATOR_PRINCIPAL,
      role: 'admin',
      source: 'default',
      rawHeaderValue
    };
  }

  // A repeated header (array) is not a single trusted value — surface as
  // unrecognised (observable, non-throwing) for #554 to fail closed on.
  if (typeof rawHeaderValue !== 'string') {
    return {
      principal: OPERATOR_PRINCIPAL,
      role: null,
      source: 'unrecognised',
      rawHeaderValue
    };
  }

  const normalised = rawHeaderValue.trim().toLowerCase();
  if (KNOWN_ROLES.has(normalised)) {
    return {
      principal: OPERATOR_PRINCIPAL,
      role: normalised as PrincipalRole,
      source: 'header',
      rawHeaderValue
    };
  }

  // Present but not a recognised role. ADR-018 decision 5 mandates a fail-closed
  // 403 here — deferred to #554. This slice resolves to a null role WITHOUT
  // throwing so the value stays observable and no endpoint behaviour changes.
  return {
    principal: OPERATOR_PRINCIPAL,
    role: null,
    source: 'unrecognised',
    rawHeaderValue
  };
}

// ---------------------------------------------------------------------------
// Acting principal: end-user identity forwarded by a trusted service caller
// (issue #1361, part of #1357)
// ---------------------------------------------------------------------------
//
// Contract sources verified before writing this section (per CLAUDE.md rule 7):
//   - Authenticated principal shape + role header + trust boundary: this file —
//     `OperatorPrincipal.kind`, `ResolvedPrincipal.principal`, `ROLE_HEADER`,
//     and the `trustRoleHeader` strip in `registerPrincipal`'s onRequest hook
//     (src/auth/principal.ts:36, 55-78, 182-207).
//   - Authentication is a PRESENCE gate with no caller identity and no
//     service-vs-end-user distinction in the token itself:
//     `requireAuth(token)` / `AuthError` (src/auth/workspace.ts:34-57) and
//     `extractToken` / `registerAuth` (src/auth/middleware.ts:45-76). There is
//     therefore no per-token service principal to key off — the only honest
//     signal the core has is the deployment-declared trust boundary below.
//   - Consumer shape this feeds: `tagActorFrom(principal): string | null`
//     (src/routes/assets.ts:532-534) and `TagProvenanceSchema.addedBy:
//     z.string().nullable()` (src/data/asset-document.ts:385-388), which is why
//     `ActingPrincipal.id` is `string | null` and defaults to the operator
//     principal's `kind`.
//
// A trusted service caller (such as an Open MAM back-end-for-frontend) performs
// the end-user's request on their behalf: it authenticates with its own
// credentials and already injects the end user's role in `X-OVC-Role`. This
// adds an OPTIONAL `X-User-Id` header next to it carrying the end user's
// identifier, so provenance (#1357) can record who really acted instead of the
// single deployment-wide operator principal.

// The optional identity header, lowercased because Fastify lowercases header
// keys (read exactly as ROLE_HEADER is read above).
export const USER_ID_HEADER = 'x-user-id';

// Maximum accepted length of the header value (issue #1361). A user identifier
// is an opaque short string; anything longer is treated as invalid rather than
// truncated, so we never record a mangled identity.
export const USER_ID_MAX_LENGTH = 256;

// The optional DISPLAY NAME header that accompanies `X-User-Id` (issue #1369),
// lowercased for the same reason. It travels from the SAME fronting layer across
// the SAME trust boundary as `X-User-Id`, so it is governed by the one
// `trustRoleHeader` declaration and stripped in the same onRequest hook below.
export const USER_NAME_HEADER = 'x-user-name';

// Maximum accepted length of the display name (issue #1369). Same bound as the
// identifier: a label long enough for any real human name, short enough that an
// oversized value is an anomaly we reject rather than truncate.
export const USER_NAME_MAX_LENGTH = 256;

// Control characters are rejected: C0 (U+0000-U+001F), DEL (U+007F) and C1
// (U+0080-U+009F). They cannot occur in a legitimate identifier and would
// corrupt logs, audit records and provenance values downstream.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

// How the acting principal was arrived at (observability, mirroring
// RoleResolutionSource):
//   - 'authenticated'            : no usable identity header on the request, so
//                                  the acting principal IS the authenticated
//                                  principal the core already resolves. This is
//                                  also the value for a direct end-user caller,
//                                  whose header never reaches here (stripped at
//                                  the trust boundary).
//   - 'user-id-header'           : a trusted service caller supplied a valid
//                                  `X-User-Id`; that value is the acting
//                                  principal.
//   - 'invalid-user-id-header'   : the header was present but failed validation.
//                                  DOCUMENTED BEHAVIOUR: it is IGNORED, not a
//                                  400 — see getActingPrincipal below.
export type ActingPrincipalSource = 'authenticated' | 'user-id-header' | 'invalid-user-id-header';

// The principal a route handler should attribute the request to.
export interface ActingPrincipal {
  // Stable actor string for provenance/audit. Either the validated `X-User-Id`
  // value, or the authenticated principal's `kind` ('operator'), or null when no
  // principal was resolvable on this path at all — the same three-way shape
  // `tagActorFrom` (src/routes/assets.ts:532-534) already stores into
  // `addedBy: string | null`.
  id: string | null;
  // How `id` was arrived at. See ActingPrincipalSource.
  source: ActingPrincipalSource;
  // OPTIONAL human-readable label for `id`, from `X-User-Name` (issue #1369).
  // Non-authoritative decoration: it is never an identity, never compared, and
  // never used for authorisation — `id` alone answers "who acted".
  //
  // `null` whenever there is no trustworthy name, which is every case except
  // "a trusted service caller asserted an end-user identity AND a valid name":
  //   - source !== 'user-id-header' (no forwarded end user) — naming the single
  //     deployment-wide operator principal would be a fabrication, so null.
  //   - the header is absent or fails validation — null, never an error, for the
  //     same reason an invalid `X-User-Id` is ignored (see getActingPrincipal).
  name: string | null;
}

// The minimum request surface getActingPrincipal needs: the headers bag and the
// (possibly absent) resolved principal. `principal` is optional here even though
// the module augmentation below types it as always-present, because an app
// assembled without registerPrincipal has no decoration — and a real
// FastifyRequest satisfies this type.
export type ActingPrincipalRequest = Pick<FastifyRequest, 'headers'> &
  Partial<Pick<FastifyRequest, 'principal'>>;

// A repeated `X-User-Id` does NOT reach us as an array. Node's HTTP parser
// concatenates duplicate occurrences of a non-special header into ONE string
// joined with `", "` (node:http `IncomingMessage.headers`; only the documented
// special-cased headers — `set-cookie` as an array, `host`/`authorization` and
// friends as first-wins — behave otherwise). Verified against this exact server:
// two `X-User-Id` lines over a real socket arrive as
// `'real-user@example.test, attacker-injected'`, and Fastify's `inject` joins an
// array-valued header into `'a,b'`.
//
// So a separator check on the STRING is the check that actually runs: without
// it, a smuggled second value would be accepted verbatim as the acting
// principal — failing OPEN. We reject any comma (the join character) and any
// whitespace INSIDE the value. A legitimate identifier — an opaque id, a uuid,
// an email-shaped subject — contains neither; a joined pair always contains at
// least the comma.
const USER_ID_SEPARATORS = /[,\s]/;

// Validate a raw `X-User-Id` header value (issue #1361): a single, non-empty,
// bounded string with no control characters and no embedded separator. The
// `string[]` guard stays as belt-and-braces: it is the declared Fastify header
// type, and a non-HTTP caller (a unit test, or any future code constructing a
// request shape by hand) can still present one. Multiple values are an anomaly
// we do not pick from, in EITHER representation — the trusted fronting layer
// sets exactly one, the same reason resolvePrincipalRole rejects a repeat.
function isValidUserId(raw: string | string[] | undefined): raw is string {
  if (typeof raw !== 'string') {
    return false;
  }
  if (raw.length > USER_ID_MAX_LENGTH) {
    return false;
  }
  if (CONTROL_CHARACTERS.test(raw)) {
    return false;
  }
  // Surrounding whitespace is still tolerated and trimmed (the fronting layer
  // may pad the value); it is whitespace WITHIN the identifier that marks a
  // joined or otherwise malformed value.
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return false;
  }
  return !USER_ID_SEPARATORS.test(trimmed);
}

// Validate a raw `X-User-Name` header value (issue #1369): a single, non-empty,
// bounded string with no control characters. The `string[]` guard and the
// control-character and length rules are deliberately IDENTICAL to the
// identifier's, for the same reasons (a repeated header is an anomaly we do not
// pick from; a control character would corrupt logs and audit records).
//
// The ONE rule that is deliberately NOT applied here is the separator check: a
// display name legitimately contains spaces, and commonly a comma
// ("Doe, Jane"), so rejecting those would reject real names. That is safe
// because this value is never an identity: it is honoured ONLY alongside a
// VALID `X-User-Id` (which does reject the parser's joined form), so a fronting
// layer that sends the name header twice can at worst record a mangled LABEL —
// it can never change WHO the request is attributed to.
function isValidUserName(raw: string | string[] | undefined): raw is string {
  if (typeof raw !== 'string') {
    return false;
  }
  if (raw.length > USER_NAME_MAX_LENGTH) {
    return false;
  }
  if (CONTROL_CHARACTERS.test(raw)) {
    return false;
  }
  return raw.trim().length > 0;
}

// The display name to pair with an honoured `X-User-Id` (issue #1369). Returns
// null for an absent or invalid value — never throws, never 400s — so a
// malformed label from the fronting layer cannot fail the caller's actual asset
// operation (the same documented choice `getActingPrincipal` makes for an
// invalid identifier).
function actingName(headers: ActingPrincipalRequest['headers']): string | null {
  const raw = headers[USER_NAME_HEADER];
  // Trimmed exactly as the identifier is, and otherwise kept verbatim: a
  // display name's capitalisation and internal punctuation are the user's.
  return isValidUserName(raw) ? raw.trim() : null;
}

// THE helper route handlers call to learn who to attribute a request to
// (issue #1361). Pure, non-throwing, no I/O — like resolvePrincipalRole, it
// RESOLVES and never enforces.
//
// Rules:
//   1. `X-User-Id` is honoured ONLY for a trusted service caller. The trust
//      boundary is the single one this module already owns: the onRequest hook
//      in registerPrincipal deletes the identity header unless the deployment
//      declared its fronting layer trusted (`trustRoleHeader`, ADR-018
//      decision 5). So for a DIRECT end-user caller the header has already been
//      stripped before any handler runs and the authenticated principal is used
//      — a client cannot spoof an identity. As a second guard, a request with
//      NO resolved principal (an app that never wired registerPrincipal, so the
//      strip never ran) also ignores the header: an unvetted header is never
//      honoured.
//   2. Header absent ⇒ the acting principal is the authenticated principal the
//      core already resolves (`ResolvedPrincipal.principal.kind`).
//   3. INVALID header value ⇒ IGNORED (source 'invalid-user-id-header'), NOT a
//      400. Chosen deliberately: this is a resolution helper called from inside
//      handlers, not a validation hook, and provenance is a side record — a
//      malformed identity from the fronting layer must not fail the user's
//      actual asset operation. Falling back to the authenticated principal is
//      the same honest "unknown end user" answer as an absent header, and the
//      `source` value keeps the anomaly observable for logging. Mirrors how an
//      unrecognised role resolves to an observable sentinel here rather than
//      throwing.
export function getActingPrincipal(request: ActingPrincipalRequest): ActingPrincipal {
  const resolved = request.principal;

  // No resolved principal ⇒ no trust boundary ran on this path. Ignore any
  // header and report the same "unknown actor" null tagActorFrom stores.
  if (!resolved) {
    return { id: null, source: 'authenticated', name: null };
  }

  const authenticatedId = resolved.principal.kind;
  const raw = request.headers[USER_ID_HEADER];

  if (raw === undefined) {
    return { id: authenticatedId, source: 'authenticated', name: null };
  }

  if (!isValidUserId(raw)) {
    return { id: authenticatedId, source: 'invalid-user-id-header', name: null };
  }

  // Trim surrounding whitespace, exactly as the role resolver does, and keep the
  // value otherwise verbatim (identifiers are case-sensitive). The display name
  // (issue #1369) rides along ONLY here, with an honoured forwarded identity —
  // see ActingPrincipal.name for why every other branch reports null.
  return { id: raw.trim(), source: 'user-id-header', name: actingName(request.headers) };
}

// Decorate FastifyRequest with the resolved principal, mirroring the
// `authenticated: boolean` augmentation at src/auth/middleware.ts:12-17.
declare module 'fastify' {
  interface FastifyRequest {
    // Set by the principal preHandler on every request. Carries the single
    // operator principal + resolved role + observability metadata (ADR-018,
    // issue #553). Populated and observable only — NOT enforced here (#554).
    principal: ResolvedPrincipal;
  }
}

// Options controlling the trust boundary (ADR-018 decision 5, issue #554).
export interface PrincipalOptions {
  // Whether the fronting auth layer (OSC login-wall + a reverse proxy or a
  // self-deployed IdP) is trusted to have set `X-OVC-Role` on this request.
  //
  // ADR-018 decision 5 requires the enforcement issue to STRIP any client-supplied
  // `X-OVC-Role` at the trust boundary before honouring the authenticated value,
  // "exactly as the app already trusts the upstream gate for authentication"
  // (docs/architecture/ADR-018-authorisation-model.md:213-220). The trust
  // boundary is THIS onRequest hook — the single, earliest point the header is
  // read — so stripping here guarantees no downstream code observes a spoofed
  // value.
  //
  //   - false (default): the deployment has NOT opted into distinct per-caller
  //     roles, so any inbound `X-OVC-Role` is client-supplied and untrusted. We
  //     DELETE the raw header and resolve as if absent ⇒ admin (single-operator
  //     default, decision 5), preserving today's authenticated-⇒-full-access
  //     behaviour and making a spoofed header a no-op.
  //   - true: the operator has fronted open-videocore with a trusted role-
  //     injecting layer; the header on the already-gated path is the authenticated
  //     value and is honoured.
  //
  // The SAME flag governs the optional `X-User-Id` identity header (issue
  // #1361) and the optional `X-User-Name` display-name header that accompanies
  // it (issue #1369): all of them arrive from the same fronting layer across the same
  // trust boundary, so one declaration covers both. Trusted ⇒ the caller is the
  // trusted service principal and may assert the end user's identity for
  // provenance; untrusted ⇒ the caller is treated as a direct end-user caller
  // and BOTH headers are stripped in the hook below.
  trustRoleHeader: boolean;
}

// Register the request decoration + an onRequest hook that resolves the role
// header once per request and attaches it, alongside the existing
// `request.authenticated` (src/auth/middleware.ts) and `request.connections`
// (src/main.ts:355). The hook is the trust boundary (ADR-018 decision 5): it
// strips any client-supplied `X-OVC-Role` unless the fronting layer is trusted,
// then resolves the (possibly-stripped) header. It performs NO enforcement here
// (no 403, no route gate) — the router-layer gate in src/auth/authorize.ts owns
// the fail-closed 403 (ADR-018 decision 2). Call once at app setup.
export function registerPrincipal(app: FastifyInstance, opts: PrincipalOptions): void {
  // Fastify v5 forbids a reference-type default value in decorateRequest — a
  // shared object would leak mutations across requests (FST_ERR_DEC_REFERENCE_TYPE).
  // Declare the slot as null and populate it per-request in the earliest hook
  // (onRequest, before any handler or preHandler), so every request still carries
  // a resolved principal before route code runs — mirroring the safe default
  // `authenticated: false` at src/auth/middleware.ts:31. The cast keeps the
  // request-field type non-null for callers (#554); the null placeholder is only
  // ever observed in the sub-hook window that no handler can reach.
  app.decorateRequest('principal', null as unknown as ResolvedPrincipal);

  app.addHook('onRequest', async (request: FastifyRequest) => {
    // Trust boundary (ADR-018 decision 5): when the fronting layer is NOT trusted
    // to set the role, strip any client-supplied header so a spoofed value can
    // never reach the resolver or any downstream seam. Deleting the header makes
    // resolvePrincipalRole see it as absent ⇒ admin (the single-operator default),
    // exactly matching today's behaviour for deployments that have not opted in.
    if (!opts.trustRoleHeader) {
      delete request.headers[ROLE_HEADER];
      // Same boundary, same reasoning for the optional identity header (issue
      // #1361): an untrusted deployment has no trusted service caller, so any
      // inbound `X-User-Id` is client-supplied. Deleting it here — the earliest
      // hook — guarantees no handler can observe a spoofed end-user identity, so
      // getActingPrincipal falls back to the authenticated principal.
      delete request.headers[USER_ID_HEADER];
      // Same boundary, same reasoning, for the optional display-name header
      // (issue #1369): it is honoured "under the same trust rule as X-User-Id",
      // so it is stripped by the same declaration. Deleting it here means a
      // direct end-user caller cannot plant a display label either — not even
      // next to a stripped identity.
      delete request.headers[USER_NAME_HEADER];
    }
    // Fastify lowercases header keys; read the lowercased ROLE_HEADER exactly as
    // the existing x-stack-name read does (src/main.ts:356). No reply is ever
    // sent here — enforcement is the router-layer gate's job (#554).
    request.principal = resolvePrincipalRole(request.headers[ROLE_HEADER]);
  });
}
