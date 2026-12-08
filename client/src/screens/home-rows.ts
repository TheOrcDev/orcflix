import type { LibraryTile, PosterShape } from '@orcflix/shared';
import { tileShape } from '../components/layout';
import type { HomeData } from '../data/resources';

export interface HomeRow {
  id: string;
  label: string;
  items: LibraryTile[];
  // Each item's poster shape, in order (see tileShape).
  shapes: PosterShape[];
  // Continue Watching and Recently Added: items from any category.
  mixed?: boolean;
  // Fraction watched per item id, for Continue Watching.
  progress?: Map<string, number>;
}

// Continue Watching (only when there is some), one row per category with items, Recently Added.
// Every tile keeps its own poster shape, so rows that mix categories mix tall and wide tiles.
export function buildHomeRows(data: HomeData): HomeRow[] {
  const categoryShape = new Map(data.categories.map((c) => [c.id, c.posterShape]));
  const shapesOf = (items: LibraryTile[]) =>
    items.map((item) => tileShape(item, categoryShape.get(item.categoryId)));
  const rows: HomeRow[] = [];
  if (data.continueWatching.length > 0) {
    const items = data.continueWatching.map((entry) => entry.item);
    rows.push({
      id: 'continue',
      label: 'Continue Watching',
      mixed: true,
      items,
      shapes: shapesOf(items),
      progress: new Map(
        data.continueWatching.map((entry) => [
          entry.item.id,
          entry.item.durationSec ? Math.min(1, entry.positionSec / entry.item.durationSec) : 0,
        ]),
      ),
    });
  }
  for (const category of data.categories) {
    const items = data.itemsByCategory.get(category.id) ?? [];
    if (items.length > 0) {
      rows.push({
        id: `category-${category.id}`,
        label: category.label,
        items,
        shapes: shapesOf(items),
      });
    }
  }
  if (data.recent.length > 0) {
    rows.push({
      id: 'recent',
      label: 'Recently Added',
      mixed: true,
      items: data.recent,
      shapes: shapesOf(data.recent),
    });
  }
  return rows;
}
