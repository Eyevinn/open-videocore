// Timeline strip ladder planner and manifest model (issue #1390, decomposed
// from #1385).
//
// PURE module: no I/O, no clock, no randomness, no OSC calls. Given a frame
// rate, a frame count and (optionally) a ladder override, it computes the
// nested tiers of a timeline strip on a FRAME-DEFINED grid and returns the
// manifest that describes the resulting sheets and tiles. Extraction, upload
// and the read routes are separate sibling issues; nothing here touches them.
//
// WHY A FRAME GRID. Tiles are addressed by SOURCE FRAME NUMBER, not by a
// seconds offset, so every tile names an exact frame of the source. The
// timecode carried per tile is DERIVED from that frame (`frame / frameRate`),
// which is what makes a consumer able to tell which frame it really got
// (#1385 §3) instead of having to guess from a rounded seconds grid.
//
// NESTING INVARIANT. Tier spacings are integer multiples of the finest
// spacing `S0`, and each multiplier divides the next, so EVERY frame of a
// coarse tier is also a frame of the next finer tier. That is what lets one
// decode pass serve all tiers with no frame extracted twice (#1385 §2). The
// invariant is enforced on the ladder itself (`planStripLadder` throws on an
// override that breaks it) rather than being left to the caller.
//
// CONTRACT SOURCES verified before defining the manifest shape (CLAUDE.md
// rule 7). The existing thumbnail read surface was read at `6b22be4`:
//   - `thumbnailsResultSchema` (src/routes/assets.ts:1310-1313) —
//     `{ assetId: string, thumbnails: string[] }`: the asset id is carried on
//     the response body as `assetId`, and stored frames are named by OBJECT
//     KEY, not by URL. `StripManifest.assetId` and `StripSheet.objectKey`
//     follow both.
//   - `thumbnailUrlSchema` (src/routes/assets.ts:1324-1337) —
//     `{ assetId, index, objectKey, url, expiresAt, expiresInSeconds, size }`:
//     a frame is addressed by a 0-based `index` within its list, and the
//     signed `url` is produced by the READ route, never persisted beside the
//     key. So tiles and sheets carry `index` + `objectKey` here and NO `url`
//     field — a strip read route mints URLs from these keys the same way.
//   - `ThumbnailSchema` (src/data/asset-document.ts:100-103) —
//     `{ objectKey: string, timecodeSeconds?: number }`: the persisted name
//     for a frame's offset is `timecodeSeconds` (seconds, not ms, not a
//     timecode string). `StripTile.timecodeSeconds` reuses it exactly.
//   - `ThumbnailSizeSchema` (src/data/asset-document.ts:111-116) —
//     `{ fullObjectKey, variant, width, objectKey }`: pixel dimensions are
//     plain numbers named `width`/`height` (cf. `RenditionSchema`,
//     asset-document.ts:86-96), which `StripTier.tileWidth`/`tileHeight` keep.
//   - `TechnicalMetadata.frameRate` (src/data/asset-repo.ts:384) and
//     `VideoTrack.frameRate` (src/data/asset-repo.ts:364) — frames per second
//     as a plain `number`, OPTIONAL on both. `frameRate` is this module's
//     input name, and because the probe may not report it the planner
//     validates rather than assuming a caller has one.
//   - `thumbnailObjectKey` / `frameKeySuffix` (src/pipeline/thumbnail.ts:
//     135-141) — single-frame keys live under `thumbnails/<assetId>/`. Strip
//     objects are keyed under `thumbnails/<assetId>/strip/` so they share the
//     asset's existing prefix (and therefore its purge sweep, which walks
//     recorded keys) without colliding with any `thumb_<n>s.jpg` key.
//
// No field name here contradicts one of those. Nothing in this module is
// persisted yet; the asset-document schema change belongs to the sibling
// issue that records a produced strip.

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

// Default ladder multipliers over `S0` (#1385 §2 / ADR-021 D2): the densest
// tier, then 4x coarser (~2 s), then 20x coarser (~10 s). Settled for #1390 as
// "default S0/4*S0/20*S0 with an optional override".
export const DEFAULT_LADDER_MULTIPLIERS: readonly number[] = [1, 4, 20];

// Default tile geometry: 16:9 at 160px wide. Chosen so a 10x10 sheet is a
// 1600x900 image, which is well inside any practical decoder limit.
export const DEFAULT_TILE_WIDTH = 160;
export const DEFAULT_TILE_HEIGHT = 90;

// Default sheet grid. 100 tiles per sheet keeps a single hour-long tier to a
// bounded number of sheet fetches while keeping each sheet small enough to be
// decoded by a browser without tiling artefacts.
export const DEFAULT_SHEET_COLUMNS = 10;
export const DEFAULT_SHEET_ROWS = 10;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

// Thrown for any input a strip plan cannot be computed from. A dedicated class
// (the `QuotaExceededError` / `InvalidJobTransitionError` precedent,
// src/data/storage-quota.ts:48, src/data/job-repo.ts:356) so a caller can map
// it to a 400 without string-matching a message.
export class StripLadderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StripLadderError';
  }
}

// ---------------------------------------------------------------------------
// Manifest model
// ---------------------------------------------------------------------------

// One tile of one tier: a single source frame rendered into one cell of one
// sheet.
export type StripTile = {
  // 0-based position of this tile within its TIER, ascending by frame. The
  // addressing unit a consumer indexes by — same role as
  // `thumbnailUrlSchema.index` (src/routes/assets.ts:1326) has for the
  // `thumbnails` array.
  index: number;
  // Source frame number (0-based). AUTHORITATIVE: the grid is defined in
  // frames, and this is the frame the tile shows.
  frame: number;
  // The timecode the frame is extracted at, in seconds from the start of the
  // source: exactly `frame / frameRate`. Named for
  // `ThumbnailSchema.timecodeSeconds` (src/data/asset-document.ts:102). This
  // is the "actually extracted timecode" of #1385 §3 — derived from the frame
  // number rather than from a rounded seconds grid, so it is frame-exact for
  // fractional rates too (e.g. frame 12 at 24000/1001 fps).
  timecodeSeconds: number;
  // Which sheet of this tier holds the tile, as an index into `tier.sheets`.
  sheetIndex: number;
  // Cell of that sheet, in row-major order: `column` is the x cell (0-based,
  // left to right), `row` the y cell (0-based, top to bottom). Pixel offsets
  // are `column * tileWidth` / `row * tileHeight`.
  column: number;
  row: number;
};

// One sheet image of one tier.
export type StripSheet = {
  // 0-based position within `tier.sheets`.
  index: number;
  // Object key of the sheet image in the workspace bucket. A key, never a URL
  // — signed URLs are minted per request by the read route
  // (`thumbnailUrlSchema`, src/routes/assets.ts:1324-1337).
  objectKey: string;
  // Grid of THIS sheet. The last sheet of a tier is short: `columns`/`rows`
  // are the occupied extent, so a consumer never maps a cell to a blank area.
  columns: number;
  rows: number;
  // How many tiles this sheet actually carries (<= columns * rows).
  tileCount: number;
};

// One density tier of the ladder.
export type StripTier = {
  // 0-based position within `manifest.tiers`; tier 0 is the DENSEST.
  index: number;
  // This tier's multiplier over the base spacing (1, 4, 20 by default).
  multiplier: number;
  // Frame distance between consecutive tiles: `multiplier * baseSpacingFrames`.
  spacingFrames: number;
  // The same spacing expressed in seconds (`spacingFrames / frameRate`).
  // Informational: the grid itself is the frame spacing.
  spacingSeconds: number;
  // Pixel size of one tile. Uniform across the tier (and, as planned here,
  // across the manifest).
  tileWidth: number;
  tileHeight: number;
  // Nominal sheet grid for this tier. Every sheet but the last is exactly
  // `columns * rows` tiles; the last one is short and reports its own extent.
  columns: number;
  rows: number;
  // Total tiles in the tier, i.e. `tiles.length`.
  tileCount: number;
  sheets: StripSheet[];
  tiles: StripTile[];
};

// The strip manifest for one asset.
export type StripManifest = {
  // Asset the strip belongs to — the `assetId` name both thumbnail response
  // bodies use (src/routes/assets.ts:1311, :1325).
  assetId: string;
  // Frames per second the plan was computed against (`TechnicalMetadata.
  // frameRate`, src/data/asset-repo.ts:384).
  frameRate: number;
  // Total frames in the source. The grid is bounded by it: no tile ever names
  // a frame >= `frameCount`.
  frameCount: number;
  // Densest spacing in frames, `S0`.
  baseSpacingFrames: number;
  // The multipliers the ladder was built from, ascending.
  multipliers: number[];
  // Tiers, finest first. One per multiplier.
  tiers: StripTier[];
};

// ---------------------------------------------------------------------------
// Object keys
// ---------------------------------------------------------------------------

// Prefix for every strip object of an asset. Shares the asset's existing
// thumbnail prefix (`thumbnails/<assetId>/`, src/pipeline/thumbnail.ts:140)
// with a `strip/` segment of its own, so strip objects cannot collide with a
// single-frame `thumb_<n>s.jpg` key.
export function stripObjectKeyPrefix(assetId: string): string {
  return `thumbnails/${assetId}/strip/`;
}

// Key of one sheet image. The tier is identified by its SPACING IN FRAMES
// rather than by its ordinal, so a key stays stable when a ladder override
// adds or removes a tier around it, and the same (asset, spacing, sheet)
// always maps to the same key — a re-run overwrites in place instead of
// orphaning objects.
export function stripSheetObjectKey(
  assetId: string,
  spacingFrames: number,
  sheetIndex: number
): string {
  return `${stripObjectKeyPrefix(assetId)}s${spacingFrames}f/sheet_${sheetIndex}.jpg`;
}

// Key of the serialised manifest for an asset.
export function stripManifestObjectKey(assetId: string): string {
  return `${stripObjectKeyPrefix(assetId)}manifest.json`;
}

// ---------------------------------------------------------------------------
// Planner
// ---------------------------------------------------------------------------

export type StripLadderInput = {
  assetId: string;
  // Frames per second of the source's primary video stream. Must be finite and
  // > 0. May be fractional (24000/1001, 30000/1001, ...).
  frameRate: number;
  // Total frames in the source. A non-negative integer; 0 is legal and yields
  // tiers with no tiles.
  frameCount: number;
  // Optional ladder override. Ascending positive integers, each divisible by
  // its predecessor (so the nesting invariant holds). Defaults to
  // `DEFAULT_LADDER_MULTIPLIERS`.
  multipliers?: readonly number[];
  // Optional override of `S0`. Defaults to `max(1, round(frameRate / 2))`.
  baseSpacingFrames?: number;
  // Optional tile geometry and sheet grid overrides.
  tileWidth?: number;
  tileHeight?: number;
  columns?: number;
  rows?: number;
};

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new StripLadderError(`${label} must be a positive integer, got ${value}`);
  }
}

// The densest spacing `S0`: half a second of frames, never less than one frame.
// `Math.round` means a fractional rate lands on the nearest whole frame
// (23.976 -> 12, 29.97 -> 15, 25 -> 13), which keeps the grid in frames even
// though the target is expressed in seconds.
export function baseSpacingFramesFor(frameRate: number): number {
  return Math.max(1, Math.round(frameRate / 2));
}

// Validate and normalise a ladder. Returns the multipliers ascending.
// Rejects anything that would break the nesting invariant.
export function normalizeLadderMultipliers(multipliers: readonly number[]): number[] {
  if (multipliers.length === 0) {
    throw new StripLadderError('ladder must have at least one multiplier');
  }
  const ladder = [...multipliers];
  for (const multiplier of ladder) {
    assertPositiveInteger(multiplier, 'ladder multiplier');
  }
  for (let i = 1; i < ladder.length; i += 1) {
    const finer = ladder[i - 1]!;
    const coarser = ladder[i]!;
    if (coarser <= finer) {
      throw new StripLadderError(
        `ladder multipliers must strictly ascend, got ${finer} then ${coarser}`
      );
    }
    // The nesting invariant, enforced where it is cheap to enforce: a coarse
    // tier is a subset of the next finer one only if its spacing is an integer
    // multiple of that tier's spacing. Since every spacing is
    // `multiplier * S0`, that reduces to divisibility of the multipliers, and
    // holds for any `S0`.
    if (coarser % finer !== 0) {
      throw new StripLadderError(
        `ladder multiplier ${coarser} is not an integer multiple of ${finer}; ` +
          'coarse tiers would not be subsets of finer tiers'
      );
    }
  }
  return ladder;
}

// Frames of one tier: 0, spacing, 2*spacing, ... strictly below `frameCount`.
// Frame 0 is always included when the source has any frame at all, which is
// what makes every tier share a first tile and keeps a very short asset
// (frameCount < spacing) at exactly one tile per tier rather than none.
export function tierFrames(frameCount: number, spacingFrames: number): number[] {
  if (frameCount <= 0) return [];
  const count = Math.floor((frameCount - 1) / spacingFrames) + 1;
  const frames: number[] = new Array<number>(count);
  for (let i = 0; i < count; i += 1) frames[i] = i * spacingFrames;
  return frames;
}

// Compute the strip plan. Deterministic: the same input always yields the same
// manifest, and nothing outside the input is read.
export function planStripLadder(input: StripLadderInput): StripManifest {
  const { assetId, frameRate, frameCount } = input;

  if (assetId.length === 0) {
    throw new StripLadderError('assetId must not be empty');
  }
  if (!Number.isFinite(frameRate) || frameRate <= 0) {
    throw new StripLadderError(`frameRate must be a finite positive number, got ${frameRate}`);
  }
  if (!Number.isInteger(frameCount) || frameCount < 0) {
    throw new StripLadderError(`frameCount must be a non-negative integer, got ${frameCount}`);
  }

  const multipliers = normalizeLadderMultipliers(
    input.multipliers ?? DEFAULT_LADDER_MULTIPLIERS
  );

  const baseSpacingFrames = input.baseSpacingFrames ?? baseSpacingFramesFor(frameRate);
  assertPositiveInteger(baseSpacingFrames, 'baseSpacingFrames');

  const tileWidth = input.tileWidth ?? DEFAULT_TILE_WIDTH;
  const tileHeight = input.tileHeight ?? DEFAULT_TILE_HEIGHT;
  assertPositiveInteger(tileWidth, 'tileWidth');
  assertPositiveInteger(tileHeight, 'tileHeight');

  const columns = input.columns ?? DEFAULT_SHEET_COLUMNS;
  const rows = input.rows ?? DEFAULT_SHEET_ROWS;
  assertPositiveInteger(columns, 'columns');
  assertPositiveInteger(rows, 'rows');

  const tilesPerSheet = columns * rows;

  const tiers: StripTier[] = multipliers.map((multiplier, tierIndex) => {
    const spacingFrames = multiplier * baseSpacingFrames;
    const frames = tierFrames(frameCount, spacingFrames);

    const tiles: StripTile[] = frames.map((frame, index) => {
      const withinSheet = index % tilesPerSheet;
      return {
        index,
        frame,
        timecodeSeconds: frame / frameRate,
        sheetIndex: Math.floor(index / tilesPerSheet),
        column: withinSheet % columns,
        row: Math.floor(withinSheet / columns)
      };
    });

    const sheetCount = Math.ceil(tiles.length / tilesPerSheet);
    const sheets: StripSheet[] = [];
    for (let sheetIndex = 0; sheetIndex < sheetCount; sheetIndex += 1) {
      const tileCount = Math.min(tiles.length - sheetIndex * tilesPerSheet, tilesPerSheet);
      // The last sheet is short: report the extent actually occupied so a
      // consumer never maps a cell to a blank region of the image.
      const sheetRows = Math.ceil(tileCount / columns);
      const sheetColumns = sheetRows === 1 ? tileCount : columns;
      sheets.push({
        index: sheetIndex,
        objectKey: stripSheetObjectKey(assetId, spacingFrames, sheetIndex),
        columns: sheetColumns,
        rows: sheetRows,
        tileCount
      });
    }

    return {
      index: tierIndex,
      multiplier,
      spacingFrames,
      spacingSeconds: spacingFrames / frameRate,
      tileWidth,
      tileHeight,
      columns,
      rows,
      tileCount: tiles.length,
      sheets,
      tiles
    };
  });

  return {
    assetId,
    frameRate,
    frameCount,
    baseSpacingFrames,
    multipliers,
    tiers
  };
}

// Every DISTINCT source frame the plan needs, ascending. Because the ladder
// nests, this is exactly tier 0's frame list — which is the point: one decode
// pass over these frames serves every tier, and no frame is extracted twice
// (#1385 §1/§2). Returned as a flat list so an extraction step can consume it
// without re-deriving the nesting.
export function stripSourceFrames(manifest: StripManifest): number[] {
  const frames = new Set<number>();
  for (const tier of manifest.tiers) {
    for (const tile of tier.tiles) frames.add(tile.frame);
  }
  return [...frames].sort((a, b) => a - b);
}
