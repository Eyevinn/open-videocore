// Waveform read routes (issue #1388), pinned against the real router and a fake
// object store holding the index/payload objects the #1387 generator writes.
//
// What this fixes in place:
//   - GET /:id/waveform projects the STORED index: the probed tuple, the exact
//     frame rational, generatedAt, and one `url` per available tier
//   - the internal `objectKey` never reaches the wire
//   - no index object (step off, no audio, asset predates the step) is an EMPTY
//     index with 200, not an error
//   - a corrupt index object is also an empty index, not a 500
//   - GET /:id/waveform/:stream/:tier streams the payload bytes verbatim as
//     application/octet-stream
//   - unknown stream, unknown tier, non-numeric segment, and an index entry
//     whose object is gone are all 404
//   - unknown asset is 404; no object storage configured is 501
//   - both routes sit behind the router's bearer PRESENCE gate (401 with no
//     token and with a malformed Authorization header) — tenant isolation is
//     structural, one stack per instance (ADR-018 decision 3,
//     src/auth/middleware.ts:1-13)
//
// Contract sources (CLAUDE.md rule 7), read off this branch:
//   - stored index shape: `WaveformIndex` / `WaveformStreamIndexEntry` /
//     `WaveformTierEntry`, src/pipeline/osc-waveform.ts:329-359
//   - key layout: `waveformIndexObjectKey` (:522) and
//     `waveformPayloadObjectKey` (:510), same file
//   - object IO: `WorkspaceStorage.statObject` (:146) / `.getObject` (:164),
//     src/data/storage.ts
//   - auth: `registerAuth` + the router's `authGate` preHandler,
//     src/auth/middleware.ts

import { describe, it, expect, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { Readable } from 'node:stream';

import { registerAuth } from '../auth/middleware.js';
import { assetsRouter } from './assets.js';
import { WorkspaceStorage } from '../data/storage.js';
import { InMemoryAssetRepository } from '../data/asset-repo.js';
import {
  waveformIndexObjectKey,
  waveformPayloadObjectKey,
  type WaveformIndex
} from '../pipeline/osc-waveform.js';

const A = { authorization: 'Bearer token-a' };
const BUCKET = 'openvideocore-source';

// `<key>` -> raw bytes. The fake client is deliberately only the three
// primitives the read path uses.
type ObjectMap = Record<string, Buffer>;

function fakeStoreClient(objects: ObjectMap) {
  return {
    statObject: vi.fn(async (_bucket: string, key: string) => {
      const body = objects[key];
      if (!body) throw Object.assign(new Error('not found'), { code: 'NotFound' });
      return { size: body.byteLength, etag: `etag-${key}` };
    }),
    getObject: vi.fn(async (_bucket: string, key: string) => {
      const body = objects[key];
      if (!body) throw Object.assign(new Error('not found'), { code: 'NotFound' });
      return Readable.from([body]);
    })
  };
}

async function buildApp(
  objects: ObjectMap,
  opts: { withStorage?: boolean } = {}
): Promise<{ app: FastifyInstance; client: ReturnType<typeof fakeStoreClient> }> {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerAuth(app);
  const client = fakeStoreClient(objects);
  await app.register(assetsRouter, {
    prefix: '/api/v1/assets',
    repository: new InMemoryAssetRepository(),
    storageFor:
      opts.withStorage === false
        ? undefined
        : () => new WorkspaceStorage(client as unknown as never, BUCKET)
  });
  await app.ready();
  return { app, client };
}

async function createAsset(app: FastifyInstance): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/assets',
    headers: A,
    payload: { name: 'clip' }
  });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

// One stored index for `assetId`, in exactly the shape the generator writes.
function storedIndex(assetId: string): WaveformIndex {
  return {
    assetId,
    streams: [
      {
        index: 1,
        codec: 'aac',
        channels: 2,
        sampleRateHz: 48000,
        channelLayout: 'stereo',
        // Kept as a rational on purpose: 30000/1001 must survive the round trip.
        frameRational: { num: 30000, den: 1001 },
        analysisRateHz: 30000,
        samplesPerFrame: 1001,
        generatedAt: '2026-12-01T10:00:00.000Z',
        tiers: [
          { tier: 1, objectKey: waveformPayloadObjectKey(assetId, 1, 1), bucketCount: 900 },
          { tier: 4, objectKey: waveformPayloadObjectKey(assetId, 1, 4), bucketCount: 225 }
        ]
      }
    ]
  };
}

function indexObject(index: WaveformIndex): Buffer {
  return Buffer.from(JSON.stringify(index));
}

describe('GET /api/v1/assets/:id/waveform (index)', () => {
  it('projects the stored tuple, rational, generatedAt and tier urls', async () => {
    const objects: ObjectMap = {};
    const { app } = await buildApp(objects);
    const id = await createAsset(app);
    objects[waveformIndexObjectKey(id)] = indexObject(storedIndex(id));

    const res = await app.inject({ method: 'GET', url: `/api/v1/assets/${id}/waveform`, headers: A });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.assetId).toBe(id);
    expect(body.streams).toHaveLength(1);
    const stream = body.streams[0];
    expect(stream).toMatchObject({
      index: 1,
      codec: 'aac',
      channels: 2,
      sampleRateHz: 48000,
      channelLayout: 'stereo',
      frameRational: { num: 30000, den: 1001 },
      analysisRateHz: 30000,
      samplesPerFrame: 1001,
      generatedAt: '2026-12-01T10:00:00.000Z'
    });
    expect(stream.tiers).toEqual([
      { tier: 1, bucketCount: 900, url: `/api/v1/assets/${id}/waveform/1/1` },
      { tier: 4, bucketCount: 225, url: `/api/v1/assets/${id}/waveform/1/4` }
    ]);
    // The bucket layout stays internal.
    expect(JSON.stringify(body)).not.toContain('objectKey');
    // No bucket-layout detail: the index key, the `stream-<i>` segment and the
    // `.json` payload extension all stay server-side.
    expect(JSON.stringify(body)).not.toContain('stream-');
    expect(JSON.stringify(body)).not.toContain('.json');
  });

  it('is an empty index, not an error, when no index object exists', async () => {
    const { app } = await buildApp({});
    const id = await createAsset(app);
    const res = await app.inject({ method: 'GET', url: `/api/v1/assets/${id}/waveform`, headers: A });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ assetId: id, streams: [] });
  });

  it('is an empty index when the stored index object is corrupt', async () => {
    const objects: ObjectMap = {};
    const { app } = await buildApp(objects);
    const id = await createAsset(app);
    objects[waveformIndexObjectKey(id)] = Buffer.from('{not json');
    const res = await app.inject({ method: 'GET', url: `/api/v1/assets/${id}/waveform`, headers: A });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ assetId: id, streams: [] });
  });

  it('404s an unknown asset and 501s with no object storage', async () => {
    const { app } = await buildApp({});
    const unknown = await app.inject({
      method: 'GET',
      url: '/api/v1/assets/01JQZZZZZZZZZZZZZZZZZZZZZZ/waveform',
      headers: A
    });
    expect(unknown.statusCode).toBe(404);

    const { app: noStorage } = await buildApp({}, { withStorage: false });
    const id = await createAsset(noStorage);
    const res = await noStorage.inject({
      method: 'GET',
      url: `/api/v1/assets/${id}/waveform`,
      headers: A
    });
    expect(res.statusCode).toBe(501);
    expect(res.json().error).toBe('not_configured');
  });
});

describe('GET /api/v1/assets/:id/waveform/:stream/:tier (payload)', () => {
  it('streams the payload bytes verbatim as application/octet-stream', async () => {
    const objects: ObjectMap = {};
    const { app } = await buildApp(objects);
    const id = await createAsset(app);
    objects[waveformIndexObjectKey(id)] = indexObject(storedIndex(id));
    const payload = Buffer.from(
      JSON.stringify({
        version: 1,
        assetId: id,
        streamIndex: 1,
        tier: 4,
        bucketsPerSecond: { num: 30000, den: 4004 },
        bucketCount: 225,
        peaks: [0.5, 0.25]
      })
    );
    objects[waveformPayloadObjectKey(id, 1, 4)] = payload;

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/assets/${id}/waveform/1/4`,
      headers: A
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['content-length']).toBe(String(payload.byteLength));
    expect(res.rawPayload.equals(payload)).toBe(true);
  });

  it('404s an unknown stream, an unknown tier, a non-tier value and a bad segment', async () => {
    const objects: ObjectMap = {};
    const { app } = await buildApp(objects);
    const id = await createAsset(app);
    objects[waveformIndexObjectKey(id)] = indexObject(storedIndex(id));
    objects[waveformPayloadObjectKey(id, 1, 1)] = Buffer.from('{}');

    for (const url of [
      `/api/v1/assets/${id}/waveform/2/1`, // stream not in the index
      `/api/v1/assets/${id}/waveform/1/16`, // valid tier, not generated for this stream
      `/api/v1/assets/${id}/waveform/1/7`, // not a tier at all
      `/api/v1/assets/${id}/waveform/x/1` // non-numeric stream
    ]) {
      const res = await app.inject({ method: 'GET', url, headers: A });
      expect(res.statusCode, url).toBe(404);
      expect(res.json().error).toBe('not_found');
    }
  });

  it('404s when the index names a payload object that is gone', async () => {
    const objects: ObjectMap = {};
    const { app } = await buildApp(objects);
    const id = await createAsset(app);
    // Index present, payload object absent.
    objects[waveformIndexObjectKey(id)] = indexObject(storedIndex(id));
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/assets/${id}/waveform/1/1`,
      headers: A
    });
    expect(res.statusCode).toBe(404);
  });

  it('404s an unknown asset and 501s with no object storage', async () => {
    const { app } = await buildApp({});
    const unknown = await app.inject({
      method: 'GET',
      url: '/api/v1/assets/01JQZZZZZZZZZZZZZZZZZZZZZZ/waveform/1/1',
      headers: A
    });
    expect(unknown.statusCode).toBe(404);

    const { app: noStorage } = await buildApp({}, { withStorage: false });
    const id = await createAsset(noStorage);
    const res = await noStorage.inject({
      method: 'GET',
      url: `/api/v1/assets/${id}/waveform/1/1`,
      headers: A
    });
    expect(res.statusCode).toBe(501);
  });
});

describe('waveform read routes auth', () => {
  it('rejects both routes with no token and with a malformed Authorization header', async () => {
    const objects: ObjectMap = {};
    const { app, client } = await buildApp(objects);
    const id = await createAsset(app);
    objects[waveformIndexObjectKey(id)] = indexObject(storedIndex(id));
    objects[waveformPayloadObjectKey(id, 1, 1)] = Buffer.from('{}');
    client.statObject.mockClear();
    client.getObject.mockClear();

    for (const url of [
      `/api/v1/assets/${id}/waveform`,
      `/api/v1/assets/${id}/waveform/1/1`
    ]) {
      const missing = await app.inject({ method: 'GET', url });
      expect(missing.statusCode, url).toBe(401);
      // Malformed: present header, no Bearer token in it (the #711 guard).
      const malformed = await app.inject({
        method: 'GET',
        url,
        headers: { authorization: 'Token abc' }
      });
      expect(malformed.statusCode, url).toBe(401);
    }

    // The gate runs BEFORE the handler: an unauthenticated read never reaches
    // the object store.
    expect(client.statObject).not.toHaveBeenCalled();
    expect(client.getObject).not.toHaveBeenCalled();
  });
});
