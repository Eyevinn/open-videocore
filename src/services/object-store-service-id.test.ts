// Per-stack object-store service id: resolver + startup config (issue #1403).
//
// Covers the acceptance criteria of #1403 one for one:
//   - a stack with NO record resolves to 'minio-minio';
//   - a stack WITH a record resolves to that value;
//   - the default configuration value is 'minio-minio';
//   - 'pgsty-silo' is accepted as a configured value;
//   - an unknown value is REFUSED AT STARTUP.
//
// Contract sources verified before writing (CLAUDE.md rule 7):
//   - StackConfig (src/services/param-store.ts): the per-stack record this
//     resolver reads, now carrying the optional `objectStoreServiceId?: string`
//     next to `objectStoreAccessKeyId?: string`. Required fields asserted
//     against that type below (minioEndpoint, couchdbUrl, redisUrl,
//     sourceBucket, packagedBucket, services) — the fixture is typed as
//     StackConfig so a drift in that contract fails the type-check, not just
//     this test.
//   - STACK_SERVICES / OBJECT_STORE_SERVICE_ID (src/services/stack.ts): the
//     storage entry whose serviceId now comes from the resolver, and the
//     deprecated alias that must keep its legacy value.
//   - The startup read site is asserted against the verbatim text of
//     src/main.ts, mirroring the technique in test/trust-role-header-env.test.ts
//     (which reads src/main.ts and asserts the exact production read site), so
//     this file cannot drift from the boot sequence it claims to describe.
//
// NOT covered here, deliberately: any namespace/host or create-instance mapping
// for 'pgsty-silo'. Those fields require live catalog introspection
// (get-service-schema) and depend on Eyevinn/agent-team-osc-dev#643, which is
// not merged — #1403 explicitly forbids guessing them. The scope of this file
// is that the id is ACCEPTED and CARRIED, nothing more.

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

import {
  DEFAULT_OBJECT_STORE_SERVICE_ID_ENV,
  LEGACY_OBJECT_STORE_SERVICE_ID,
  OBJECT_STORE_SERVICE_IDS,
  UnknownObjectStoreServiceIdError,
  UnknownRecordedObjectStoreServiceIdError,
  isObjectStoreServiceId,
  objectStoreProvisionRefusal,
  requireObjectStoreServiceId,
  resolveDefaultObjectStoreServiceId,
  resolveObjectStoreServiceId
} from './object-store-service-id.js';
import {
  OBJECT_STORE_SERVICE_ID,
  STACK_SERVICES,
  TEARDOWN_ORDER
} from './stack.js';
import type { StackConfig } from './param-store.js';

// A minimal READY stack record. Typed as StackConfig so the fixture is checked
// against the real persisted contract.
function stackConfig(overrides: Partial<StackConfig> = {}): StackConfig {
  return {
    status: 'ready',
    minioEndpoint: 'https://object-store.example',
    couchdbUrl: 'https://couch.example',
    redisUrl: 'redis://queue.example:6379',
    sourceBucket: 'source',
    packagedBucket: 'packaged',
    services: [{ serviceId: 'minio-minio', instanceName: 'stacka' }],
    ...overrides
  };
}

describe('resolveObjectStoreServiceId (#1403)', () => {
  it('resolves a stack with NO record to the legacy object store', () => {
    expect(resolveObjectStoreServiceId(stackConfig())).toBe('minio-minio');
    expect(resolveObjectStoreServiceId(stackConfig())).toBe(
      LEGACY_OBJECT_STORE_SERVICE_ID
    );
  });

  it('resolves an absent stack to the legacy object store', () => {
    // The no-stack case: STACK_SERVICES and any pre-resolution caller.
    expect(resolveObjectStoreServiceId(undefined)).toBe('minio-minio');
  });

  it("resolves a stack recorded as 'minio-minio' to that value", () => {
    expect(
      resolveObjectStoreServiceId(
        stackConfig({ objectStoreServiceId: 'minio-minio' })
      )
    ).toBe('minio-minio');
  });

  it("resolves a stack recorded as 'pgsty-silo' to that value", () => {
    expect(
      resolveObjectStoreServiceId(
        stackConfig({ objectStoreServiceId: 'pgsty-silo' })
      )
    ).toBe('pgsty-silo');
  });

  it('treats an empty recorded value as no record', () => {
    // An empty string is not an addressable serviceId; it can only be a write
    // artefact, and silently returning '' would make the caller ask OSC for a
    // service with no name.
    expect(
      resolveObjectStoreServiceId(stackConfig({ objectStoreServiceId: '' }))
    ).toBe('minio-minio');
    expect(
      resolveObjectStoreServiceId(stackConfig({ objectStoreServiceId: '   ' }))
    ).toBe('minio-minio');
  });

  it('returns an unrecognised recorded value AS GIVEN, never rewritten', () => {
    // The read path must not re-point a live stack at a different object store
    // (ADR-027 / #1093). A stack recorded with an id this build does not know
    // has to fail where it is used, not be quietly normalised here.
    expect(
      resolveObjectStoreServiceId(
        stackConfig({ objectStoreServiceId: 'some-future-store' })
      )
    ).toBe('some-future-store');
  });
});

describe('resolveDefaultObjectStoreServiceId (#1403)', () => {
  it("defaults to 'minio-minio' when the variable is unset", () => {
    expect(resolveDefaultObjectStoreServiceId({})).toBe('minio-minio');
    expect(resolveDefaultObjectStoreServiceId({})).toBe(
      LEGACY_OBJECT_STORE_SERVICE_ID
    );
  });

  it("defaults to 'minio-minio' when the variable is empty or whitespace", () => {
    expect(
      resolveDefaultObjectStoreServiceId({
        [DEFAULT_OBJECT_STORE_SERVICE_ID_ENV]: ''
      })
    ).toBe('minio-minio');
    expect(
      resolveDefaultObjectStoreServiceId({
        [DEFAULT_OBJECT_STORE_SERVICE_ID_ENV]: '  '
      })
    ).toBe('minio-minio');
  });

  it("accepts 'minio-minio' explicitly", () => {
    expect(
      resolveDefaultObjectStoreServiceId({
        [DEFAULT_OBJECT_STORE_SERVICE_ID_ENV]: 'minio-minio'
      })
    ).toBe('minio-minio');
  });

  it("accepts 'pgsty-silo'", () => {
    expect(
      resolveDefaultObjectStoreServiceId({
        [DEFAULT_OBJECT_STORE_SERVICE_ID_ENV]: 'pgsty-silo'
      })
    ).toBe('pgsty-silo');
  });

  it('accepts a surrounding-whitespace value', () => {
    expect(
      resolveDefaultObjectStoreServiceId({
        [DEFAULT_OBJECT_STORE_SERVICE_ID_ENV]: ' pgsty-silo \n'
      })
    ).toBe('pgsty-silo');
  });

  it('REFUSES an unknown value, naming the variable, the value and the accepted set', () => {
    const bad = { [DEFAULT_OBJECT_STORE_SERVICE_ID_ENV]: 'not-a-store' };
    expect(() => resolveDefaultObjectStoreServiceId(bad)).toThrow(
      UnknownObjectStoreServiceIdError
    );
    let message = '';
    try {
      resolveDefaultObjectStoreServiceId(bad);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain(DEFAULT_OBJECT_STORE_SERVICE_ID_ENV);
    expect(message).toContain('not-a-store');
    for (const id of OBJECT_STORE_SERVICE_IDS) {
      expect(message).toContain(id);
    }
  });

  it('refuses a wrong-case value rather than silently correcting it', () => {
    expect(() =>
      resolveDefaultObjectStoreServiceId({
        [DEFAULT_OBJECT_STORE_SERVICE_ID_ENV]: 'MinIO-Minio'
      })
    ).toThrow(UnknownObjectStoreServiceIdError);
  });

  it('accepts exactly the documented set and nothing else', () => {
    expect([...OBJECT_STORE_SERVICE_IDS]).toEqual([
      'minio-minio',
      'pgsty-silo'
    ]);
    expect(isObjectStoreServiceId('minio-minio')).toBe(true);
    expect(isObjectStoreServiceId('pgsty-silo')).toBe(true);
    expect(isObjectStoreServiceId('s3')).toBe(false);
    expect(isObjectStoreServiceId(undefined)).toBe(false);
  });
});

// The refusal has to happen AT STARTUP, not at first provision. main.ts reads
// the variable in module scope, so an unknown value throws before the server
// listens. Asserted against the source text (the technique
// test/trust-role-header-env.test.ts uses for OVC_TRUST_ROLE_HEADER), because
// importing main.ts in a unit test would boot the whole application.
describe('startup refusal — production read site (src/main.ts)', () => {
  const mainSource = readFileSync(
    new URL('../main.ts', import.meta.url),
    'utf8'
  );

  it('main.ts resolves the default at module scope, before the server starts', () => {
    expect(mainSource).toContain(
      'const defaultObjectStoreServiceId = resolveDefaultObjectStoreServiceId('
    );
    expect(mainSource).toContain(
      "import { resolveDefaultObjectStoreServiceId } from './services/object-store-service-id.js';"
    );
    // Module scope, not inside a function/try: the call must be at column 0 so
    // the throw aborts the process rather than being swallowed by a handler.
    expect(mainSource).toMatch(
      /^const defaultObjectStoreServiceId = resolveDefaultObjectStoreServiceId\($/m
    );
  });

  it('nothing in main.ts catches the refusal', () => {
    // The resolve call must not be wrapped in a try/catch that would downgrade
    // a refusal to a warning. Checked by asserting the statement is not inside
    // any try block: it is the only occurrence, and it sits at module scope.
    const callSites =
      mainSource.split('resolveDefaultObjectStoreServiceId(').length - 1;
    // Exactly one call site (the import names the symbol without a paren), and
    // it is the module-scope statement asserted above.
    expect(callSites).toBe(1);
    expect(mainSource).not.toMatch(
      /try\s*\{[^}]*resolveDefaultObjectStoreServiceId\(/
    );
  });
});

describe('STACK_SERVICES reads the object store through the resolver (#1403)', () => {
  it('still provisions the legacy object store for a new stack', () => {
    const storage = STACK_SERVICES.find((s) => s.role === 'storage');
    expect(storage?.serviceId).toBe('minio-minio');
    expect(storage?.serviceId).toBe(resolveObjectStoreServiceId(undefined));
  });

  it('keeps OBJECT_STORE_SERVICE_ID as the deprecated legacy alias', () => {
    expect(OBJECT_STORE_SERVICE_ID).toBe('minio-minio');
    expect(OBJECT_STORE_SERVICE_ID).toBe(LEGACY_OBJECT_STORE_SERVICE_ID);
  });

  it('keeps the object store last in teardown order', () => {
    // Teardown is the reverse of provision order, so the storage entry — whose
    // serviceId now comes from the resolver — must remain the final removal.
    expect(TEARDOWN_ORDER[TEARDOWN_ORDER.length - 1]?.serviceId).toBe(
      'minio-minio'
    );
    expect(TEARDOWN_ORDER[TEARDOWN_ORDER.length - 1]?.role).toBe('storage');
  });

  it('reads stack.ts through the resolver rather than an inline literal', () => {
    const stackSource = readFileSync(
      new URL('./stack.ts', import.meta.url),
      'utf8'
    );
    expect(stackSource).toContain(
      "{ serviceId: resolveObjectStoreServiceId(undefined), role: 'storage' }"
    );
  });
});

// ── Added for review findings 3, 4 and 5 on PR #1407 ─────────────────────────
// The blocks above pin the resolver's lenient contract and assert the three
// production read sites against source text. These blocks EXECUTE the
// validation instead: the fail-loud read path, the configured-vs-provisionable
// rule the provision route now enforces, and the narrow type STACK_SERVICES
// depends on. Additive only — nothing above is changed.

describe('requireObjectStoreServiceId — fail-loud read path (#1407 finding 4)', () => {
  it('returns the legacy id for a stack with no record', () => {
    expect(requireObjectStoreServiceId(stackConfig())).toBe('minio-minio');
    expect(requireObjectStoreServiceId(undefined)).toBe(
      LEGACY_OBJECT_STORE_SERVICE_ID
    );
    expect(
      requireObjectStoreServiceId(stackConfig({ objectStoreServiceId: '' }))
    ).toBe('minio-minio');
  });

  it('returns every accepted recorded id unchanged', () => {
    for (const id of OBJECT_STORE_SERVICE_IDS) {
      expect(
        requireObjectStoreServiceId(stackConfig({ objectStoreServiceId: id }))
      ).toBe(id);
    }
  });

  it('REFUSES an unknown recorded id instead of returning it', () => {
    // The use-site equivalent of the startup refusal: a record this build does
    // not know is not silently handed to the catalog as a lookup key, and is
    // not quietly re-pointed at the legacy store either.
    expect(() =>
      requireObjectStoreServiceId(
        stackConfig({ objectStoreServiceId: 'some-future-store' })
      )
    ).toThrow(UnknownRecordedObjectStoreServiceIdError);
  });

  it('names the recorded value and the accepted set in the refusal', () => {
    let message = '';
    try {
      requireObjectStoreServiceId(
        stackConfig({ objectStoreServiceId: 'some-future-store' })
      );
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain('objectStoreServiceId');
    expect(message).toContain('some-future-store');
    for (const id of OBJECT_STORE_SERVICE_IDS) {
      expect(message).toContain(id);
    }
  });

  it('carries the offending value on the error for a caller to log', () => {
    try {
      requireObjectStoreServiceId(
        stackConfig({ objectStoreServiceId: 'MinIO-Minio' })
      );
      expect.unreachable('a wrong-case recorded id must be refused');
    } catch (err) {
      expect(err).toBeInstanceOf(UnknownRecordedObjectStoreServiceIdError);
      expect((err as UnknownRecordedObjectStoreServiceIdError).value).toBe(
        'MinIO-Minio'
      );
    }
  });
});

describe('objectStoreProvisionRefusal — record matches what is created (#1407 finding 1)', () => {
  it('allows a provision when the configured default is what this build creates', () => {
    expect(
      objectStoreProvisionRefusal('minio-minio', 'minio-minio')
    ).toBeUndefined();
  });

  it('refuses a provision when the configured default cannot be created', () => {
    // Recording 'pgsty-silo' against a 'minio-minio' instance would make the
    // stack's own record name an object store it was never built on.
    const refusal = objectStoreProvisionRefusal('pgsty-silo', 'minio-minio');
    expect(refusal).toBeTypeOf('string');
    expect(refusal).toContain(DEFAULT_OBJECT_STORE_SERVICE_ID_ENV);
    expect(refusal).toContain('pgsty-silo');
    expect(refusal).toContain('minio-minio');
  });

  it('is the rule the provision route applies to the configured default', () => {
    // Both inputs the route passes are derived values, so the rule is checked
    // here against the same pair: what the environment selects, and what
    // STACK_SERVICES says a run creates.
    const provisionable = STACK_SERVICES.find(
      (s) => s.role === 'storage'
    )?.serviceId;
    expect(
      objectStoreProvisionRefusal(
        resolveDefaultObjectStoreServiceId({}),
        provisionable as string
      )
    ).toBeUndefined();
    expect(
      objectStoreProvisionRefusal(
        resolveDefaultObjectStoreServiceId({
          [DEFAULT_OBJECT_STORE_SERVICE_ID_ENV]: 'pgsty-silo'
        }),
        provisionable as string
      )
    ).toContain('pgsty-silo');
  });
});

describe('the no-stack resolution keeps its narrow type (#1407 finding 3)', () => {
  it('types the no-stack result as the legacy id, not string', () => {
    // Compile-time assertion: this assignment only type-checks while
    // resolveObjectStoreServiceId(undefined) returns the literal type, which is
    // what keeps STACK_SERVICES' storage serviceId from widening to `string`.
    const narrow: typeof LEGACY_OBJECT_STORE_SERVICE_ID =
      resolveObjectStoreServiceId(undefined);
    expect(narrow).toBe('minio-minio');
    const storage: 'minio-minio' | undefined = STACK_SERVICES.find(
      (s) => s.role === 'storage'
    )?.serviceId;
    expect(storage).toBe('minio-minio');
  });
});

describe('the provision route records the object store on each stack (#1403)', () => {
  const provisionSource = readFileSync(
    new URL('../routes/provision.ts', import.meta.url),
    'utf8'
  );

  it('derives the recorded id from the STACK_SERVICES storage entry', () => {
    expect(provisionSource).toContain(
      "STACK_SERVICES.find((s) => s.role === 'storage')?.serviceId"
    );
  });

  it('writes objectStoreServiceId on every StackConfig write', () => {
    // Three write sites: the 'provisioning' marker, the final 'ready' config,
    // and the partial 'failed' config after a rollback. All three must carry
    // the id, or a stack that half-provisioned would lose the record of which
    // object store its surviving instance belongs to.
    const writes = provisionSource.split(
      'objectStoreServiceId: PROVISIONED_OBJECT_STORE_SERVICE_ID'
    ).length;
    expect(writes).toBe(4);
  });
});
