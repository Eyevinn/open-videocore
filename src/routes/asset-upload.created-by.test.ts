// `createdBy` across multipart upload completion (issue #1370, completing
// #1369).
//
// CHOSEN BEHAVIOUR under test: multipart completion records the principal that
// INITIATED the upload, never the one that completes it. It gets that for free
// and by construction — completion is not an asset-creating path. The asset is
// created first by `POST /api/v1/assets`, which records the acting principal via
// the single `getActingPrincipal` mechanism, and the multipart session is
// initiated against that existing asset. So completion must leave the stored
// creator untouched, and these tests lock that it does even when a DIFFERENT
// principal finishes the upload (the two can be told apart, so the completer is
// never recorded).
//
// Contract symbols verified before writing (CLAUDE.md rule 7):
//   - Routes: `POST /:id/multipart/initiate` (200 = `initiateResponse`),
//     `GET /:id/multipart/:uploadId/part-url` (`partNumberSchema`),
//     `POST /:id/multipart/:uploadId/complete` (body `completeBody` =
//     `{ parts: [{ partNumber, etag }] }`, 200 = `assetStatusResponse` =
//     `{ id, status }`), `POST /:id/upload-complete`, `sourceObjectKey(assetId)`
//     — src/routes/asset-upload.ts.
//   - Storage surface the handlers call: `WorkspaceStorage`
//     `initiateMultipartUpload`, `presignedUploadPart`, `completeMultipartUpload`,
//     `statObject(localKey): Promise<{ size, etag } | undefined>` —
//     src/data/storage.ts.
//   - Immutability: `UpdateAssetInput` has NO `createdBy` member and
//     `InMemoryAssetRepository.update` re-asserts `next.createdBy =
//     existing.createdBy` (src/data/asset-repo.ts); `createdByFor(asset)` is the
//     read accessor.
//   - Identity: `registerPrincipal(app, { trustRoleHeader })`, `ROLE_HEADER`,
//     `USER_ID_HEADER`, `USER_NAME_HEADER` — src/auth/principal.ts; recorded on
//     create by `createdByFrom` -> `getActingPrincipal` (src/routes/assets.ts).
//   - Harness precedent (FakeStorage + `maxParamLength: 500` so long upload ids
//     match the route): test/asset-upload.test.ts. `authGate` no-ops when
//     `registerAuth` was never called (src/auth/middleware.ts), so no bearer
//     token is needed here.

import { describe, it, expect } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';

import { assetsRouter } from './assets.js';
import { assetUploadRouter, sourceObjectKey } from './asset-upload.js';
import {
  registerPrincipal,
  ROLE_HEADER,
  USER_ID_HEADER,
  USER_NAME_HEADER
} from '../auth/principal.js';
import { InMemoryAssetRepository, createdByFor } from '../data/asset-repo.js';
import type { WorkspaceStorage } from '../data/storage.js';

const UPLOAD_ID = 'upload-xyz';
const PART_SIZE = 1024;

// Minimal stand-in for the storage surface the multipart handlers touch.
class FakeStorage {
  async initiateMultipartUpload(): Promise<string> {
    return UPLOAD_ID;
  }
  async presignedUploadPart(key: string, uploadId: string, partNumber: number): Promise<string> {
    return `https://object-store.example/part/${key}?u=${uploadId}&p=${partNumber}`;
  }
  async completeMultipartUpload(): Promise<{ etag: string }> {
    return { etag: 'final-etag' };
  }
  async statObject(): Promise<{ size: number; etag: string }> {
    return { size: PART_SIZE, etag: 'final-etag' };
  }
}

async function buildApp(): Promise<{ app: FastifyInstance; repo: InMemoryAssetRepository }> {
  // maxParamLength mirrors src/main.ts so a long uploadId matches the route.
  const app = Fastify({ maxParamLength: 500 });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  // Trusted fronting layer: a forwarded end-user identity is honoured, which is
  // what makes "created by u-1, completed by u-2" expressible at all.
  registerPrincipal(app, { trustRoleHeader: true });
  const repo = new InMemoryAssetRepository();
  const storageFor = () => new FakeStorage() as unknown as WorkspaceStorage;
  await app.register(assetsRouter, { prefix: '/api/v1/assets', repository: repo });
  await app.register(assetUploadRouter, {
    prefix: '/api/v1/assets',
    repository: repo,
    storageFor
  });
  await app.ready();
  return { app, repo };
}

const initiator = {
  [ROLE_HEADER]: 'editor',
  [USER_ID_HEADER]: 'u-1',
  [USER_NAME_HEADER]: 'Alice Example'
};
const completer = {
  [ROLE_HEADER]: 'editor',
  [USER_ID_HEADER]: 'u-2',
  [USER_NAME_HEADER]: 'Bob Example'
};

async function createAsset(
  app: FastifyInstance,
  headers: Record<string, string>
): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/assets',
    payload: { name: 'clip' },
    headers
  });
  expect(res.statusCode).toBe(201);
  return res.json<{ id: string }>().id;
}

// Run the whole multipart flow: initiate + one part URL + complete. `headers`
// is who performs the UPLOAD steps, which may differ from who created the asset.
async function runMultipart(
  app: FastifyInstance,
  assetId: string,
  headers: Record<string, string>
): Promise<void> {
  const initiated = await app.inject({
    method: 'POST',
    url: `/api/v1/assets/${assetId}/multipart/initiate`,
    headers
  });
  expect(initiated.statusCode).toBe(200);
  const uploadId = initiated.json<{ uploadId: string }>().uploadId;

  const partUrl = await app.inject({
    method: 'GET',
    url: `/api/v1/assets/${assetId}/multipart/${uploadId}/part-url?partNumber=1`,
    headers
  });
  expect(partUrl.statusCode).toBe(200);

  const completed = await app.inject({
    method: 'POST',
    url: `/api/v1/assets/${assetId}/multipart/${uploadId}/complete`,
    payload: { parts: [{ partNumber: 1, etag: 'etag-1' }] },
    headers
  });
  expect(completed.statusCode).toBe(200);
  // The completion did its own job: the finalized source key is recorded.
  expect(completed.json<{ id: string }>().id).toBe(assetId);
}

describe('createdBy across multipart completion (#1370)', () => {
  it('keeps the initiating principal when the SAME principal completes', async () => {
    const { app, repo } = await buildApp();
    const assetId = await createAsset(app, initiator);

    await runMultipart(app, assetId, initiator);

    const stored = (await repo.get(assetId))!;
    expect(createdByFor(stored)).toEqual({ id: 'u-1', name: 'Alice Example' });
    expect(stored.objectKey).toBe(sourceObjectKey(assetId));
    await app.close();
  });

  it('records the initiator, NOT the completer, when a different principal completes', async () => {
    const { app, repo } = await buildApp();
    const assetId = await createAsset(app, initiator);

    // u-2 drives initiate -> part-url -> complete on u-1's asset.
    await runMultipart(app, assetId, completer);

    const stored = (await repo.get(assetId))!;
    expect(createdByFor(stored)).toEqual({ id: 'u-1', name: 'Alice Example' });
    expect(createdByFor(stored)?.id).not.toBe('u-2');
    // ...and the published read agrees.
    const read = await app.inject({ method: 'GET', url: `/api/v1/assets/${assetId}` });
    expect(read.statusCode).toBe(200);
    expect(read.json<{ createdBy: { id: string } | null }>().createdBy).toEqual({
      id: 'u-1',
      name: 'Alice Example'
    });
    await app.close();
  });

  it('does not back-fill a creator onto an asset created with none', async () => {
    const { app, repo } = await buildApp();
    // Created straight on the repository (a system/internal path), so the asset
    // has no recorded creator. Completion must NOT adopt the completer as one.
    const created = await repo.create({ name: 'system clip' });
    expect(createdByFor(created)).toBeNull();

    await runMultipart(app, created.id, completer);

    expect(createdByFor((await repo.get(created.id))!)).toBeNull();
    await app.close();
  });

  it('keeps the creator across the explicit upload-complete finalize too', async () => {
    const { app, repo } = await buildApp();
    const assetId = await createAsset(app, initiator);
    await runMultipart(app, assetId, completer);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/assets/${assetId}/upload-complete`,
      headers: completer
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ status: string }>().status).toBe('processing');
    expect(createdByFor((await repo.get(assetId))!)).toEqual({
      id: 'u-1',
      name: 'Alice Example'
    });
    await app.close();
  });
});
