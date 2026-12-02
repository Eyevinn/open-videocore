# OSC Friction Log: no platform primitive for allocating a globally unique token across service instances

**Date:** 2026-12-02
**Service:** OSC platform (app/service-instance layer — feature request against `Eyevinn/osaas-app`)
**Raised from:** `Eyevinn/open-videocore` issue #1365 / `docs/architecture/ADR-028-media-id.md`
**Severity:** Medium — does not block the feature; it bounds the guarantee the feature can offer

## What we were trying to do

`open-videocore` assigns every asset a human-quotable **Media ID**: a short customer code plus a
per-workspace running number (`A7KD-000001`). The code must be unique per customer, permanent,
and never reused.

Uniqueness within one deployment is solved with the database we already have: the code is the
`_id` of a write-once registry document, so a duplicate create answers 409 and the allocator
redraws. The database enforces it — not chance.

What we cannot do is make the code unique **across** deployments of the same catalog service.

## The gap

Each deployed stack resolves its own database connection from its own parameter-store entry (or
env override). No service instance can see another instance's data, and there is no tenant or
account identity in the request path to partition an identifier space by — our auth gate is a
bearer-token presence check behind the platform auth wall and deliberately inspects no identity.

So two installations of the same catalog service independently mint codes from the same space
with no shared arbiter. With a 4-character Crockford base32 code (1 048 576 values), the birthday
bound puts a collision at roughly 50 % once ~1 200 codes have been minted estate-wide. Within a
deployment the guarantee is exact; above it, it is probabilistic.

## What would close it

A small platform-level **allocate-unique-token** (claim-a-name) primitive, scoped to a service or
an account, with these semantics:

1. `claim(scope, token, owner)` succeeds **once** per `(scope, token)` and returns conflict
   thereafter — the same "create is the lock" shape a document store `_id` gives us locally.
2. `get(scope, owner)` returns the token this owner already holds, so the operation is idempotent
   across retries and restarts.
3. Claims are **never deleted** by the platform (or deletion is explicitly opt-in per scope), so a
   retired token can never be handed to a second owner.
4. No background daemon or extra provisioned instance required — a plain API call during first
   boot of a service instance.

A generic key/value store with compare-and-set on create, scoped above the single service
instance, would be enough; it does not need to be Media-ID-aware.

## Why a service instance cannot provide this itself

Any solution we build inside the catalog service is, by construction, scoped to the storage that
service instance owns. Cross-instance coordination is the one guarantee that has to come from the
layer that knows how many instances exist. Workarounds available to us are all administrative:
an operator seeds the code out of band, or each estate agrees on a code prefix by convention.
Both are manual and neither is verifiable by the service.

## Impact if it stays open

* The Media ID guarantee is documented as **per deployment**, not global (ADR-028 decision D11).
* Operators running several deployments and merging exports must assign codes out of band.
* No functionality is blocked: the per-deployment guarantee is database-enforced and ships now.

## Where it plugs in if the primitive arrives

Exactly one call site: the code-claim step of the workspace→code resolver. The write-once
workspace→code mapping document already pins the code immutably, so adopting the platform
primitive later needs no migration and no asset document is rewritten.
