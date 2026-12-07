import type { Category } from '@orcflix/shared';

// The sidebar's groups: Home, then the movie categories (films, shows, cartoons), then the
// media categories (photos and personal clips) under their own heading.
export type SectionGroup = 'main' | 'movies' | 'media';

export type Section =
  | { kind: 'home'; id: 'home'; label: string; icon: string; group: 'main' }
  | {
      kind: 'category';
      id: string;
      label: string;
      icon: string;
      group: 'movies' | 'media';
      category: Category;
    };

// Home is a client screen; everything after it comes from /api/categories, movie categories
// first, each group in the server's order.
export function buildSections(categories: Category[]): Section[] {
  const category = (c: Category): Section => ({
    kind: 'category',
    id: c.id,
    label: c.label,
    icon: c.icon,
    group: c.kind === 'media' ? 'media' : 'movies',
    category: c,
  });
  return [
    { kind: 'home', id: 'home', label: 'Home', icon: 'home', group: 'main' },
    ...categories.filter((c) => c.kind !== 'media').map(category),
    ...categories.filter((c) => c.kind === 'media').map(category),
  ];
}
