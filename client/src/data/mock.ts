import type { Category, MediaItem, PlaybackProgress, PosterShape } from '@orcflix/shared';
import type { OrcflixApi } from './api';

type MockCategory = Omit<Category, 'itemCount'> & { count: number; titles: (i: number) => string };

const MOVIE_WORDS = [
  'Iron',
  'Warband',
  'Ember',
  'Hollow',
  'Night',
  'River',
  'Stone',
  'Crown',
  'Ash',
  'Signal',
  'Frost',
  'Harbor',
  'Echo',
  'Lantern',
  'Wild',
  'Copper',
];

function pick(i: number, salt: number): string {
  return MOVIE_WORDS[(i * 7 + salt * 3) % MOVIE_WORDS.length];
}

const CATEGORIES: MockCategory[] = [
  {
    id: 'movies',
    kind: 'movies',
    label: 'Movies',
    icon: 'film',
    posterShape: 'tall',
    count: 48,
    titles: (i) => `The ${pick(i, 1)} ${pick(i, 5)}${i % 5 === 0 ? ' II' : ''}`,
  },
  {
    id: 'shows',
    kind: 'movies',
    label: 'Shows',
    icon: 'tv',
    posterShape: 'tall',
    count: 30,
    titles: (i) => `${pick(i, 2)} ${pick(i, 9)} S${(i % 4) + 1}`,
  },
  {
    id: 'cartoons',
    kind: 'movies',
    label: 'Cartoons',
    icon: 'smile',
    posterShape: 'tall',
    count: 36,
    titles: (i) => `Little ${pick(i, 4)} ${['Adventures', 'Friends', 'Tales'][i % 3]}`,
  },
  {
    id: 'goprovideos',
    kind: 'media',
    label: 'GoPro',
    icon: 'camera',
    posterShape: 'wide',
    count: 420,
    titles: (i) =>
      `${['Ski run', 'Trail ride', 'Lake dive', 'Road trip', 'Summit'][i % 5]} ${String(i + 1).padStart(3, '0')}`,
  },
];

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  }
  return h >>> 0;
}

export function mockPoster(id: string, title: string, shape: PosterShape): string {
  const [w, h] = shape === 'tall' ? [400, 600] : [640, 360];
  const hue = hash(id) % 360;
  const initial = title.replace(/^The /, '').charAt(0).toUpperCase();
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0" stop-color="hsl(${hue} 70% 42%)"/>` +
    `<stop offset="1" stop-color="hsl(${(hue + 60) % 360} 60% 14%)"/>` +
    `</linearGradient></defs>` +
    `<rect width="100%" height="100%" fill="url(#g)"/>` +
    `<circle cx="${w * 0.78}" cy="${h * 0.22}" r="${Math.min(w, h) * 0.36}" fill="hsl(${hue} 90% 70% / 0.18)"/>` +
    `<text x="${w * 0.08}" y="${h * 0.9}" font-family="system-ui, sans-serif" font-weight="900" ` +
    `font-size="${Math.min(w, h) * 0.5}" fill="white" fill-opacity="0.85">${initial}</text>` +
    `</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function buildItems(category: MockCategory): MediaItem[] {
  const newest = Date.UTC(2026, 10, 30);
  return Array.from({ length: category.count }, (_, i) => {
    const id = `${category.id}-${String(i + 1).padStart(4, '0')}`;
    const title = category.titles(i);
    const video = category.id !== 'photos';
    return {
      id,
      categoryId: category.id,
      title,
      kind: video ? 'video' : 'photo',
      posterUrl: mockPoster(id, title, category.posterShape),
      posterShape: category.posterShape,
      durationSec: video ? 60 + ((i * 97) % 7200) : undefined,
      sizeBytes: (50 + ((i * 131) % 4000)) * 1024 * 1024,
      addedAt: new Date(newest - i * 36e5 * 7).toISOString(),
    };
  });
}

export function createMockApi(): OrcflixApi {
  const itemsById = new Map<string, MediaItem[]>();
  const progress = new Map<string, PlaybackProgress>();
  const itemsOf = (category: MockCategory) => {
    let items = itemsById.get(category.id);
    if (!items) {
      items = buildItems(category);
      itemsById.set(category.id, items);
    }
    return items;
  };

  return {
    source: 'mock',
    async categories() {
      return CATEGORIES.map(({ id, label, kind, icon, posterShape, count }) => ({
        id,
        label,
        kind,
        icon,
        posterShape,
        itemCount: count,
      }));
    },
    async items(categoryId) {
      const category = CATEGORIES.find((c) => c.id === categoryId);
      if (!category) {
        throw new Error(`Unknown category ${categoryId}`);
      }
      return itemsOf(category);
    },
    // Media categories: the first 12 items at the top, the rest in albums of 24.
    async album(categoryId, albumId) {
      const category = CATEGORIES.find((c) => c.id === categoryId);
      if (!category) throw new Error(`Unknown category ${categoryId}`);
      const items = itemsOf(category);
      const top = { id: '', name: category.label };
      if (category.kind !== 'media') {
        return { ...top, categoryId, breadcrumb: [top], albums: [], items };
      }
      const chunks = Array.from({ length: Math.ceil((items.length - 12) / 24) }, (_, n) => ({
        id: `${categoryId}-album-${n + 1}`,
        name: `Album ${n + 1}`,
        list: items.slice(12 + n * 24, 12 + (n + 1) * 24),
      }));
      const chunk = chunks.find((c) => c.id === albumId);
      if (chunk) {
        const self = { id: chunk.id, name: chunk.name };
        return { ...self, categoryId, breadcrumb: [top, self], albums: [], items: chunk.list };
      }
      return {
        ...top,
        categoryId,
        breadcrumb: [top],
        albums: chunks.map((c) => ({
          id: c.id,
          name: c.name,
          itemCount: c.list.length,
          coverUrl: c.list[0].posterUrl,
        })),
        items: items.slice(0, 12),
      };
    },
    async tiles(categoryId) {
      return this.items(categoryId);
    },
    async series(seriesId) {
      throw new Error(`Unknown series ${seriesId}`);
    },
    async recentTiles(limit = 20) {
      return this.recent(limit);
    },
    async recent(limit = 20) {
      return CATEGORIES.flatMap(itemsOf)
        .sort((a, b) => b.addedAt.localeCompare(a.addedAt))
        .slice(0, limit);
    },
    async continueWatching() {
      const all = CATEGORIES.flatMap(itemsOf);
      return [...progress.values()]
        .filter((entry) => !entry.finished)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .flatMap((entry) => {
          const item = all.find((i) => i.id === entry.itemId);
          return item ? [{ ...entry, item }] : [];
        });
    },
    async progress(itemId) {
      return progress.get(itemId) ?? null;
    },
    async saveProgress(itemId, positionSec, durationSec) {
      progress.set(itemId, {
        itemId,
        positionSec,
        durationSec,
        finished: positionSec >= durationSec * 0.95,
        updatedAt: new Date().toISOString(),
      });
    },
    // The mock has no media files: videos fail to load (the player shows its error) and photos
    // show their generated poster.
    streamUrl: (item) => `/api/items/${item.id}/stream`,
    tvUrl: (item) => item.tv?.url ?? `/api/items/${item.id}/tv`,
    transcodeUrl: (item, startSec, copyVideo, container) =>
      `/api/items/${item.id}/transcode?start=${copyVideo ? Math.round(startSec * 1000) / 1000 : Math.floor(startSec)}${copyVideo ? '&video=copy' : ''}${container === 'ts' ? '&container=ts' : ''}`,
    remuxStart: async (_item, atSec) => ({ startSec: atSec, exact: false }),
    photoUrl: (item) => item.posterUrl,
    subtitleText: async () => 'WEBVTT\n',
  };
}
