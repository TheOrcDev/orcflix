import type { LibraryTile, PosterShape } from '@orcflix/shared';
import type { HomeData } from '../data/resources';

export interface HomeRow {
  id: string;
  label: string;
  shape: PosterShape;
  items: LibraryTile[];
  mixed?: boolean;
  // Fraction watched per item id, for Continue Watching.
  progress?: Map<string, number>;
}

// Continue Watching (only when there is some), one row per category with items, Recently Added.
// Rows that mix categories use wide posters.
export function buildHomeRows(data: HomeData): HomeRow[] {
  const rows: HomeRow[] = [];
  if (data.continueWatching.length > 0) {
    rows.push({
      id: 'continue',
      label: 'Continue Watching',
      shape: 'wide',
      mixed: true,
      items: data.continueWatching.map((entry) => entry.item),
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
        shape: category.posterShape,
        items,
      });
    }
  }
  if (data.recent.length > 0) {
    rows.push({
      id: 'recent',
      label: 'Recently Added',
      shape: 'wide',
      mixed: true,
      items: data.recent,
    });
  }
  return rows;
}
