// Tests for getActingPrincipal — end-user identity forwarded by a trusted
// service caller (issue #1361, part of #1357).
//
// Two layers, mirroring the repo's existing split:
//   - Direct calls on the helper (style of src/auth/principal.test.ts): the
//     helper is pure, so a minimal request-shaped object exercises header
//     validation and the absent-header fallback without a Fastify app.
//   - A real Fastify app with registerPrincipal wired (style of
//     test/permissions-enforcement.test.ts buildApp / test/trust-role-header-env.test.ts):
//     this is the only way to prove the TRUST BOUNDARY, i.e. that a direct
//     end-user caller's `X-User-Id` is stripped before any handler runs while a
//     trusted service caller's header is honoured.
//
// Contract symbols verified before writing (CLAUDE.md rule 7):
//   - getActingPrincipal / ActingPrincipal / USER_ID_HEADER / USER_ID_MAX_LENGTH
//     and registerPrincipal({ trustRoleHeader }) in src/auth/principal.ts.
//   - OPERATOR_PRINCIPAL.kind === 'operator' as the authenticated principal id
//     (src/auth/principal.ts), the same string tagActorFrom records today
//     (src/routes/assets.ts:532-534).
//
// DOCUMENTED CHOICE under test: an invalid `X-User-Id` is IGNORED (the acting
// principal falls back to the authenticated principal, source
// 'invalid-user-id-header'), NOT rejected with 400.

import { describe, it, expect } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

import {
  getActingPrincipal,
  registerPrincipal,
  resolvePrincipalRole,
  OPERATOR_PRINCIPAL,
  ROLE_HEADER,
  USER_ID_HEADER,
  USER_ID_MAX_LENGTH,
  type ActingPrincipal,
  type ActingPrincipalRequest
} from './principal.js';

// The authenticated principal's id: the single deployment-wide operator
// principal's `kind`, not a fabricated user id.
const AUTHENTICATED_ID = OPERATOR_PRINCIPAL.kind;

// A request as it looks AFTER the onRequest hook ran, i.e. with a resolved
// principal attached. `headers` carries whatever survived the trust boundary.
function requestWith(headers: Record<string, string | string[]>): ActingPrincipalRequest {
  return { headers, principal: resolvePrincipalRole('editor') };
}

// An app whose single route reports what getActingPrincipal returns, behind the
// same principal hook the real app wires (src/main.ts).
async function buildApp(trustRoleHeader: boolean): Promise<FastifyInstance> {
  const app = Fastify();
  registerPrincipal(app, { trustRoleHeader });
  app.get('/acting', async (request) => {
    const acting: ActingPrincipal = getActingPrincipal(request);
    // Report the post-boundary header too, so the test can see the strip itself.
    return { ...acting, rawHeader: request.headers[USER_ID_HEADER] ?? null };
  });
  await app.ready();
  return app;
}

describe('getActingPrincipal — trusted service caller WITH the identity header (#1361 rule 1)', () => {
  it('uses the header value as the acting principal', () => {
    const acting = getActingPrincipal(requestWith({ [USER_ID_HEADER]: 'user-42' }));
    expect(acting.id).toBe('user-42');
    expect(acting.source).toBe('user-id-header');
  });

  it('end to end: a trusted deployment honours the header on a real request', async () => {
    const app = await buildApp(true);
    const res = await app.inject({
      method: 'GET',
      url: '/acting',
      headers: { [ROLE_HEADER]: 'editor', [USER_ID_HEADER]: 'alice@example.test' }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()['id']).toBe('alice@example.test');
    expect(res.json()['source']).toBe('user-id-header');
    // The header survived the boundary because the fronting layer is trusted.
    expect(res.json()['rawHeader']).toBe('alice@example.test');
    await app.close();
  });

  it('trims surrounding whitespace but keeps the identifier otherwise verbatim', () => {
    const acting = getActingPrincipal(requestWith({ [USER_ID_HEADER]: '  Mixed.Case-Id  ' }));
    expect(acting.id).toBe('Mixed.Case-Id');
    expect(acting.source).toBe('user-id-header');
  });

  it('accepts a value exactly at the maximum length', () => {
    const atLimit = 'u'.repeat(USER_ID_MAX_LENGTH);
    const acting = getActingPrincipal(requestWith({ [USER_ID_HEADER]: atLimit }));
    expect(acting.id).toBe(atLimit);
    expect(acting.source).toBe('user-id-header');
  });
});

describe('getActingPrincipal — service caller WITHOUT the header (#1361 rule 2)', () => {
  it('falls back to the authenticated principal', () => {
    const acting = getActingPrincipal(requestWith({ [ROLE_HEADER]: 'editor' }));
    expect(acting.id).toBe(AUTHENTICATED_ID);
    expect(acting.source).toBe('authenticated');
  });

  it('end to end: trusted deployment, no identity header ⇒ authenticated principal', async () => {
    const app = await buildApp(true);
    const res = await app.inject({
      method: 'GET',
      url: '/acting',
      headers: { [ROLE_HEADER]: 'admin' }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()['id']).toBe(AUTHENTICATED_ID);
    expect(res.json()['source']).toBe('authenticated');
    expect(res.json()['rawHeader']).toBeNull();
    await app.close();
  });

  it('reports a null actor when no principal was resolved at all', () => {
    // An app assembled without registerPrincipal: no decoration, so the trust
    // boundary never ran. The header must NOT be honoured, and the actor is the
    // same "unknown" null a pre-provenance tag reads as.
    const acting = getActingPrincipal({ headers: { [USER_ID_HEADER]: 'spoofed' } });
    expect(acting.id).toBeNull();
    expect(acting.source).toBe('authenticated');
  });
});

describe('getActingPrincipal — direct end-user caller WITH the header is ignored (#1361 rule 1, anti-spoofing)', () => {
  it('end to end: an untrusted deployment strips the header ⇒ authenticated principal', async () => {
    const app = await buildApp(false);
    const res = await app.inject({
      method: 'GET',
      url: '/acting',
      headers: { [ROLE_HEADER]: 'viewer', [USER_ID_HEADER]: 'attacker' }
    });
    expect(res.statusCode).toBe(200);
    // Header ignored: the acting principal is the authenticated principal.
    expect(res.json()['id']).toBe(AUTHENTICATED_ID);
    expect(res.json()['source']).toBe('authenticated');
    // ... because the trust boundary deleted it before any handler ran.
    expect(res.json()['rawHeader']).toBeNull();
    await app.close();
  });

  it('end to end: the strip does not depend on the role header being present', async () => {
    const app = await buildApp(false);
    const res = await app.inject({
      method: 'GET',
      url: '/acting',
      headers: { [USER_ID_HEADER]: 'attacker' }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()['id']).toBe(AUTHENTICATED_ID);
    expect(res.json()['rawHeader']).toBeNull();
    await app.close();
  });
});

describe('getActingPrincipal — an invalid header value is IGNORED, never a 400 (#1361 documented choice)', () => {
  // Each case: a value that fails validation (non-empty, max USER_ID_MAX_LENGTH,
  // no control characters, single value).
  const invalid: Array<[string, string | string[]]> = [
    ['empty string', ''],
    ['whitespace only', '   '],
    ['one character over the maximum length', 'u'.repeat(USER_ID_MAX_LENGTH + 1)],
    ['a NUL control character', 'user\u0000id'],
    ['a newline control character', 'user\nid'],
    ['a DEL control character', 'user\u007fid'],
    ['a repeated header (array)', ['user-a', 'user-b']],
    ['an empty repeated header', []]
  ];

  it.each(invalid)('%s ⇒ authenticated principal, source "invalid-user-id-header"', (_label, value) => {
    const acting = getActingPrincipal(requestWith({ [USER_ID_HEADER]: value }));
    expect(acting.id).toBe(AUTHENTICATED_ID);
    expect(acting.source).toBe('invalid-user-id-header');
  });

  it('never throws on any invalid value', () => {
    for (const [, value] of invalid) {
      expect(() => getActingPrincipal(requestWith({ [USER_ID_HEADER]: value }))).not.toThrow();
    }
  });

  it('end to end: an invalid header does not fail the request (no 400)', async () => {
    const app = await buildApp(true);
    const res = await app.inject({
      method: 'GET',
      url: '/acting',
      headers: { [ROLE_HEADER]: 'editor', [USER_ID_HEADER]: 'u'.repeat(USER_ID_MAX_LENGTH + 1) }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()['id']).toBe(AUTHENTICATED_ID);
    expect(res.json()['source']).toBe('invalid-user-id-header');
    await app.close();
  });
});

describe('getActingPrincipal — header name and bounds', () => {
  it('exposes the identity header in its lowercased (Fastify) form', () => {
    expect(USER_ID_HEADER).toBe('x-user-id');
  });

  it('bounds the value at 256 characters', () => {
    expect(USER_ID_MAX_LENGTH).toBe(256);
  });
});
