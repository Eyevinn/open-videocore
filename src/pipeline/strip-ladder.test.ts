// Unit tests for the timeline strip ladder planner and manifest model
// (issue #1390, decomposed from #1385).
//
// What these lock down:
//   1. NESTING. Every frame of a coarse tier is also a frame of the next finer
//      tier, for the default ladder and for overrides. This is the property
//      that lets one decode pass serve all tiers with no frame extracted twice
//      (#1385 §2), and the invariant #1390 states explicitly.
//   2. FRAME-EXACT TIMECODES. Each tile's `timecodeSeconds` is exactly
//      `frame / frameRate`, including for fractional rates — so a consumer can
//      tell which frame it really got (#1385 §3).
//   3. THE ACCEPTANCE CASE. A one-hour 25 fps asset yields the expected tile
//      counts per tier.
//   4. EDGE CASES. Zero-frame, single-frame and shorter-than-a-tier sources,
//      fractional frame rates, and rejected ladders.
//
// Contract sources (CLAUDE.md rule 7) — the manifest field names asserted here
// come from the existing thumbnail read surface, read at `6b22be4`:
//   - `thumbnailsResultSchema` (src/routes/assets.ts:1310-1313) and
//     `thumbnailUrlSchema` (src/routes/assets.ts:1324-1337): `assetId`,
//     `index`, `objectKey`; signed `url`s are minted by the read route, so a
//     planned sheet carries a KEY and no `url` (asserted below).
//   - `ThumbnailSchema` (src/data/asset-document.ts:100-103):
//     `{ objectKey, timecodeSeconds? }` — hence `timecodeSeconds`, in seconds.
//   - `TechnicalMetadata.frameRate` (src/data/asset-repo.ts:384): fps as a
//     plain number, optional on the probe result.

import { describe, it, expect } from 'vitest';

import {
  DEFAULT_LADDER_MULTIPLIERS,
  DEFAULT_SHEET_COLUMNS,
  DEFAULT_SHEET_ROWS,
  DEFAULT_TILE_HEIGHT,
  DEFAULT_TILE_WIDTH,
  StripLadderError,
  baseSpacingFramesFor,
  normalizeLadderMultipliers,
  planStripLadder,
  stripManifestObjectKey,
  stripObjectKeyPrefix,
  stripSheetObjectKey,
  stripSourceFrames,
  tierFrames,
  type StripManifest
} from './strip-ladder.js';

const ASSET_ID = '01HQZX0000000000000000000A';

// One hour at 25 fps: 3600 * 25 frames.
const ONE_HOUR_25FPS_FRAMES = 90_000;

// Broadcast fractional rates, as a probe reports them.
const FPS_23_976 = 24_000 / 1001;
const FPS_29_97 = 30_000 / 1001;

function framesOfTier(manifest: StripManifest, tierIndex: number): number[] {
  return manifest.tiers[tierIndex]!.tiles.map((tile) => tile.frame);
}

describe('baseSpacingFramesFor', () => {
  it('is half a second of frames, rounded to a whole frame', () => {
    expect(baseSpacingFramesFor(25)).toBe(13);
    expect(baseSpacingFramesFor(50)).toBe(25);
    expect(baseSpacingFramesFor(24)).toBe(12);
    expect(baseSpacingFramesFor(30)).toBe(15);
  });

  it('rounds fractional frame rates to a whole number of frames', () => {
    expect(baseSpacingFramesFor(FPS_23_976)).toBe(12);
    expect(baseSpacingFramesFor(FPS_29_97)).toBe(15);
  });

  it('never drops below one frame for very low frame rates', () => {
    expect(baseSpacingFramesFor(1)).toBe(1);
    expect(baseSpacingFramesFor(0.5)).toBe(1);
    expect(baseSpacingFramesFor(0.01)).toBe(1);
  });
});

describe('normalizeLadderMultipliers', () => {
  it('accepts the default ladder', () => {
    expect(normalizeLadderMultipliers(DEFAULT_LADDER_MULTIPLIERS)).toEqual([1, 4, 20]);
  });

  it('accepts a single-tier ladder', () => {
    expect(normalizeLadderMultipliers([1])).toEqual([1]);
  });

  it('rejects an empty ladder', () => {
    expect(() => normalizeLadderMultipliers([])).toThrow(StripLadderError);
  });

  it('rejects a ladder whose multipliers do not strictly ascend', () => {
    expect(() => normalizeLadderMultipliers([4, 1])).toThrow(/strictly ascend/);
    expect(() => normalizeLadderMultipliers([2, 2])).toThrow(/strictly ascend/);
  });

  it('rejects a ladder that would break nesting', () => {
    // 5 is not an integer multiple of 3, so a 3*S0 tier and a 5*S0 tier would
    // only share every 15th frame.
    expect(() => normalizeLadderMultipliers([1, 3, 5])).toThrow(/integer multiple/);
  });

  it('rejects non-integer and non-positive multipliers', () => {
    expect(() => normalizeLadderMultipliers([1, 2.5])).toThrow(StripLadderError);
    expect(() => normalizeLadderMultipliers([0, 4])).toThrow(StripLadderError);
    expect(() => normalizeLadderMultipliers([-1])).toThrow(StripLadderError);
  });
});

describe('tierFrames', () => {
  it('starts at frame 0 and stays strictly below the frame count', () => {
    expect(tierFrames(10, 4)).toEqual([0, 4, 8]);
    expect(tierFrames(12, 4)).toEqual([0, 4, 8]);
    expect(tierFrames(13, 4)).toEqual([0, 4, 8, 12]);
  });

  it('yields no frames for an empty source', () => {
    expect(tierFrames(0, 13)).toEqual([]);
  });

  it('yields exactly frame 0 when the source is shorter than one spacing', () => {
    expect(tierFrames(1, 260)).toEqual([0]);
    expect(tierFrames(259, 260)).toEqual([0]);
  });
});

describe('planStripLadder — acceptance case (1 hour at 25 fps)', () => {
  const manifest = planStripLadder({
    assetId: ASSET_ID,
    frameRate: 25,
    frameCount: ONE_HOUR_25FPS_FRAMES
  });

  it('builds the default S0 / 4*S0 / 20*S0 ladder', () => {
    expect(manifest.baseSpacingFrames).toBe(13);
    expect(manifest.multipliers).toEqual([1, 4, 20]);
    expect(manifest.tiers.map((tier) => tier.spacingFrames)).toEqual([13, 52, 260]);
  });

  it('yields the expected tile count per tier', () => {
    // Frames are 0, S, 2S, ... <= 89_999, so the count is
    // floor(89_999 / spacing) + 1:
    //   13 -> 6_923 + 1 = 6_924   (13 * 6_923 = 89_999 exactly)
    //   52 -> 1_730 + 1 = 1_731
    //  260 ->   346 + 1 =   347
    expect(manifest.tiers.map((tier) => tier.tileCount)).toEqual([6_924, 1_731, 347]);
    expect(manifest.tiers.map((tier) => tier.tiles.length)).toEqual([6_924, 1_731, 347]);
  });

  it('packs each tier into 100-tile sheets with the last sheet short', () => {
    const [finest, mid, coarse] = manifest.tiers;
    expect(finest!.sheets).toHaveLength(70); // ceil(6_924 / 100)
    expect(mid!.sheets).toHaveLength(18); // ceil(1_731 / 100)
    expect(coarse!.sheets).toHaveLength(4); // ceil(347 / 100)

    expect(finest!.sheets[0]!.tileCount).toBe(100);
    expect(finest!.sheets.at(-1)!.tileCount).toBe(24); // 6_924 - 69 * 100
    expect(coarse!.sheets.at(-1)!.tileCount).toBe(47); // 347 - 3 * 100

    // Sheet tile counts sum back to the tier's tile count.
    for (const tier of manifest.tiers) {
      const summed = tier.sheets.reduce((total, sheet) => total + sheet.tileCount, 0);
      expect(summed).toBe(tier.tileCount);
    }
  });

  it('ends the finest tier on the last frame of the hour', () => {
    const finest = manifest.tiers[0]!;
    const lastTile = finest.tiles.at(-1)!;
    expect(lastTile.frame).toBe(89_999);
    expect(lastTile.frame).toBeLessThan(ONE_HOUR_25FPS_FRAMES);
    expect(lastTile.timecodeSeconds).toBe(89_999 / 25);
  });

  it('needs one decode pass over exactly the finest tier frames', () => {
    const sourceFrames = stripSourceFrames(manifest);
    expect(sourceFrames).toHaveLength(6_924);
    expect(sourceFrames).toEqual(framesOfTier(manifest, 0));
    // No duplicates: a set over all tiers is the same size.
    expect(new Set(sourceFrames).size).toBe(sourceFrames.length);
  });
});

describe('planStripLadder — nesting invariant', () => {
  const cases: Array<{ name: string; frameRate: number; frameCount: number }> = [
    { name: '1 h at 25 fps', frameRate: 25, frameCount: ONE_HOUR_25FPS_FRAMES },
    { name: '10 min at 50 fps', frameRate: 50, frameCount: 600 * 50 },
    { name: '90 s at 23.976 fps', frameRate: FPS_23_976, frameCount: 2158 },
    { name: '5 min at 29.97 fps', frameRate: FPS_29_97, frameCount: 8_991 },
    { name: '2 s at 25 fps', frameRate: 25, frameCount: 50 },
    { name: 'single frame at 25 fps', frameRate: 25, frameCount: 1 }
  ];

  for (const testCase of cases) {
    it(`makes every coarse-tier frame a member of the next finer tier (${testCase.name})`, () => {
      const manifest = planStripLadder({
        assetId: ASSET_ID,
        frameRate: testCase.frameRate,
        frameCount: testCase.frameCount
      });

      for (let tierIndex = 1; tierIndex < manifest.tiers.length; tierIndex += 1) {
        const finer = new Set(framesOfTier(manifest, tierIndex - 1));
        for (const frame of framesOfTier(manifest, tierIndex)) {
          expect(finer.has(frame)).toBe(true);
        }
      }
    });

    it(`keeps every coarse-tier frame a member of the FINEST tier (${testCase.name})`, () => {
      const manifest = planStripLadder({
        assetId: ASSET_ID,
        frameRate: testCase.frameRate,
        frameCount: testCase.frameCount
      });
      const finest = new Set(framesOfTier(manifest, 0));
      for (let tierIndex = 1; tierIndex < manifest.tiers.length; tierIndex += 1) {
        for (const frame of framesOfTier(manifest, tierIndex)) {
          expect(finest.has(frame)).toBe(true);
        }
      }
    });
  }

  it('nests a deep custom ladder too', () => {
    const manifest = planStripLadder({
      assetId: ASSET_ID,
      frameRate: 25,
      frameCount: ONE_HOUR_25FPS_FRAMES,
      multipliers: [1, 2, 4, 8, 40, 200]
    });
    expect(manifest.tiers.map((tier) => tier.spacingFrames)).toEqual([
      13, 26, 52, 104, 520, 2600
    ]);
    for (let tierIndex = 1; tierIndex < manifest.tiers.length; tierIndex += 1) {
      const finer = new Set(framesOfTier(manifest, tierIndex - 1));
      for (const frame of framesOfTier(manifest, tierIndex)) {
        expect(finer.has(frame)).toBe(true);
      }
    }
  });

  it('nests when the ladder starts coarser than S0', () => {
    const manifest = planStripLadder({
      assetId: ASSET_ID,
      frameRate: 25,
      frameCount: 1_000,
      multipliers: [2, 6, 12]
    });
    expect(manifest.tiers.map((tier) => tier.spacingFrames)).toEqual([26, 78, 156]);
    for (let tierIndex = 1; tierIndex < manifest.tiers.length; tierIndex += 1) {
      const finer = new Set(framesOfTier(manifest, tierIndex - 1));
      for (const frame of framesOfTier(manifest, tierIndex)) {
        expect(finer.has(frame)).toBe(true);
      }
    }
  });
});

describe('planStripLadder — frame-exact timecodes', () => {
  it('derives every tile timecode from its frame number', () => {
    const manifest = planStripLadder({
      assetId: ASSET_ID,
      frameRate: FPS_23_976,
      frameCount: 5_000
    });
    for (const tier of manifest.tiers) {
      for (const tile of tier.tiles) {
        expect(tile.timecodeSeconds).toBe(tile.frame / FPS_23_976);
      }
    }
  });

  it('does not snap a fractional-rate timecode to a rounded seconds grid', () => {
    const manifest = planStripLadder({
      assetId: ASSET_ID,
      frameRate: FPS_23_976,
      frameCount: 240
    });
    const finest = manifest.tiers[0]!;
    expect(finest.spacingFrames).toBe(12);
    // Frame 12 at 24000/1001 fps sits at 0.5005 s, NOT at 0.5 s. A seconds
    // grid would have asked for 0.5 s and got frame 11.
    expect(finest.tiles[1]!.frame).toBe(12);
    expect(finest.tiles[1]!.timecodeSeconds).toBeCloseTo(0.5005, 10);
    expect(finest.tiles[1]!.timecodeSeconds).not.toBe(0.5);
  });

  it('starts every tier at frame 0 / timecode 0', () => {
    const manifest = planStripLadder({
      assetId: ASSET_ID,
      frameRate: FPS_29_97,
      frameCount: 10_000
    });
    for (const tier of manifest.tiers) {
      expect(tier.tiles[0]!.frame).toBe(0);
      expect(tier.tiles[0]!.timecodeSeconds).toBe(0);
    }
  });

  it('spaces consecutive tiles by exactly the tier spacing in frames', () => {
    const manifest = planStripLadder({
      assetId: ASSET_ID,
      frameRate: 25,
      frameCount: 5_000
    });
    for (const tier of manifest.tiers) {
      for (let i = 1; i < tier.tiles.length; i += 1) {
        expect(tier.tiles[i]!.frame - tier.tiles[i - 1]!.frame).toBe(tier.spacingFrames);
      }
      expect(tier.spacingSeconds).toBe(tier.spacingFrames / 25);
    }
  });
});

describe('planStripLadder — tile addressing and sheet geometry', () => {
  const manifest = planStripLadder({
    assetId: ASSET_ID,
    frameRate: 25,
    frameCount: 13 * 250 // 250 tiles in the finest tier
  });

  it('indexes tiles 0..n-1 within each tier', () => {
    for (const tier of manifest.tiers) {
      expect(tier.tiles.map((tile) => tile.index)).toEqual(
        tier.tiles.map((_tile, index) => index)
      );
    }
  });

  it('maps tiles to sheet cells in row-major order', () => {
    const finest = manifest.tiers[0]!;
    expect(finest.tiles[0]).toMatchObject({ sheetIndex: 0, column: 0, row: 0 });
    expect(finest.tiles[9]).toMatchObject({ sheetIndex: 0, column: 9, row: 0 });
    expect(finest.tiles[10]).toMatchObject({ sheetIndex: 0, column: 0, row: 1 });
    expect(finest.tiles[99]).toMatchObject({ sheetIndex: 0, column: 9, row: 9 });
    expect(finest.tiles[100]).toMatchObject({ sheetIndex: 1, column: 0, row: 0 });
    expect(finest.tiles[249]).toMatchObject({ sheetIndex: 2, column: 9, row: 4 });
  });

  it('keeps every tile inside the declared grid of its sheet', () => {
    for (const tier of manifest.tiers) {
      for (const tile of tier.tiles) {
        const sheet = tier.sheets[tile.sheetIndex]!;
        expect(sheet).toBeDefined();
        expect(tile.column).toBeLessThan(sheet.columns);
        expect(tile.row).toBeLessThan(sheet.rows);
      }
    }
  });

  it('reports the occupied extent of a short final sheet', () => {
    const finest = manifest.tiers[0]!;
    const lastSheet = finest.sheets.at(-1)!;
    expect(lastSheet.tileCount).toBe(50); // 250 - 2 * 100
    expect(lastSheet.columns).toBe(DEFAULT_SHEET_COLUMNS);
    expect(lastSheet.rows).toBe(5);
  });

  it('reports a single-row sheet as exactly the tiles it holds', () => {
    const shortTier = planStripLadder({
      assetId: ASSET_ID,
      frameRate: 25,
      frameCount: 13 * 7
    }).tiers[0]!;
    expect(shortTier.tileCount).toBe(7);
    expect(shortTier.sheets).toHaveLength(1);
    expect(shortTier.sheets[0]).toMatchObject({ columns: 7, rows: 1, tileCount: 7 });
  });

  it('carries the default tile size and nominal grid on every tier', () => {
    for (const tier of manifest.tiers) {
      expect(tier.tileWidth).toBe(DEFAULT_TILE_WIDTH);
      expect(tier.tileHeight).toBe(DEFAULT_TILE_HEIGHT);
      expect(tier.columns).toBe(DEFAULT_SHEET_COLUMNS);
      expect(tier.rows).toBe(DEFAULT_SHEET_ROWS);
    }
  });

  it('honours tile size and sheet grid overrides', () => {
    const custom = planStripLadder({
      assetId: ASSET_ID,
      frameRate: 25,
      frameCount: 13 * 30,
      tileWidth: 320,
      tileHeight: 180,
      columns: 5,
      rows: 2
    });
    const finest = custom.tiers[0]!;
    expect(finest.tileWidth).toBe(320);
    expect(finest.tileHeight).toBe(180);
    expect(finest.tileCount).toBe(30);
    expect(finest.sheets).toHaveLength(3); // 10 tiles per sheet
    expect(finest.tiles[10]).toMatchObject({ sheetIndex: 1, column: 0, row: 0 });
    expect(finest.tiles[14]).toMatchObject({ sheetIndex: 1, column: 4, row: 0 });
    expect(finest.tiles[15]).toMatchObject({ sheetIndex: 1, column: 0, row: 1 });
  });
});

describe('strip object keys', () => {
  it('nests under the asset thumbnail prefix', () => {
    expect(stripObjectKeyPrefix(ASSET_ID)).toBe(`thumbnails/${ASSET_ID}/strip/`);
    expect(stripManifestObjectKey(ASSET_ID)).toBe(
      `thumbnails/${ASSET_ID}/strip/manifest.json`
    );
    expect(stripSheetObjectKey(ASSET_ID, 13, 0)).toBe(
      `thumbnails/${ASSET_ID}/strip/s13f/sheet_0.jpg`
    );
  });

  it('cannot collide with a single-frame thumbnail key', () => {
    // Single frames are `thumbnails/<assetId>/thumb_<n>s.jpg`
    // (src/pipeline/thumbnail.ts:139-141); strip objects always carry the
    // extra `strip/` segment.
    expect(stripSheetObjectKey(ASSET_ID, 13, 4)).toContain(`/strip/`);
    expect(stripSheetObjectKey(ASSET_ID, 13, 4)).not.toContain('/thumb_');
  });

  it('keys sheets by tier spacing, so plans with different ladders stay distinct', () => {
    const keysOf = (multipliers: number[]): string[] =>
      planStripLadder({
        assetId: ASSET_ID,
        frameRate: 25,
        frameCount: 13 * 50,
        multipliers
      }).tiers.map((tier) => tier.sheets[0]!.objectKey);

    expect(keysOf([1, 4, 20])).toEqual([
      `thumbnails/${ASSET_ID}/strip/s13f/sheet_0.jpg`,
      `thumbnails/${ASSET_ID}/strip/s52f/sheet_0.jpg`,
      `thumbnails/${ASSET_ID}/strip/s260f/sheet_0.jpg`
    ]);
    // Dropping the middle tier does not renumber the surviving tiers' keys.
    expect(keysOf([1, 20])).toEqual([
      `thumbnails/${ASSET_ID}/strip/s13f/sheet_0.jpg`,
      `thumbnails/${ASSET_ID}/strip/s260f/sheet_0.jpg`
    ]);
  });

  it('gives every sheet in the manifest a unique key', () => {
    const manifest = planStripLadder({
      assetId: ASSET_ID,
      frameRate: 25,
      frameCount: ONE_HOUR_25FPS_FRAMES
    });
    const keys = manifest.tiers.flatMap((tier) => tier.sheets.map((sheet) => sheet.objectKey));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('describes sheets by object key only, leaving URL minting to the read route', () => {
    const manifest = planStripLadder({
      assetId: ASSET_ID,
      frameRate: 25,
      frameCount: 13 * 3
    });
    const sheet = manifest.tiers[0]!.sheets[0]!;
    expect(Object.keys(sheet).sort()).toEqual(['columns', 'index', 'objectKey', 'rows', 'tileCount']);
  });
});

describe('planStripLadder — short assets and other edge cases', () => {
  it('yields empty tiers for a source with no frames', () => {
    const manifest = planStripLadder({ assetId: ASSET_ID, frameRate: 25, frameCount: 0 });
    expect(manifest.tiers).toHaveLength(3);
    for (const tier of manifest.tiers) {
      expect(tier.tileCount).toBe(0);
      expect(tier.tiles).toEqual([]);
      expect(tier.sheets).toEqual([]);
    }
    expect(stripSourceFrames(manifest)).toEqual([]);
  });

  it('yields exactly one tile per tier for a single-frame source', () => {
    const manifest = planStripLadder({ assetId: ASSET_ID, frameRate: 25, frameCount: 1 });
    for (const tier of manifest.tiers) {
      expect(tier.tiles).toHaveLength(1);
      expect(tier.tiles[0]).toMatchObject({ index: 0, frame: 0, timecodeSeconds: 0 });
      expect(tier.sheets).toHaveLength(1);
      expect(tier.sheets[0]!.tileCount).toBe(1);
    }
    expect(stripSourceFrames(manifest)).toEqual([0]);
  });

  it('keeps coarse tiers at one tile when the asset is shorter than their spacing', () => {
    // 4 s at 25 fps: 100 frames. Spacings 13 / 52 / 260 frames.
    const manifest = planStripLadder({ assetId: ASSET_ID, frameRate: 25, frameCount: 100 });
    expect(manifest.tiers.map((tier) => tier.tileCount)).toEqual([8, 2, 1]);
    expect(framesOfTier(manifest, 2)).toEqual([0]);
    expect(framesOfTier(manifest, 1)).toEqual([0, 52]);
  });

  it('handles a sub-1 fps source by spacing one frame apart', () => {
    const manifest = planStripLadder({ assetId: ASSET_ID, frameRate: 0.5, frameCount: 5 });
    expect(manifest.baseSpacingFrames).toBe(1);
    expect(framesOfTier(manifest, 0)).toEqual([0, 1, 2, 3, 4]);
    expect(manifest.tiers[0]!.tiles[4]!.timecodeSeconds).toBe(8); // frame 4 / 0.5 fps
    expect(framesOfTier(manifest, 1)).toEqual([0, 4]);
    expect(framesOfTier(manifest, 2)).toEqual([0]);
  });

  it('honours an explicit base spacing override', () => {
    const manifest = planStripLadder({
      assetId: ASSET_ID,
      frameRate: 25,
      frameCount: 1_000,
      baseSpacingFrames: 25
    });
    expect(manifest.baseSpacingFrames).toBe(25);
    expect(manifest.tiers.map((tier) => tier.spacingFrames)).toEqual([25, 100, 500]);
    expect(framesOfTier(manifest, 2)).toEqual([0, 500]);
  });

  it('echoes its inputs on the manifest', () => {
    const manifest = planStripLadder({
      assetId: ASSET_ID,
      frameRate: FPS_29_97,
      frameCount: 1_234
    });
    expect(manifest.assetId).toBe(ASSET_ID);
    expect(manifest.frameRate).toBe(FPS_29_97);
    expect(manifest.frameCount).toBe(1_234);
    expect(manifest.multipliers).toEqual([1, 4, 20]);
  });

  it('is deterministic: the same input yields an identical manifest', () => {
    const input = { assetId: ASSET_ID, frameRate: FPS_23_976, frameCount: 7_777 };
    expect(planStripLadder(input)).toEqual(planStripLadder(input));
  });

  it('rejects an unusable frame rate', () => {
    expect(() => planStripLadder({ assetId: ASSET_ID, frameRate: 0, frameCount: 10 })).toThrow(
      StripLadderError
    );
    expect(() => planStripLadder({ assetId: ASSET_ID, frameRate: -25, frameCount: 10 })).toThrow(
      /frameRate/
    );
    expect(() =>
      planStripLadder({ assetId: ASSET_ID, frameRate: Number.NaN, frameCount: 10 })
    ).toThrow(/frameRate/);
    expect(() =>
      planStripLadder({ assetId: ASSET_ID, frameRate: Number.POSITIVE_INFINITY, frameCount: 10 })
    ).toThrow(/frameRate/);
  });

  it('rejects a frame count that is not a whole number of frames', () => {
    expect(() =>
      planStripLadder({ assetId: ASSET_ID, frameRate: 25, frameCount: 10.5 })
    ).toThrow(/frameCount/);
    expect(() => planStripLadder({ assetId: ASSET_ID, frameRate: 25, frameCount: -1 })).toThrow(
      /frameCount/
    );
  });

  it('rejects an empty asset id and bad geometry overrides', () => {
    expect(() => planStripLadder({ assetId: '', frameRate: 25, frameCount: 10 })).toThrow(
      /assetId/
    );
    expect(() =>
      planStripLadder({ assetId: ASSET_ID, frameRate: 25, frameCount: 10, columns: 0 })
    ).toThrow(/columns/);
    expect(() =>
      planStripLadder({ assetId: ASSET_ID, frameRate: 25, frameCount: 10, tileWidth: -160 })
    ).toThrow(/tileWidth/);
    expect(() =>
      planStripLadder({ assetId: ASSET_ID, frameRate: 25, frameCount: 10, baseSpacingFrames: 0 })
    ).toThrow(/baseSpacingFrames/);
  });

  it('rejects a ladder override that would break nesting', () => {
    expect(() =>
      planStripLadder({
        assetId: ASSET_ID,
        frameRate: 25,
        frameCount: 1_000,
        multipliers: [1, 3, 5]
      })
    ).toThrow(StripLadderError);
  });
});
