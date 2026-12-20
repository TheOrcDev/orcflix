import type { OrcflixApi } from './data/api';

// An empty in-memory API for tests; pass what the test needs.
// `album` defaults to one flat level with the category's items, like a movie category; `tiles`
// and `recentTiles` default to the items (no series).
export function testApi(overrides: Partial<OrcflixApi> = {}): OrcflixApi {
  const api: OrcflixApi = {
    source: 'mock',
    categories: async () => [],
    items: async () => [],
    album: async (categoryId) => ({
      id: '',
      categoryId,
      name: categoryId,
      breadcrumb: [{ id: '', name: categoryId }],
      albums: [],
      items: await api.items(categoryId),
    }),
    tiles: async (categoryId) => api.items(categoryId),
    recent: async () => [],
    recentTiles: async (limit) => api.recent(limit),
    series: async (seriesId) => {
      throw new Error(`no series ${seriesId}`);
    },
    continueWatching: async () => [],
    progress: async () => null,
    saveProgress: async () => {},
    streamUrl: (item) => `/api/items/${item.id}/stream`,
    tvUrl: (item) => item.tv?.url ?? `/api/items/${item.id}/tv`,
    transcodeUrl: (item, startSec, copyVideo, container) =>
      `/api/items/${item.id}/transcode?start=${startSec}${copyVideo ? '&video=copy' : ''}${container === 'ts' ? '&container=ts' : ''}`,
    remuxStart: async (_item, atSec) => ({ startSec: atSec, exact: false }),
    photoUrl: (item) => `/api/items/${item.id}/stream`,
    subtitleText: async () => 'WEBVTT\n',
    ...overrides,
  };
  return api;
}
