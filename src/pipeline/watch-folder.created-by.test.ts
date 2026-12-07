// `createdBy` on watch-folder ingest (issue #1370, completing #1369).
//
// CHOSEN BEHAVIOUR under test: a watch-folder drop records `createdBy: null`.
// There is no calling principal on this path (a bucket notification or a poll
// tick, not a request, so the single `getActingPrincipal` helper the
// request-bound create paths use has no request to resolve), and the
// configuration that owns the watcher names no service principal to attribute
// the drop to — `WatchFolderOptions` carries no principal/owner member, the boot
// wiring is environment-only, and the per-bucket toggle is a transient in-memory
// switch that persists no owner. Recording a fabricated id would invent an
// identity the auth model does not define, so the honest value is `null` — the
// documented "no creator was recorded" value on the read contract.
//
// Contract symbols verified before writing (CLAUDE.md rule 7):
//   - `WatchFolderService` + `WatchFolderOptions` (client, bucket, repository,
//     log, onObjectStored?, quota?, runInStackContext?, pollIntervalMs?,
//     setIntervalFn?, clearIntervalFn? — no principal member), `ingestKey`,
//     `poll`, `extractKeyFromNotification` — src/pipeline/watch-folder.ts.
//   - `CreateAssetInput.createdBy` (`CreatedBy | null | undefined`),
//     `normalizeCreatedBy`, `createdByFor(asset)`, `InMemoryAssetRepository` —
//     src/data/asset-repo.ts.
//   - Persisted shape `AssetDocumentSchema.administrative.createdBy` +
//     `toAssetDocument` — src/data/asset-document.ts (a null creator stores
//     NOTHING, so the block stays absent).
//   - Fake MinIO client harness precedent: src/pipeline/watch-folder.quota.test.ts.

import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';

import { WatchFolderService, extractKeyFromNotification } from './watch-folder.js';
import { InMemoryAssetRepository, createdByFor } from '../data/asset-repo.js';
import { toAssetDocument } from '../data/asset-document.js';

// Minimal fake MinIO client: listObjectsV2 streams the configured keys.
// listenBucketNotification is absent so the service uses the polling path.
function fakeClient(objects: { name: string; size: number }[]) {
  return {
    listObjectsV2() {
      const em = new EventEmitter();
      setImmediate(() => {
        for (const o of objects) em.emit('data', { name: o.name, size: o.size });
        em.emit('end');
      });
      return em as unknown as ReturnType<import('minio').Client['listObjectsV2']>;
    },
    async statObject(_bucket: string, key: string) {
      const o = objects.find((x) => x.name === key);
      return { size: o?.size ?? 0, etag: 'e' } as never;
    }
  } as unknown as import('minio').Client;
}

const silentLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function buildService(repo: InMemoryAssetRepository, keys: { name: string; size: number }[]) {
  return new WatchFolderService({
    client: fakeClient(keys),
    bucket: 'src',
    repository: repo,
    log: silentLog,
    // Disable the periodic timer; the tests drive ingestKey/poll directly.
    setIntervalFn: () => 0 as unknown as ReturnType<typeof setInterval>,
    clearIntervalFn: () => undefined
  });
}

describe('createdBy on watch-folder ingest (#1370)', () => {
  it('records createdBy: null for a direct-drop object', async () => {
    const repo = new InMemoryAssetRepository();
    const svc = buildService(repo, [{ name: 'drop/clip.mp4', size: 250 }]);

    await svc.ingestKey('drop/clip.mp4');

    const list = await repo.list();
    expect(list.items.length).toBe(1);
    const asset = list.items[0];
    // The rest of the ingest still happened...
    expect(asset.objectKey).toBe('drop/clip.mp4');
    expect(asset.status).toBe('processing');
    // ...and the creator is the documented "none recorded" value.
    expect(createdByFor(asset)).toBeNull();
  });

  it('records createdBy: null on the polling path as well', async () => {
    const repo = new InMemoryAssetRepository();
    const svc = buildService(repo, [{ name: 'drop/from-poll.mp4', size: 10 }]);

    await svc.poll();

    const list = await repo.list();
    expect(list.items.length).toBe(1);
    expect(createdByFor(list.items[0])).toBeNull();
  });

  it('records createdBy: null for a notification-delivered key', async () => {
    const repo = new InMemoryAssetRepository();
    const svc = buildService(repo, []);
    // The exact shape the notification listener parses into a key.
    const key = extractKeyFromNotification({
      Records: [{ s3: { object: { key: 'drop/from+notification.mp4' } } }]
    });
    expect(key).toBe('drop/from notification.mp4');

    await svc.ingestKey(key!);

    const list = await repo.list();
    expect(list.items.length).toBe(1);
    expect(createdByFor(list.items[0])).toBeNull();
  });

  it('persists NO administrative.createdBy block for a watch-folder asset', async () => {
    const repo = new InMemoryAssetRepository();
    const svc = buildService(repo, [{ name: 'drop/clip.mp4', size: 250 }]);
    await svc.ingestKey('drop/clip.mp4');

    const asset = (await repo.list()).items[0];
    // A null creator stores nothing at all, so the asset is byte-identical to a
    // pre-#1369 document in this respect rather than carrying a half-record.
    expect(toAssetDocument(asset).administrative.createdBy).toBeUndefined();
  });
});
