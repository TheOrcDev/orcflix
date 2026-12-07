import type { PosterShape } from '@orcflix/shared';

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

export function rowPosterSize(shape: PosterShape) {
  const width = shape === 'tall' ? 176 : 320;
  const height = Math.round(shape === 'tall' ? (width * 3) / 2 : (width * 9) / 16);
  return { width, height, pitch: width + ROW_GAP_X };
}
