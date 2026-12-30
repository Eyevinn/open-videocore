// Orphaned packaged / rendition output sweep (issue #1243, split from #1044).
//
// #1044 stops NEW orphans (the write path deletes superseded output once the
// replacement is confirmed written). THIS sweep cleans up what earlier pipeline
// re-runs already left behind. These tests lock in the two properties the issue
// makes non-negotiable, plus the guards that make them hold:
//
//   1. DRY RUN IS THE DEFAULT. With no `apply` option the sweep lists, reports
//      and deletes NOTHING — `removeObjectsUnderPrefix` is never called. Only
//      `apply: true` deletes, and a mistyped/forgotten option previews.
//   2. IT NEVER TOUCHES THE LIVE GENERATION. The prefix behind the asset's
//      `manifestUrls` / `packagedOutput` target, and the prefix its current
//      `renditions[].objectKey` live under, are never candidates — and when the
//      live generation cannot be POSITIVELY identified the asset is skipped
//      whole rather than swept on a guess.
//
// Contracts verified before writing (CLAUDE.md rule 7):
//   - `Asset` (`manifestUrls` / `packagedOutput` / `renditions` /
//     `packagedOutputStale`), `AssetRepository.list` + `ListOptions` /
//     `ListResult` — src/data/asset-repo.ts.
//   - `JobRepository.findActiveByAssetId(assetId): Promise<Job[]>` —
//     src/data/job-repo.ts:386.
//   - Packaged layout `<assetId>/<packagerJobId>/` and the `PackagedObjectLister`
//     listing surface (`listObjectsV2(bucket, prefix, recursive) -> Readable` of
//     `{ name }`) — src/pipeline/packaging.ts (`packagedOutputFromCallback`,
//     `resolvePackagedOutput`); the fake lister below mirrors the one in
//     test/packaged-output-prefix.test.ts.
//   - Transcode layout `transcode/<assetId>/<jobId>` — `transcodeOutputPrefix` /
//     `PACKAGED_OUTPUT_PREFIX`, src/pipeline/transcode.ts:50,58.
//   - `WorkspaceStorage.removeObjectsUnderPrefix(prefix): Promise<void>` —
//     src/data/storage.ts:416.

import { describe, it, expect } from 'vitest';
import { Readable } from 'node:stream';
import {
  sweepOrphanedOutput,
  DEFAULT_MIN_ORPHAN_AGE_MS,
  type OrphanSweepStorage,
  type SweepOrphanedOutputDeps
} from '../src/pipeline/orphaned-output-sweep.js';
import type { Asset, AssetRepository, ListOptions } from '../src/data/asset-repo.js';
import type { Job } from '../src/data/job-repo.js';
import { transcodeOutputPrefix } from '../src/pipeline/transcode.js';
import type { PackagedObjectLister } from '../src/pipeline/packaging.js';

const PACKAGED_BUCKET = 'openvideocore-packaged';
const TRANSCODE_BUCKET = 'openvideocore-output';

// A fixed "now" and object ages well past the age guard, so the age guard is
// only exercised by the test that targets it.
const NOW = Date.parse('2026-10-20T00:00:00.000Z');
const OLD = new Date(NOW - 30 * 24 * 60 * 60 * 1000);

function asset(overrides: Partial<Asset> & { id: string }): Asset {
  return {
    name: `asset ${overrides.id}`,
    status: 'ready',
    statusHistory: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  };
}

// Asset read side, narrowed to the two methods the sweep uses.
function fakeAssets(items: Asset[]): Pick<AssetRepository, 'list' | 'get'> {
  return {
    async list(options: ListOptions = {}) {
      const offset = options.offset ?? 0;
      const limit = options.limit ?? items.length;
      return {
        items: items.slice(offset, offset + limit),
        limit,
        offset,
        total: items.length
      };
    },
    async get(id: string) {
      return items.find((a) => a.id === id);
    }
  };
}

// A lister backed by a fixed object table, matching the minio listObjectsV2
// stream contract (one item per object, prefix-filtered, recursive). `size` and
// `lastModified` are on the object arm of minio's `BucketItem`.
type StoredObject = { name: string; size?: number; lastModified?: Date };

function fakeLister(objectsByBucket: Record<string, StoredObject[]>): PackagedObjectLister {
  return {
    listObjectsV2(bucket: string, prefix: string, _recursive: boolean) {
      const matched = (objectsByBucket[bucket] ?? []).filter((o) => o.name.startsWith(prefix));
      return Readable.from(matched);
    }
  };
}

// Records every prefix the sweep asked to delete.
function recordingStorage(): OrphanSweepStorage & { removed: string[] } {
  const removed: string[] = [];
  return {
    removed,
    async removeObjectsUnderPrefix(prefix: string) {
      removed.push(prefix);
    }
  };
}

function noActiveJobs(): Pick<
  import('../src/data/job-repo.js').JobRepository,
  'findActiveByAssetId'
> {
  return { async findActiveByAssetId() { return [] as Job[]; } };
}

type Harness = {
  deps: SweepOrphanedOutputDeps;
  packagedStore: OrphanSweepStorage & { removed: string[] };
  transcodeStore: OrphanSweepStorage & { removed: string[] };
};

function harness(
  assets: Asset[],
  objects: Record<string, StoredObject[]>,
  overrides: Partial<SweepOrphanedOutputDeps> = {}
): Harness {
  const packagedStore = recordingStorage();
  const transcodeStore = recordingStorage();
  const lister = fakeLister(objects);
  return {
    packagedStore,
    transcodeStore,
    deps: {
      assets: fakeAssets(assets),
      jobs: noActiveJobs(),
      listerForBucket: () => lister,
      storageForBucket: (bucket: string) =>
        bucket === PACKAGED_BUCKET ? packagedStore : transcodeStore,
      transcodeOutputBucket: TRANSCODE_BUCKET,
      packagedOutputBucket: PACKAGED_BUCKET,
      now: () => NOW,
      ...overrides
    }
  };
}

// An asset packaged twice and encoded twice: generation `job-2` is live (named by
// both `packagedOutput.prefix` and the `manifestUrls` target, and the home of the
// current renditions), generation `job-1` is the orphan an earlier re-run left.
const LIVE = 'job-2';
const ORPHAN = 'job-1';

function reRunAsset(id = 'asset-1'): Asset {
  return asset({
    id,
    packagedOutput: {
      bucket: PACKAGED_BUCKET,
      prefix: `${id}/${LIVE}/`,
      masterHlsKey: `${id}/${LIVE}/index.m3u8`,
      masterDashKey: `${id}/${LIVE}/manifest.mpd`
    },
    manifestUrls: {
      hls: `https://cdn.example/openvideocore-packaged/${id}/${LIVE}/index.m3u8`,
      dash: `https://cdn.example/openvideocore-packaged/${id}/${LIVE}/manifest.mpd`
    },
    renditions: [
      {
        id: 'r1',
        label: '1080p',
        width: 1920,
        height: 1080,
        objectKey: `${transcodeOutputPrefix(id, LIVE)}/1080.mp4`
      },
      {
        id: 'r2',
        label: '720p',
        width: 1280,
        height: 720,
        objectKey: `${transcodeOutputPrefix(id, LIVE)}/720.mp4`
      }
    ]
  });
}

function reRunObjects(id = 'asset-1'): Record<string, StoredObject[]> {
  return {
    [PACKAGED_BUCKET]: [
      { name: `${id}/${ORPHAN}/index.m3u8`, size: 100, lastModified: OLD },
      { name: `${id}/${ORPHAN}/seg-1.m4s`, size: 900, lastModified: OLD },
      { name: `${id}/${LIVE}/index.m3u8`, size: 100, lastModified: OLD },
      { name: `${id}/${LIVE}/seg-1.m4s`, size: 900, lastModified: OLD }
    ],
    [TRANSCODE_BUCKET]: [
      { name: `${transcodeOutputPrefix(id, ORPHAN)}/1080.mp4`, size: 2000, lastModified: OLD },
      { name: `${transcodeOutputPrefix(id, LIVE)}/1080.mp4`, size: 2000, lastModified: OLD },
      { name: `${transcodeOutputPrefix(id, LIVE)}/720.mp4`, size: 1000, lastModified: OLD }
    ]
  };
}

describe('orphaned output sweep (issue #1243)', () => {
  describe('dry run is the default', () => {
    it('reports both orphaned generations and deletes nothing when `apply` is not set', async () => {
      const { deps, packagedStore, transcodeStore } = harness(
        [reRunAsset()],
        reRunObjects()
      );

      const summary = await sweepOrphanedOutput(deps);

      expect(summary.dryRun).toBe(true);
      expect(summary.scanned).toBe(1);
      expect(summary.prefixesDeleted).toBe(0);
      expect(summary.objectsDeleted).toBe(0);
      expect(summary.bytesReclaimed).toBe(0);
      // Nothing was asked to delete anything.
      expect(packagedStore.removed).toEqual([]);
      expect(transcodeStore.removed).toEqual([]);
      // But the orphans ARE reported, with the live generation that proves them dead.
      expect(summary.candidates.map((c) => c.prefix).sort()).toEqual([
        `asset-1/${ORPHAN}/`,
        `${transcodeOutputPrefix('asset-1', ORPHAN)}/`
      ]);
      expect(summary.candidates.every((c) => c.deleted === false)).toBe(true);
      const packagedCandidate = summary.candidates.find((c) => c.kind === 'packaged');
      expect(packagedCandidate).toMatchObject({
        assetId: 'asset-1',
        bucket: PACKAGED_BUCKET,
        prefix: `asset-1/${ORPHAN}/`,
        objectCount: 2,
        totalBytes: 1000,
        liveGeneration: `asset-1/${LIVE}/`
      });
    });

    it('still previews when `apply` is any non-true value (a forgotten/mistyped flag fails safe)', async () => {
      for (const apply of [undefined, false, 'true' as unknown as boolean, 1 as unknown as boolean]) {
        const { deps, packagedStore, transcodeStore } = harness(
          [reRunAsset()],
          reRunObjects(),
          { apply }
        );
        const summary = await sweepOrphanedOutput(deps);
        expect(summary.dryRun).toBe(true);
        expect(summary.prefixesDeleted).toBe(0);
        expect(packagedStore.removed).toEqual([]);
        expect(transcodeStore.removed).toEqual([]);
      }
    });
  });

  describe('apply: true deletes only the orphaned generations', () => {
    it('removes each orphan prefix and leaves the live generation alone', async () => {
      const { deps, packagedStore, transcodeStore } = harness(
        [reRunAsset()],
        reRunObjects(),
        { apply: true }
      );

      const summary = await sweepOrphanedOutput(deps);

      expect(summary.dryRun).toBe(false);
      expect(packagedStore.removed).toEqual([`asset-1/${ORPHAN}/`]);
      expect(transcodeStore.removed).toEqual([`${transcodeOutputPrefix('asset-1', ORPHAN)}/`]);
      // The live generation's prefix was never a delete target.
      expect(packagedStore.removed).not.toContain(`asset-1/${LIVE}/`);
      expect(transcodeStore.removed).not.toContain(
        `${transcodeOutputPrefix('asset-1', LIVE)}/`
      );
      // Nor was the asset root ever targeted.
      expect(packagedStore.removed).not.toContain('asset-1/');
      expect(transcodeStore.removed).not.toContain('transcode/asset-1/');
      expect(summary.prefixesDeleted).toBe(2);
      expect(summary.objectsDeleted).toBe(3); // 2 packaged + 1 rendition object
      expect(summary.bytesReclaimed).toBe(3000);
      expect(summary.candidates.every((c) => c.deleted)).toBe(true);
      expect(summary.failed).toEqual([]);
    });

    it('records a delete failure and keeps sweeping', async () => {
      const { deps } = harness([reRunAsset()], reRunObjects(), {
        apply: true,
        storageForBucket: (bucket: string) => ({
          async removeObjectsUnderPrefix() {
            throw new Error(`boom in ${bucket}`);
          }
        })
      });

      const summary = await sweepOrphanedOutput(deps);

      expect(summary.prefixesDeleted).toBe(0);
      expect(summary.failed).toHaveLength(2);
      expect(summary.failed[0]?.error).toContain('boom in');
      expect(summary.candidates.every((c) => c.deleted === false)).toBe(true);
    });
  });

  describe('never touches the live renditions or the manifestUrls target', () => {
    it('sweeps nothing when the only generation present is the live one', async () => {
      const id = 'asset-only-live';
      const live = reRunAsset(id);
      const { deps } = harness(
        [live],
        {
          [PACKAGED_BUCKET]: [
            { name: `${id}/${LIVE}/index.m3u8`, size: 10, lastModified: OLD }
          ],
          [TRANSCODE_BUCKET]: [
            { name: `${transcodeOutputPrefix(id, LIVE)}/1080.mp4`, size: 10, lastModified: OLD }
          ]
        },
        { apply: true }
      );

      const summary = await sweepOrphanedOutput(deps);

      expect(summary.candidates).toEqual([]);
      expect(summary.prefixesDeleted).toBe(0);
    });

    it('skips the packaged family when manifestUrls cannot be attributed to a generation', async () => {
      // A legacy FLAT manifest URL (`manifestUrlsFor`: `/packaged/<assetId>/index.m3u8`)
      // and no persisted `packagedOutput`: the live generation is unknown, so no
      // sibling may be deleted.
      const id = 'asset-flat';
      const flat = asset({
        id,
        manifestUrls: { hls: `/openvideocore-packaged/packaged/${id}/index.m3u8` }
      });
      const { deps, packagedStore } = harness(
        [flat],
        {
          [PACKAGED_BUCKET]: [
            { name: `${id}/job-a/index.m3u8`, size: 10, lastModified: OLD },
            { name: `${id}/job-b/index.m3u8`, size: 10, lastModified: OLD }
          ]
        },
        { apply: true }
      );

      const summary = await sweepOrphanedOutput(deps);

      expect(summary.candidates).toEqual([]);
      expect(packagedStore.removed).toEqual([]);
      expect(
        summary.skipped.filter((s) => s.kind === 'packaged' && s.reason === 'no-live-generation')
      ).toHaveLength(1);
    });

    it('skips the packaged family when packagedOutput and manifestUrls name different generations', async () => {
      const id = 'asset-disagree';
      const disagreeing = asset({
        id,
        packagedOutput: { bucket: PACKAGED_BUCKET, prefix: `${id}/job-b/` },
        manifestUrls: { hls: `https://cdn.example/pkg/${id}/job-a/index.m3u8` }
      });
      const { deps, packagedStore } = harness(
        [disagreeing],
        {
          [PACKAGED_BUCKET]: [
            { name: `${id}/job-a/index.m3u8`, size: 10, lastModified: OLD },
            { name: `${id}/job-b/index.m3u8`, size: 10, lastModified: OLD },
            { name: `${id}/job-c/index.m3u8`, size: 10, lastModified: OLD }
          ]
        },
        { apply: true }
      );

      const summary = await sweepOrphanedOutput(deps);

      // Not even `job-c` — which neither field names — is deleted: while the two
      // live candidates disagree the sweep refuses to adjudicate the asset at all.
      expect(summary.candidates).toEqual([]);
      expect(packagedStore.removed).toEqual([]);
      expect(summary.skipped).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            assetId: id,
            kind: 'packaged',
            reason: 'no-live-generation',
            detail: 'packagedOutput/manifestUrls disagree'
          })
        ])
      );
    });

    it('keeps the stale-marked asset\'s previous package, because manifestUrls still point at it', async () => {
      // #1290: a re-encode with no packaging step rewrites `renditions` only, so
      // `manifestUrls` keep describing the PREVIOUS generation and
      // `packagedOutputStale` is set. That previous package is still playable and
      // must survive; the superseded TRANSCODE generation is the orphan.
      const id = 'asset-stale';
      const stale = asset({
        id,
        packagedOutputStale: true,
        packagedOutput: { bucket: PACKAGED_BUCKET, prefix: `${id}/pkg-1/` },
        manifestUrls: { hls: `https://cdn.example/pkg/${id}/pkg-1/index.m3u8` },
        renditions: [
          {
            id: 'r1',
            label: '1080p',
            width: 1920,
            height: 1080,
            objectKey: `${transcodeOutputPrefix(id, 'enc-2')}/1080.mp4`
          }
        ]
      });
      const { deps, packagedStore, transcodeStore } = harness(
        [stale],
        {
          [PACKAGED_BUCKET]: [
            { name: `${id}/pkg-1/index.m3u8`, size: 10, lastModified: OLD }
          ],
          [TRANSCODE_BUCKET]: [
            { name: `${transcodeOutputPrefix(id, 'enc-1')}/1080.mp4`, size: 50, lastModified: OLD },
            { name: `${transcodeOutputPrefix(id, 'enc-2')}/1080.mp4`, size: 50, lastModified: OLD }
          ]
        },
        { apply: true }
      );

      const summary = await sweepOrphanedOutput(deps);

      expect(packagedStore.removed).toEqual([]);
      expect(transcodeStore.removed).toEqual([`${transcodeOutputPrefix(id, 'enc-1')}/`]);
    });

    it('skips the rendition family when the asset has no current renditions', async () => {
      const id = 'asset-no-renditions';
      const { deps, transcodeStore } = harness(
        [asset({ id })],
        {
          [TRANSCODE_BUCKET]: [
            { name: `${transcodeOutputPrefix(id, 'enc-1')}/1080.mp4`, size: 10, lastModified: OLD }
          ]
        },
        { apply: true }
      );

      const summary = await sweepOrphanedOutput(deps);

      expect(transcodeStore.removed).toEqual([]);
      expect(
        summary.skipped.filter((s) => s.kind === 'rendition' && s.reason === 'no-live-generation')
      ).toHaveLength(1);
    });

    it('skips the rendition family when the current renditions span several generations', async () => {
      const id = 'asset-spanning';
      const spanning = asset({
        id,
        renditions: [
          {
            id: 'r1',
            label: '1080p',
            width: 1920,
            height: 1080,
            objectKey: `${transcodeOutputPrefix(id, 'enc-1')}/1080.mp4`
          },
          {
            id: 'r2',
            label: '720p',
            width: 1280,
            height: 720,
            objectKey: `${transcodeOutputPrefix(id, 'enc-2')}/720.mp4`
          }
        ]
      });
      const { deps, transcodeStore } = harness(
        [spanning],
        {
          [TRANSCODE_BUCKET]: [
            { name: `${transcodeOutputPrefix(id, 'enc-1')}/1080.mp4`, size: 10, lastModified: OLD },
            { name: `${transcodeOutputPrefix(id, 'enc-2')}/720.mp4`, size: 10, lastModified: OLD },
            { name: `${transcodeOutputPrefix(id, 'enc-0')}/720.mp4`, size: 10, lastModified: OLD }
          ]
        },
        { apply: true }
      );

      const summary = await sweepOrphanedOutput(deps);

      expect(transcodeStore.removed).toEqual([]);
      expect(summary.skipped).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'rendition',
            reason: 'no-live-generation',
            detail: 'renditions span multiple generations'
          })
        ])
      );
    });

    it('never deletes objects sitting directly under the asset prefix (flat legacy layout)', async () => {
      const id = 'asset-mixed';
      const mixed = reRunAsset(id);
      const { deps, packagedStore } = harness(
        [mixed],
        {
          [PACKAGED_BUCKET]: [
            // A flat legacy object with no generation segment.
            { name: `${id}/index.m3u8`, size: 10, lastModified: OLD },
            { name: `${id}/${LIVE}/index.m3u8`, size: 10, lastModified: OLD }
          ]
        },
        { apply: true }
      );

      const summary = await sweepOrphanedOutput(deps);

      expect(packagedStore.removed).toEqual([]);
      expect(summary.candidates.filter((c) => c.kind === 'packaged')).toEqual([]);
    });

    it('does not mistake another asset whose id shares a prefix for a generation', async () => {
      // `listObjectsV2` is prefix-matched, and `asset-1` is a prefix of
      // `asset-10`. Attribution is per path SEGMENT, so `asset-10/...` keys must
      // not be read as generations of `asset-1`.
      const { deps, packagedStore } = harness(
        [reRunAsset('asset-1')],
        {
          [PACKAGED_BUCKET]: [
            { name: `asset-1/${LIVE}/index.m3u8`, size: 10, lastModified: OLD },
            { name: `asset-10/${ORPHAN}/index.m3u8`, size: 10, lastModified: OLD }
          ]
        },
        { apply: true }
      );

      const summary = await sweepOrphanedOutput(deps);

      expect(packagedStore.removed).toEqual([]);
      expect(summary.candidates.filter((c) => c.kind === 'packaged')).toEqual([]);
    });

    it('skips a relocated packaged output whose live bucket is a different one', async () => {
      const id = 'asset-relocated';
      const relocated = asset({
        id,
        packagedOutput: { bucket: 'customer-override-bucket', prefix: `${id}/job-x/` },
        manifestUrls: { hls: `https://cdn.example/customer-override-bucket/${id}/job-x/index.m3u8` }
      });
      const { deps, packagedStore } = harness(
        [relocated],
        {
          [PACKAGED_BUCKET]: [
            { name: `${id}/job-w/index.m3u8`, size: 10, lastModified: OLD }
          ]
        },
        { apply: true }
      );

      const summary = await sweepOrphanedOutput(deps);

      expect(packagedStore.removed).toEqual([]);
      expect(summary.skipped).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'packaged',
            reason: 'foreign-bucket',
            detail: 'customer-override-bucket'
          })
        ])
      );
    });

    it('skips the asset entirely while any job is active', async () => {
      const { deps, packagedStore, transcodeStore } = harness(
        [reRunAsset()],
        reRunObjects(),
        {
          apply: true,
          jobs: {
            async findActiveByAssetId() {
              return [{ id: 'job-running' } as unknown as Job];
            }
          }
        }
      );

      const summary = await sweepOrphanedOutput(deps);

      expect(summary.candidates).toEqual([]);
      expect(packagedStore.removed).toEqual([]);
      expect(transcodeStore.removed).toEqual([]);
      expect(summary.skipped.filter((s) => s.reason === 'active-job')).toHaveLength(2);
    });

    it('skips a candidate whose newest object is younger than the age guard', async () => {
      const id = 'asset-recent';
      const recent = reRunAsset(id);
      const { deps, packagedStore } = harness(
        [recent],
        {
          [PACKAGED_BUCKET]: [
            // Orphan generation written an hour ago — inside the default window.
            {
              name: `${id}/${ORPHAN}/index.m3u8`,
              size: 10,
              lastModified: new Date(NOW - 60 * 60 * 1000)
            },
            { name: `${id}/${LIVE}/index.m3u8`, size: 10, lastModified: OLD }
          ]
        },
        { apply: true }
      );

      const summary = await sweepOrphanedOutput(deps);

      expect(packagedStore.removed).toEqual([]);
      expect(summary.skipped).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            assetId: id,
            kind: 'packaged',
            reason: 'too-recent',
            prefix: `${id}/${ORPHAN}/`
          })
        ])
      );
      // DEFAULT_MIN_ORPHAN_AGE_MS is the window that made it too recent.
      expect(NOW - (NOW - 60 * 60 * 1000)).toBeLessThan(DEFAULT_MIN_ORPHAN_AGE_MS);
    });

    it('skips the family when the live generation is absent from the listing', async () => {
      // The record names `job-2` but the bucket holds only `job-1`: the record and
      // the store disagree about reality, so no sibling is deleted on its word.
      const id = 'asset-missing-live';
      const { deps, packagedStore } = harness(
        [reRunAsset(id)],
        {
          [PACKAGED_BUCKET]: [
            { name: `${id}/${ORPHAN}/index.m3u8`, size: 10, lastModified: OLD }
          ]
        },
        { apply: true }
      );

      const summary = await sweepOrphanedOutput(deps);

      expect(packagedStore.removed).toEqual([]);
      expect(summary.skipped).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'packaged',
            reason: 'no-live-generation',
            detail: 'live generation absent from the listing'
          })
        ])
      );
    });

    it('leaves the asset untouched when the listing errors', async () => {
      const { deps, packagedStore } = harness([reRunAsset()], reRunObjects(), {
        apply: true,
        listerForBucket: () => ({
          listObjectsV2() {
            const stream = new Readable({ read() {} });
            process.nextTick(() => stream.emit('error', new Error('list exploded')));
            return stream;
          }
        })
      });

      const summary = await sweepOrphanedOutput(deps);

      expect(packagedStore.removed).toEqual([]);
      expect(summary.candidates).toEqual([]);
      expect(summary.skipped.filter((s) => s.reason === 'list-failed')).toHaveLength(2);
    });

    it('skips when object storage is not configured for the bucket', async () => {
      const { deps } = harness([reRunAsset()], reRunObjects(), {
        apply: true,
        listerForBucket: () => undefined
      });

      const summary = await sweepOrphanedOutput(deps);

      expect(summary.candidates).toEqual([]);
      expect(summary.skipped.filter((s) => s.reason === 'no-storage')).toHaveLength(2);
    });
  });

  describe('enumeration', () => {
    it('sweeps a single asset when `assetId` is given', async () => {
      const { deps, packagedStore } = harness(
        [reRunAsset('asset-1'), reRunAsset('asset-2')],
        { ...reRunObjects('asset-1'), ...reRunObjects('asset-2') },
        { apply: true, assetId: 'asset-2' }
      );

      const summary = await sweepOrphanedOutput(deps);

      expect(summary.scanned).toBe(1);
      expect(packagedStore.removed).toEqual([`asset-2/${ORPHAN}/`]);
    });

    it('reports a clean run for an asset with no stored output at all', async () => {
      const { deps } = harness([reRunAsset()], {}, { apply: true });

      const summary = await sweepOrphanedOutput(deps);

      expect(summary.candidates).toEqual([]);
      expect(summary.prefixesDeleted).toBe(0);
      expect(summary.failed).toEqual([]);
    });
  });
});
