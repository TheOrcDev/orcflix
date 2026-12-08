import type { LibraryTile, PosterShape } from '@orcflix/shared';

// The app is laid out for a 1920x1080 TV. The poster grid's row height must be known up front
// for the virtualizer, so poster sizes are computed here and handed to CSS as variables.
export const GRID_COLUMNS = 6;
export const GRID_WIDTH = 1440;
export const GRID_GAP = 32;
export const ROW_GAP = 40;
export const TITLE_HEIGHT = 56;

export function posterSize(shape: PosterShape) {
  const width = Math.floor((GRID_WIDTH - GRID_GAP * (GRID_COLUMNS - 1)) / GRID_COLUMNS);
  const height = Math.round(shape === 'tall' ? (width * 3) / 2 : (width * 9) / 16);
  return { width, height, rowHeight: height + TITLE_HEIGHT + ROW_GAP };
}

// Home rows: smaller posters than the grid, so the hero and a row and a half fit on screen.
export const ROW_INSET = 56;
export const ROW_GAP_X = 24;
export const HERO_HEIGHT = 520;

// A tile's own poster shape: the server's `posterShape`, else (older servers) its category's,
// with episodes as 16:9 frames.
export function tileShape(tile: LibraryTile, categoryShape?: PosterShape): PosterShape {
  if (tile.posterShape) return tile.posterShape;
  if (tile.kind !== 'series' && tile.episode) return 'wide';
  return categoryShape ?? 'wide';
}

// Home row tiles: 176x264 tall, 320x180 wide. A row that has a tall poster is a tall row's
// height and its wide posters grow to that height (469x264), each tile at its own aspect ratio,
// so nothing is cropped or letterboxed and the frames line up top and bottom.
export const ROW_TALL_HEIGHT = 264;
export const ROW_WIDE_HEIGHT = 180;

export function rowTileSizes(shapes: readonly PosterShape[]) {
  const height = shapes.includes('tall') ? ROW_TALL_HEIGHT : ROW_WIDE_HEIGHT;
  const widths = shapes.map((shape) =>
    Math.round(shape === 'tall' ? (height * 2) / 3 : (height * 16) / 9),
  );
  return { height, widths };
}

// Focused posters grow 10%, but at most 16px a side (a 320px wide tile's growth), so the big
// wide tiles of a mixed row don't run into their neighbors across the 24px gap.
export function focusScale(width: number): number {
  return Math.min(1.1, Math.round(((width + 32) / width) * 1000) / 1000);
}
