import type { Category, MediaItem, SeriesSummary } from '@orcflix/shared';
import { describe, expect, it } from 'vitest';
import { buildHomeRows } from '../screens/home-rows';
import { focusScale, rowTileSizes, tileShape } from './layout';

const movie: MediaItem = {
  id: 'm1',
  categoryId: 'films',
  title: 'Sample Film',
  kind: 'video',
  posterUrl: '/api/items/m1/poster',
  sizeBytes: 1,
  addedAt: '2026-11-30T00:00:00.000Z',
};
const episode: MediaItem = {
  ...movie,
  id: 'e1',
  categoryId: 'series',
  title: 'Sample Show – S1 E1',
  episode: { seriesId: 's1', seriesTitle: 'Sample Show', seasonLabel: 'Season 1', label: 'S1 E1' },
};
const show: SeriesSummary = {
  kind: 'series',
  id: 's1',
  categoryId: 'series',
  title: 'Sample Show',
  posterUrl: '/api/items/s1/poster',
  addedAt: '2026-11-30T00:00:00.000Z',
  seasonCount: 1,
  episodeCount: 1,
};
const clip: MediaItem = { ...movie, id: 'c1', categoryId: 'clips', title: 'Sample Clip' };

describe('tileShape', () => {
  it('uses the shape the server sends', () => {
    expect(tileShape({ ...movie, posterShape: 'wide' }, 'tall')).toBe('wide');
    expect(tileShape({ ...show, posterShape: 'tall' }, 'wide')).toBe('tall');
  });

  it('falls back to the category shape, with episodes wide (older servers)', () => {
    expect(tileShape(movie, 'tall')).toBe('tall');
    expect(tileShape(show, 'tall')).toBe('tall');
    expect(tileShape(episode, 'tall')).toBe('wide');
    expect(tileShape(movie)).toBe('wide');
  });
});

describe('rowTileSizes', () => {
  it('keeps one-shape rows at their usual sizes', () => {
    expect(rowTileSizes(['tall', 'tall'])).toEqual({ height: 264, widths: [176, 176] });
    expect(rowTileSizes(['wide', 'wide'])).toEqual({ height: 180, widths: [320, 320] });
    expect(rowTileSizes([])).toEqual({ height: 180, widths: [] });
  });

  it('gives a mixed row the tall height, each tile at its own aspect ratio', () => {
    expect(rowTileSizes(['wide', 'tall', 'wide'])).toEqual({
      height: 264,
      widths: [469, 176, 469],
    });
  });
});

describe('focusScale', () => {
  it('grows posters 10%, but at most 16px a side', () => {
    expect(focusScale(176)).toBe(1.1);
    expect(focusScale(320)).toBe(1.1);
    expect(focusScale(469)).toBe(1.068);
  });
});

describe('buildHomeRows', () => {
  const categories: Category[] = [
    {
      id: 'films',
      label: 'Films',
      kind: 'movies',
      icon: 'film',
      posterShape: 'tall',
      itemCount: 1,
    },
    {
      id: 'series',
      label: 'Series',
      kind: 'movies',
      icon: 'tv',
      posterShape: 'tall',
      itemCount: 1,
    },
    {
      id: 'clips',
      label: 'Clips',
      kind: 'media',
      icon: 'camera',
      posterShape: 'wide',
      itemCount: 1,
    },
  ];

  it('gives every item its own shape in mixed and category rows', () => {
    const rows = buildHomeRows({
      categories,
      itemsByCategory: new Map([
        ['films', [movie]],
        ['series', [show]],
        ['clips', [clip]],
      ]),
      recent: [clip, show, movie],
      continueWatching: [
        { item: movie, positionSec: 10 },
        { item: episode, positionSec: 20 },
      ],
    });
    expect(rows.map((row) => [row.id, row.shapes])).toEqual([
      ['continue', ['tall', 'wide']],
      ['category-films', ['tall']],
      ['category-series', ['tall']],
      ['category-clips', ['wide']],
      ['recent', ['wide', 'tall', 'tall']],
    ]);
  });
});
