// Tests for the timeline strip job (issue #1391).
//
// The two the issue names explicitly:
//   1. THE JOB RECORD SHOWS ONE DECODE. However many tiers and sheets the ladder
//      produces, `sourceDecodePasses` on the record is 1 and the extractor's
//      source-reading entry point is called exactly once — including for the
//      one-hour / 25 fps case from #1385's acceptance criteria.
//   2. THE FLAG-OFF PATH IS A NO-OP. With `STRIP_JOBS_ENABLED` unset (or set to
//      anything other than 'true') runStripJob creates no job record, presigns
//      nothing, writes no object and dispatches no extraction.
//
// Everything here is purely additive; no existing test file is touched.
//
// CONTRACT SOURCES exercised (CLAUDE.md rule 7):
//   - src/data/job-repo.ts — `JOB_TYPES` (incl. 'strip'), `InMemoryJobRepository`
//     (the real in-memory backend, not a hand-rolled fake, so the record under
//     assertion is the one `applyJobPatch` actually produces) and
//     `Job.sourceDecodePasses`.
//   - src/pipeline/strip-ladder.ts — `planStripLadder`, `stripSourceFrames`,
//     `stripSheetObjectKey`, `stripManifestObjectKey` (#1390).
//   - src/data/storage.ts — the `WorkspaceStorage` method shapes the fake
//     storage mimics: `presignedGet`, `statObject` (undefined when absent),
//     `putStream`, `removeObject`.
//   - The ffmpeg-s3 job/command constraints asserted in the command-line block
//     are cited at the top of osc-strip-extract.ts (live catalog entry fetched
//     2026-12-13 + docs/contracts/eyevinn-ffmpeg-s3-job-and-logs.json).

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Readable } from 'node:stream';
import { InMemoryJobRepository, JOB_TYPES } from '../data/job-repo.js';
import {
  planStripLadder,
  stripManifestObjectKey,
  stripSheetObjectKey,
  stripSourceFrames,
  type StripManifest
} from './strip-ladder.js';
import {
  STRIP_JOBS_ENABLED_ENV,
  planStripExtraction,
  runStripJob,
  stripFramePackObjectKey,
  stripJobsEnabled,
  type StripExtractor,
  type StripFramePackTarget,
  type StripJobStorage,
  type StripSheetTarget
} from './strip-job.js';
import {
  makeOscStripExtractor,
  stripFramePackCmdLine,
  stripJobName,
  stripSelectExpression,
  stripSheetCmdLine,
  type OscStripJobApi
} from './osc-strip-extract.js';

// --- fakes ----------------------------------------------------------------

type Call = { kind: 'pack'; sourceUrl: string; pack: StripFramePackTarget } | {
  kind: 'sheet';
  packObjectKey: string;
  sheet: StripSheetTarget;
};

function makeStorage(opts: { missingKeys?: Set<string> } = {}) {
  const objects = new Map<string, number>();
  const removed: string[] = [];
  const presigned: string[] = [];
  const puts = new Map<string, string>();
  const storage: StripJobStorage = {
    async presignedGet(objectKey) {
      presigned.push(objectKey);
      return `https://storage.invalid/${objectKey}?X-Amz-Signature=abc`;
    },
    async statObject(objectKey) {
      const size = objects.get(objectKey);
      if (size === undefined) return undefined;
      return { size, etag: 'etag' };
    },
    async putStream(objectKey, source) {
      const chunks: Buffer[] = [];
      for await (const chunk of source) chunks.push(Buffer.from(chunk as Buffer));
      const body = Buffer.concat(chunks);
      puts.set(objectKey, body.toString('utf8'));
      objects.set(objectKey, body.byteLength);
      return { etag: 'etag', bytesTransferred: body.byteLength };
    },
    async removeObject(objectKey) {
      removed.push(objectKey);
      objects.delete(objectKey);
    }
  };
  return { storage, objects, removed, presigned, puts, missingKeys: opts.missingKeys };
}

// An extractor that "writes" whatever it is asked for, so the orchestrator's
// statObject verification passes — except for keys named in `missing`.
function makeExtractor(
  objects: Map<string, number>,
  opts: { missing?: Set<string>; throwOn?: Set<string> } = {}
) {
  const calls: Call[] = [];
  const extractor: StripExtractor = {
    async extractFramePack(sourceUrl, pack) {
      calls.push({ kind: 'pack', sourceUrl, pack });
      if (opts.throwOn?.has(pack.objectKey)) throw new Error('pack job failed');
      if (!opts.missing?.has(pack.objectKey)) objects.set(pack.objectKey, 4096);
    },
    async tileSheet(packObjectKey, sheet) {
      calls.push({ kind: 'sheet', packObjectKey, sheet });
      if (opts.throwOn?.has(sheet.objectKey)) throw new Error('sheet job failed');
      if (!opts.missing?.has(sheet.objectKey)) objects.set(sheet.objectKey, 2048);
    }
  };
  return { extractor, calls };
}

// --- flag ------------------------------------------------------------------

describe('STRIP_JOBS_ENABLED', () => {
  const original = process.env[STRIP_JOBS_ENABLED_ENV];
  afterEach(() => {
    if (original === undefined) delete process.env[STRIP_JOBS_ENABLED_ENV];
    else process.env[STRIP_JOBS_ENABLED_ENV] = original;
  });

  it('defaults to OFF when the env var is unset', () => {
    delete process.env[STRIP_JOBS_ENABLED_ENV];
    expect(stripJobsEnabled()).toBe(false);
  });

  it('is on only for the exact string "true"', () => {
    for (const value of ['false', 'TRUE', '1', 'yes', 'on', '']) {
      process.env[STRIP_JOBS_ENABLED_ENV] = value;
      expect(stripJobsEnabled()).toBe(false);
    }
    process.env[STRIP_JOBS_ENABLED_ENV] = 'true';
    expect(stripJobsEnabled()).toBe(true);
  });
});

describe('runStripJob with the flag off', () => {
  const original = process.env[STRIP_JOBS_ENABLED_ENV];
  beforeEach(() => {
    delete process.env[STRIP_JOBS_ENABLED_ENV];
  });
  afterEach(() => {
    if (original === undefined) delete process.env[STRIP_JOBS_ENABLED_ENV];
    else process.env[STRIP_JOBS_ENABLED_ENV] = original;
  });

  it('is a complete no-op: no job record, no presign, no object, no extraction', async () => {
    const jobs = new InMemoryJobRepository();
    const { storage, objects, removed, presigned, puts } = makeStorage();
    const { extractor, calls } = makeExtractor(objects);

    const result = await runStripJob(
      { assetId: 'asset-1', objectKey: 'sources/asset-1/video.mp4', frameRate: 25, frameCount: 1000 },
      { jobs, storage, extractor }
    );

    expect(result).toEqual({ ran: false, reason: 'disabled' });
    expect((await jobs.list()).total).toBe(0);
    expect(calls).toHaveLength(0);
    expect(presigned).toHaveLength(0);
    expect(puts.size).toBe(0);
    expect(removed).toHaveLength(0);
    expect(objects.size).toBe(0);
  });

  it('is a no-op for every non-"true" value of the flag', async () => {
    for (const value of ['false', 'TRUE', '0']) {
      process.env[STRIP_JOBS_ENABLED_ENV] = value;
      const jobs = new InMemoryJobRepository();
      const { storage, objects } = makeStorage();
      const { extractor, calls } = makeExtractor(objects);
      const result = await runStripJob(
        { assetId: 'a', objectKey: 'k.mp4', frameRate: 25, frameCount: 500 },
        { jobs, storage, extractor }
      );
      expect(result.ran).toBe(false);
      expect((await jobs.list()).total).toBe(0);
      expect(calls).toHaveLength(0);
    }
  });

  it('does not even validate its inputs when disabled (nothing throws)', async () => {
    const jobs = new InMemoryJobRepository();
    const { storage, objects } = makeStorage();
    const { extractor } = makeExtractor(objects);
    // frameRate 0 would throw StripLadderError on the enabled path.
    await expect(
      runStripJob({ assetId: 'a', objectKey: 'k.mp4', frameRate: 0, frameCount: 10 }, { jobs, storage, extractor })
    ).resolves.toEqual({ ran: false, reason: 'disabled' });
  });
});

// --- the single decode pass -------------------------------------------------

describe('runStripJob records exactly one source decode', () => {
  it('decodes the source once and tiles every sheet from the frame pack', async () => {
    const jobs = new InMemoryJobRepository();
    const { storage, objects, removed, presigned, puts } = makeStorage();
    const { extractor, calls } = makeExtractor(objects);

    // 25 fps, 1000 frames: S0 = 13, so tier 0 has 77 tiles -> one sheet of
    // 10x10 is not enough; the default ladder yields several sheets across
    // three tiers. The point of the assertion is that the sheet count does not
    // change the decode count.
    const result = await runStripJob(
      { assetId: 'asset-1', objectKey: 'sources/asset-1/video.mp4', frameRate: 25, frameCount: 1000 },
      { jobs, storage, extractor, enabled: true }
    );

    expect(result.ran).toBe(true);
    if (!result.ran) return;
    expect(result.status).toBe('done');
    expect(result.sourceDecodePasses).toBe(1);

    // THE job record, read back from the repository.
    const record = await jobs.get(result.jobId);
    expect(record?.type).toBe('strip');
    expect(record?.status).toBe('done');
    expect(record?.sourceDecodePasses).toBe(1);
    expect(record?.assetId).toBe('asset-1');
    expect(record?.outputPrefix).toBe('thumbnails/asset-1/strip/');

    // Exactly one call that reads the SOURCE, and it is the pack extraction.
    const packCalls = calls.filter((c) => c.kind === 'pack');
    expect(packCalls).toHaveLength(1);
    expect(presigned).toEqual(['sources/asset-1/video.mp4']);

    // Every other call reads the PACK, never the source.
    const sheetCalls = calls.filter((c) => c.kind === 'sheet');
    expect(sheetCalls.length).toBeGreaterThan(1);
    for (const call of sheetCalls) {
      if (call.kind !== 'sheet') continue;
      expect(call.packObjectKey).toBe(stripFramePackObjectKey('asset-1'));
    }

    // One tiling job per planned sheet, no more.
    const plannedSheets = result.manifest.tiers.flatMap((t) => t.sheets);
    expect(sheetCalls).toHaveLength(plannedSheets.length);
    expect(result.storedSheetKeys).toHaveLength(plannedSheets.length);
    expect(result.missingSheetKeys).toEqual([]);

    // The manifest is published and is byte-for-byte the planner's output.
    expect(result.manifestObjectKey).toBe(stripManifestObjectKey('asset-1'));
    const written = puts.get(stripManifestObjectKey('asset-1'));
    expect(written).toBeDefined();
    expect(JSON.parse(written as string)).toEqual(
      JSON.parse(JSON.stringify(planStripLadder({ assetId: 'asset-1', frameRate: 25, frameCount: 1000 })))
    );

    // The intermediate pack is cleaned up.
    expect(removed).toContain(stripFramePackObjectKey('asset-1'));
  });

  it('still shows one decode for a one-hour 25 fps asset across all three tiers', async () => {
    const jobs = new InMemoryJobRepository();
    const { storage, objects } = makeStorage();
    const { extractor, calls } = makeExtractor(objects);

    const frameCount = 25 * 3600; // one hour at 25 fps
    const result = await runStripJob(
      { assetId: 'hour', objectKey: 'sources/hour/video.mp4', frameRate: 25, frameCount },
      { jobs, storage, extractor, enabled: true }
    );

    expect(result.ran).toBe(true);
    if (!result.ran) return;
    expect(result.sourceDecodePasses).toBe(1);
    expect(calls.filter((c) => c.kind === 'pack')).toHaveLength(1);
    expect((await jobs.get(result.jobId))?.sourceDecodePasses).toBe(1);

    // The decode pass is asked for the UNION of all tiers' frames, which (by the
    // nesting invariant) is exactly tier 0's frame list.
    const union = stripSourceFrames(result.manifest);
    expect(union).toHaveLength(result.manifest.tiers[0]!.tileCount);
    // ... and the coarse tiers really are subsets of it, so nothing needs a
    // second pass.
    const unionSet = new Set(union);
    for (const tier of result.manifest.tiers) {
      for (const tile of tier.tiles) expect(unionSet.has(tile.frame)).toBe(true);
    }
  });

  it('keeps sourceDecodePasses at 1 when tiling fails, and writes no manifest', async () => {
    const jobs = new InMemoryJobRepository();
    const { storage, objects, puts } = makeStorage();
    // 3000 frames at 25 fps -> S0 = 13, tier 0 has 231 tiles over three 10x10
    // sheets, so there is a second sheet to fail.
    const manifest = planStripLadder({ assetId: 'asset-2', frameRate: 25, frameCount: 3000 });
    const doomed = manifest.tiers[0]!.sheets[1]!.objectKey;
    const { extractor } = makeExtractor(objects, { throwOn: new Set([doomed]) });

    const result = await runStripJob(
      { assetId: 'asset-2', objectKey: 'sources/asset-2/video.mp4', frameRate: 25, frameCount: 3000 },
      { jobs, storage, extractor, enabled: true }
    );

    expect(result.ran).toBe(true);
    if (!result.ran) return;
    expect(result.status).toBe('failed');
    expect(result.sourceDecodePasses).toBe(1);
    expect(result.missingSheetKeys).toEqual([doomed]);
    // No manifest is published for an incomplete strip (the #332 rule).
    expect(result.manifestObjectKey).toBeUndefined();
    expect(puts.has(stripManifestObjectKey('asset-2'))).toBe(false);

    const record = await jobs.get(result.jobId);
    expect(record?.status).toBe('failed');
    expect(record?.sourceDecodePasses).toBe(1);
    expect(record?.error).toContain('no manifest written');
  });

  it('fails without a manifest when the decode pass writes no pack', async () => {
    const jobs = new InMemoryJobRepository();
    const { storage, objects, puts } = makeStorage();
    const { extractor, calls } = makeExtractor(objects, {
      missing: new Set([stripFramePackObjectKey('asset-3')])
    });

    const result = await runStripJob(
      { assetId: 'asset-3', objectKey: 'sources/asset-3/video.mp4', frameRate: 25, frameCount: 1000 },
      { jobs, storage, extractor, enabled: true }
    );

    expect(result.ran).toBe(true);
    if (!result.ran) return;
    expect(result.status).toBe('failed');
    expect(result.error).toContain('is missing');
    // No sheet job runs without a pack to read.
    expect(calls.filter((c) => c.kind === 'sheet')).toHaveLength(0);
    expect(puts.size).toBe(0);
  });

  it('settles failed with no decode when the asset has no frames', async () => {
    const jobs = new InMemoryJobRepository();
    const { storage, objects } = makeStorage();
    const { extractor, calls } = makeExtractor(objects);

    const result = await runStripJob(
      { assetId: 'empty', objectKey: 'sources/empty/video.mp4', frameRate: 25, frameCount: 0 },
      { jobs, storage, extractor, enabled: true }
    );

    expect(result.ran).toBe(true);
    if (!result.ran) return;
    expect(result.status).toBe('failed');
    expect(result.sourceDecodePasses).toBe(0);
    expect(calls).toHaveLength(0);
    expect((await jobs.get(result.jobId))?.sourceDecodePasses).toBe(0);
  });
});

// --- the pack/sheet plan ----------------------------------------------------

describe('planStripExtraction', () => {
  const manifest: StripManifest = planStripLadder({
    assetId: 'asset-1',
    frameRate: 25,
    frameCount: 1000
  });

  it('asks the decode pass for the base spacing, at tile size', () => {
    const { pack } = planStripExtraction(manifest);
    expect(pack.objectKey).toBe('thumbnails/asset-1/strip/pack.mkv');
    expect(pack.selectEveryFrames).toBe(manifest.baseSpacingFrames);
    expect(pack.tileWidth).toBe(manifest.tiers[0]!.tileWidth);
    expect(pack.tileHeight).toBe(manifest.tiers[0]!.tileHeight);
  });

  it('maps each tier to a stride through the pack, not to a second decode', () => {
    const { sheets } = planStripExtraction(manifest);
    for (const tier of manifest.tiers) {
      const tierSheets = sheets.filter((s) => s.tierIndex === tier.index);
      expect(tierSheets).toHaveLength(tier.sheets.length);
      for (const sheet of tierSheets) {
        expect(sheet.packStride).toBe(tier.multiplier);
        const tiles = tier.tiles.filter((t) => t.sheetIndex === sheet.sheetIndex);
        // Pack frame p holds source frame p * baseSpacingFrames, so tile i of
        // this tier is pack frame i * multiplier.
        expect(sheet.firstPackIndex).toBe(tiles[0]!.index * tier.multiplier);
        expect(sheet.lastPackIndex).toBe(tiles[tiles.length - 1]!.index * tier.multiplier);
        // And that pack frame really is the tile's source frame.
        expect(sheet.firstPackIndex * manifest.baseSpacingFrames).toBe(tiles[0]!.frame);
        expect(sheet.objectKey).toBe(
          stripSheetObjectKey('asset-1', tier.spacingFrames, sheet.sheetIndex)
        );
        expect(sheet.columns).toBe(tier.sheets[sheet.sheetIndex]!.columns);
        expect(sheet.rows).toBe(tier.sheets[sheet.sheetIndex]!.rows);
      }
    }
  });

  it('plans no sheets for an empty source', () => {
    const empty = planStripLadder({ assetId: 'a', frameRate: 25, frameCount: 0 });
    expect(planStripExtraction(empty).sheets).toEqual([]);
  });
});

// --- the ffmpeg command lines ----------------------------------------------

describe('strip ffmpeg command lines', () => {
  const manifest = planStripLadder({ assetId: 'asset-1', frameRate: 25, frameCount: 1000 });
  const { pack, sheets } = planStripExtraction(manifest);

  it('builds a single-input/single-output decode pass with no seek', () => {
    const cmd = stripFramePackCmdLine('https://src.invalid/v.mp4?sig=1', pack, 'bucket');
    // Exactly one input and one output, and the output is the LAST argument
    // that does not start with '-' (the service's output-detection rule).
    expect(cmd.match(/ -i /g)).toHaveLength(1);
    const args = cmd.split(' ');
    expect(args[args.length - 1]).toBe(`"s3://bucket/${pack.objectKey}"`);
    expect(cmd.match(/s3:\/\//g)).toHaveLength(1);
    // Frame-index selection, not seeking: #1385's whole point.
    expect(cmd).not.toContain('-ss ');
    expect(cmd).toContain(`select='not(mod(n,${manifest.baseSpacingFrames}))'`);
    // Commas inside the single-quoted expression are NOT backslash-escaped —
    // splitCmdLineArgs would eat the backslash (see osc-strip-extract.ts header).
    expect(cmd).not.toContain('\\,');
    // No space inside the -vf value.
    expect(/-vf "[^" ]+"/.test(cmd)).toBe(true);
    expect(cmd).toContain('-fps_mode passthrough');
  });

  it('tiles a sheet from the pack, with the sheet\'s own grid, one output', () => {
    const sheet = sheets[0]!;
    const cmd = stripSheetCmdLine(pack.objectKey, sheet, 'bucket');
    expect(cmd.match(/ -i /g)).toHaveLength(1);
    // The pack is the input (presigned by the job itself) and the sheet is the
    // single output: two s3:// arguments, output last.
    expect(cmd).toContain(`-i "s3://bucket/${pack.objectKey}"`);
    const args = cmd.split(' ');
    expect(args[args.length - 1]).toBe(`"s3://bucket/${sheet.objectKey}"`);
    expect(cmd).toContain(`tile=${sheet.columns}x${sheet.rows}`);
    expect(cmd).toContain('-frames:v 1');
    expect(cmd).toContain('-f image2');
    expect(cmd).not.toContain('\\,');
  });

  it('uses the short grid of a tier\'s last sheet', () => {
    const tier = manifest.tiers[0]!;
    const last = tier.sheets[tier.sheets.length - 1]!;
    const target = sheets.find((s) => s.tierIndex === 0 && s.sheetIndex === last.index)!;
    const cmd = stripSheetCmdLine(pack.objectKey, target, 'bucket');
    expect(cmd).toContain(`tile=${last.columns}x${last.rows}`);
  });

  it('drops the modulo term for a stride of 1 and keeps the window', () => {
    expect(stripSelectExpression(1, 0, 99)).toBe('between(n,0,99)');
    expect(stripSelectExpression(4, 400, 796)).toBe('not(mod(n,4))*between(n,400,796)');
  });

  it('produces job names the catalog name validator accepts', () => {
    // Live catalog: serviceInstanceOptions[name].regexValidator = "^\\w+$".
    for (const kind of ['pack', 'sheet'] as const) {
      const name = stripJobName(kind);
      expect(name).toMatch(/^[a-z0-9]+$/);
      expect(name.length).toBeLessThanOrEqual(40);
    }
  });
});

describe('job type registration', () => {
  it('exposes strip as a job type', () => {
    expect(JOB_TYPES).toContain('strip');
  });
});

// Guards the fake storage's own contract: putStream must receive a readable the
// orchestrator built, not a string (WorkspaceStorage.putStream, storage.ts:281).
describe('manifest serialisation', () => {
  it('writes the manifest as a stream of JSON bytes', async () => {
    const { storage, puts } = makeStorage();
    await storage.putStream('k.json', Readable.from(Buffer.from('{"a":1}')), { maxBytes: 10 });
    expect(puts.get('k.json')).toBe('{"a":1}');
  });
});

// --- the decode-pass COUNT is a measurement, not a constant -----------------
//
// `sourceDecodePasses` is what #1385 acceptance criterion 1 is read from, so a
// run that never got as far as asking the service to decode anything must report
// 0. The extractor reports dispatch through `StripFramePackHooks.onDispatched`
// (strip-job.ts) and the orchestrator counts from that signal only.
// Contract: src/data/job-repo.ts `Job.sourceDecodePasses` ("only ever 1 when a
// decode pass was actually dispatched").
describe('sourceDecodePasses only counts a dispatched decode', () => {
  it('records 0 when the extraction fails before dispatch', async () => {
    const jobs = new InMemoryJobRepository();
    const { storage, puts } = makeStorage();
    const calls: string[] = [];
    const extractor: StripExtractor = {
      // No onDispatched(): this is the credential / createJob failure shape —
      // the service was never asked to decode a frame.
      async extractFramePack() {
        calls.push('pack');
        throw new Error('service access token request failed with 401');
      },
      async tileSheet() {
        calls.push('sheet');
      }
    };

    const result = await runStripJob(
      {
        assetId: 'asset-nodispatch',
        objectKey: 'sources/asset-nodispatch/video.mp4',
        frameRate: 25,
        frameCount: 1000
      },
      { jobs, storage, extractor, enabled: true }
    );

    expect(result.ran).toBe(true);
    if (!result.ran) return;
    expect(result.status).toBe('failed');
    expect(result.sourceDecodePasses).toBe(0);
    expect((await jobs.get(result.jobId))?.sourceDecodePasses).toBe(0);
    expect(result.error).toContain('could not be dispatched');
    // Nothing was tiled, nothing was published.
    expect(calls).toEqual(['pack']);
    expect(puts.size).toBe(0);
    expect(result.manifestObjectKey).toBeUndefined();
  });

  it('records 1 when the extraction fails AFTER the decode was dispatched', async () => {
    const jobs = new InMemoryJobRepository();
    const { storage } = makeStorage();
    const extractor: StripExtractor = {
      async extractFramePack(_sourceUrl, _pack, hooks) {
        // Dispatched, then the job ended on a non-success terminal status: the
        // source decode DID happen (or was at least handed over), so it counts.
        hooks?.onDispatched?.();
        throw new Error('job ended with non-success status "Failed"');
      },
      async tileSheet() {}
    };

    const result = await runStripJob(
      {
        assetId: 'asset-dispatched',
        objectKey: 'sources/asset-dispatched/video.mp4',
        frameRate: 25,
        frameCount: 1000
      },
      { jobs, storage, extractor, enabled: true }
    );

    expect(result.ran).toBe(true);
    if (!result.ran) return;
    expect(result.status).toBe('failed');
    expect(result.sourceDecodePasses).toBe(1);
    expect((await jobs.get(result.jobId))?.sourceDecodePasses).toBe(1);
    expect(result.error).toContain('decode pass failed');
  });

  it('does not signal dispatch when the job cannot be created', async () => {
    const attempted: string[] = [];
    let dispatched = 0;
    const api = {
      context: { getServiceAccessToken: async () => 'sat' },
      createJob: async () => {
        attempted.push('createJob');
        throw new Error('403 from the job API');
      },
      getJob: async () => ({ status: 'Unknown' }),
      getLogsForInstance: async () => '',
      removeJob: async () => {},
      s3Endpoint: 'https://minio.invalid',
      s3AccessKey: 'key',
      s3SecretKey: 'secret',
      s3Bucket: 'bucket'
    } as unknown as OscStripJobApi;

    const extractor = makeOscStripExtractor(api);
    await expect(
      extractor.extractFramePack(
        'https://storage.invalid/src.mp4?sig=abc',
        {
          objectKey: 'thumbnails/a/strip/pack.mkv',
          selectEveryFrames: 13,
          tileWidth: 160,
          tileHeight: 90,
          quality: 2
        },
        {
          onDispatched: () => {
            dispatched += 1;
          }
        }
      )
    ).rejects.toThrow('403 from the job API');

    expect(attempted).toEqual(['createJob']);
    expect(dispatched).toBe(0);
  });
});
