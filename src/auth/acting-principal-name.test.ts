// Display name on the acting principal — `X-User-Name` (issue #1369).
//
// The identity half of this (`X-User-Id`) is covered by acting-principal.test.ts
// (#1361). This file covers ONLY the additions #1369 makes: the optional display
// name that accompanies a forwarded end-user identity, and the fact that it is
// honoured under the SAME trust rule as the identifier — so a direct end-user
// caller cannot plant a label either.
//
// Contract symbols verified before writing (CLAUDE.md rule 7):
//   - `getActingPrincipal(request): ActingPrincipal` with
//     `{ id: string | null; source: ActingPrincipalSource; name: string | null }`,
//     `USER_ID_HEADER`, `USER_NAME_HEADER`, `USER_NAME_MAX_LENGTH`,
//     `registerPrincipal(app, { trustRoleHeader })`, `resolvePrincipalRole`,
//     `OPERATOR_PRINCIPAL.kind` — src/auth/principal.ts.
//
// DOCUMENTED CHOICES under test:
//   - the name is honoured ONLY together with an honoured `X-User-Id`; in every
//     other case it is `null` rather than attached to the operator principal;
//   - an invalid name is IGNORED (null), never a 400, exactly as an invalid
//     identifier is;
//   - spaces and commas are ACCEPTED in a name (real names contain them), which
//     is safe because the name is never an identity.

import { describe, it, expect } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

import {
  getActingPrincipal,
  registerPrincipal,
  resolvePrincipalRole,
  OPERATOR_PRINCIPAL,
  ROLE_HEADER,
  USER_ID_HEADER,
  USER_NAME_HEADER,
  USER_NAME_MAX_LENGTH,
  type ActingPrincipalRequest
} from './principal.js';

const AUTHENTICATED_ID = OPERATOR_PRINCIPAL.kind;

// A request as it looks AFTER the onRequest hook ran (principal attached).
function requestWith(headers: Record<string, string | string[]>): ActingPrincipalRequest {
  return { headers, principal: resolvePrincipalRole('editor') };
}

// Reports the resolved acting principal plus both post-boundary headers, so a
// test can see the strip itself and not just its effect.
async function buildApp(trustRoleHeader: boolean): Promise<FastifyInstance> {
  const app = Fastify();
  registerPrincipal(app, { trustRoleHeader });
  app.get('/acting', async (request) => ({
    ...getActingPrincipal(request),
    rawIdHeader: request.headers[USER_ID_HEADER] ?? null,
    rawNameHeader: request.headers[USER_NAME_HEADER] ?? null
  }));
  await app.ready();
  return app;
}

describe('X-User-Name — honoured with a forwarded identity (#1369)', () => {
  it('returns the display name next to the forwarded identifier', () => {
    const acting = getActingPrincipal(
      requestWith({ [USER_ID_HEADER]: 'u-1', [USER_NAME_HEADER]: 'Alice Example' })
    );
    expect(acting.id).toBe('u-1');
    expect(acting.source).toBe('user-id-header');
    expect(acting.name).toBe('Alice Example');
  });

  it('end to end: a trusted deployment honours both headers on a real request', async () => {
    const app = await buildApp(true);
    const res = await app.inject({
      method: 'GET',
      url: '/acting',
      headers: {
        [ROLE_HEADER]: 'editor',
        [USER_ID_HEADER]: 'u-1',
        [USER_NAME_HEADER]: 'Alice Example'
      }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()['id']).toBe('u-1');
    expect(res.json()['name']).toBe('Alice Example');
    expect(res.json()['rawNameHeader']).toBe('Alice Example');
    await app.close();
  });

  it('trims surrounding whitespace and keeps the label otherwise verbatim', () => {
    const acting = getActingPrincipal(
      requestWith({ [USER_ID_HEADER]: 'u-1', [USER_NAME_HEADER]: '  Ada O. Lovelace  ' })
    );
    expect(acting.name).toBe('Ada O. Lovelace');
  });

  it('accepts a name exactly at the maximum length', () => {
    const atLimit = 'n'.repeat(USER_NAME_MAX_LENGTH);
    const acting = getActingPrincipal(
      requestWith({ [USER_ID_HEADER]: 'u-1', [USER_NAME_HEADER]: atLimit })
    );
    expect(acting.name).toBe(atLimit);
  });

  // A display name is free text: spaces and commas are ordinary content, not a
  // smuggling signal, because the name is never compared or authorised on.
  it.each([['a space', 'Alice Example'], ['a comma', 'Example, Alice'], ['a hyphen', 'Jo-Ann']])(
    'keeps a name containing %s',
    (_label, value) => {
      const acting = getActingPrincipal(
        requestWith({ [USER_ID_HEADER]: 'u-1', [USER_NAME_HEADER]: value })
      );
      expect(acting.name).toBe(value);
    }
  );
});

describe('X-User-Name — null whenever there is no trustworthy name (#1369)', () => {
  it('is null when only the identity header is sent', () => {
    const acting = getActingPrincipal(requestWith({ [USER_ID_HEADER]: 'u-1' }));
    expect(acting.id).toBe('u-1');
    expect(acting.name).toBeNull();
  });

  // Naming the single deployment-wide operator principal would be a
  // fabrication: the name describes a FORWARDED end user, and there is none.
  it('is null when a name is sent with no identity header at all', () => {
    const acting = getActingPrincipal(requestWith({ [USER_NAME_HEADER]: 'Alice Example' }));
    expect(acting.id).toBe(AUTHENTICATED_ID);
    expect(acting.source).toBe('authenticated');
    expect(acting.name).toBeNull();
  });

  it('is null when the identity header is present but invalid', () => {
    const acting = getActingPrincipal(
      requestWith({ [USER_ID_HEADER]: 'joined, value', [USER_NAME_HEADER]: 'Alice Example' })
    );
    expect(acting.source).toBe('invalid-user-id-header');
    expect(acting.id).toBe(AUTHENTICATED_ID);
    expect(acting.name).toBeNull();
  });

  it('is null when no principal was resolved at all', () => {
    const acting = getActingPrincipal({
      headers: { [USER_ID_HEADER]: 'u-1', [USER_NAME_HEADER]: 'Alice Example' }
    });
    expect(acting.id).toBeNull();
    expect(acting.name).toBeNull();
  });
});

describe('X-User-Name — an invalid value is IGNORED, never a 400 (#1369)', () => {
  const invalid: Array<[string, string | string[]]> = [
    ['empty string', ''],
    ['whitespace only', '   '],
    ['one character over the maximum length', 'n'.repeat(USER_NAME_MAX_LENGTH + 1)],
    ['a NUL control character', 'Alice\u0000Example'],
    ['a newline control character', 'Alice\nExample'],
    ['a DEL control character', 'Alice\u007fExample'],
    ['a repeated header (array)', ['Alice', 'Attacker']],
    ['an empty repeated header', []]
  ];

  it.each(invalid)('%s ⇒ name null, identity still honoured', (_label, value) => {
    const acting = getActingPrincipal(
      requestWith({ [USER_ID_HEADER]: 'u-1', [USER_NAME_HEADER]: value })
    );
    expect(acting.name).toBeNull();
    // The anomaly is confined to the label: WHO acted is unaffected.
    expect(acting.id).toBe('u-1');
    expect(acting.source).toBe('user-id-header');
  });

  it('never throws on any invalid value', () => {
    for (const [, value] of invalid) {
      expect(() =>
        getActingPrincipal(requestWith({ [USER_ID_HEADER]: 'u-1', [USER_NAME_HEADER]: value }))
      ).not.toThrow();
    }
  });

  it('end to end: an invalid name does not fail the request (no 400)', async () => {
    const app = await buildApp(true);
    const res = await app.inject({
      method: 'GET',
      url: '/acting',
      headers: {
        [ROLE_HEADER]: 'editor',
        [USER_ID_HEADER]: 'u-1',
        [USER_NAME_HEADER]: 'n'.repeat(USER_NAME_MAX_LENGTH + 1)
      }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()['id']).toBe('u-1');
    expect(res.json()['name']).toBeNull();
    await app.close();
  });
});

describe('X-User-Name — same trust rule as X-User-Id (#1369, anti-spoofing)', () => {
  it('end to end: an untrusted deployment strips BOTH headers before any handler', async () => {
    const app = await buildApp(false);
    const res = await app.inject({
      method: 'GET',
      url: '/acting',
      headers: {
        [ROLE_HEADER]: 'viewer',
        [USER_ID_HEADER]: 'attacker',
        [USER_NAME_HEADER]: 'Totally The Admin'
      }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()['id']).toBe(AUTHENTICATED_ID);
    expect(res.json()['source']).toBe('authenticated');
    expect(res.json()['name']).toBeNull();
    // ...because the trust boundary deleted both of them.
    expect(res.json()['rawIdHeader']).toBeNull();
    expect(res.json()['rawNameHeader']).toBeNull();
    await app.close();
  });

  it('end to end: the name strip does not depend on the identity header being sent', async () => {
    const app = await buildApp(false);
    const res = await app.inject({
      method: 'GET',
      url: '/acting',
      headers: { [USER_NAME_HEADER]: 'Totally The Admin' }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()['name']).toBeNull();
    expect(res.json()['rawNameHeader']).toBeNull();
    await app.close();
  });
});

describe('X-User-Name — header name and bounds (#1369)', () => {
  it('exposes the header in its lowercased (Fastify) form', () => {
    expect(USER_NAME_HEADER).toBe('x-user-name');
  });

  it('bounds the value at 256 characters', () => {
    expect(USER_NAME_MAX_LENGTH).toBe(256);
  });
});
