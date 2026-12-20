import type {
  Album,
  Category,
  ContinueWatching,
  LibraryTile,
  MediaItem,
  PlaybackProgress,
  RemuxStart,
  Series,
  StreamContainer,
  SubtitleTrack,
} from '@orcflix/shared';
import { client, createClient } from '../api/client';
import { apiBase, apiUrl } from '../platform/api-base';
import { createMockApi } from './mock';

type ApiClient = typeof client;

export interface OrcflixApi {
  readonly source: 'mock' | 'http';
  categories(): Promise<Category[]>;
  items(categoryId: string): Promise<MediaItem[]>;
  // Movies and one tile per series, A to Z (movie categories); a media category's items.
  tiles(categoryId: string): Promise<LibraryTile[]>;
  // One level of a category: its albums (media categories' subfolders) and own items.
  // albumId '' is the top.
  album(categoryId: string, albumId: string): Promise<Album>;
  recent(limit?: number): Promise<MediaItem[]>;
  // Newest first, a series once.
  recentTiles(limit?: number): Promise<LibraryTile[]>;
  series(seriesId: string): Promise<Series>;
  continueWatching(): Promise<WatchProgress[]>;
  progress(itemId: string): Promise<PlaybackProgress | null>;
  saveProgress(itemId: string, positionSec: number, durationSec: number): Promise<void>;
  // Plain URLs for <video>/<img src>, not fetched as JSON.
  streamUrl(item: MediaItem): string;
  // `copyVideo`: a remux (the file's H.264/HEVC kept, only the audio converted to AAC).
  // `startSec` in whole seconds; a remux's to the millisecond (a keyframe, see remuxStart).
  // `container`: 'ts' for MPEG-TS instead of fragmented MP4.
  transcodeUrl(
    item: MediaItem,
    startSec: number,
    copyVideo?: boolean,
    container?: StreamContainer,
  ): string;
  // The keyframe a remux asked to start at `atSec` really starts at (its start and offset);
  // `minSec`: a forward seek, which must not land before it.
  remuxStart(item: MediaItem, atSec: number, minSec?: number): Promise<RemuxStart>;
  // The TV version of a high-bitrate video (only when item.tv is set).
  tvUrl(item: MediaItem): string;
  photoUrl(item: MediaItem): string;
  // A sidecar subtitle as WebVTT text.
  subtitleText(item: MediaItem, track: SubtitleTrack): Promise<string>;
}

// Where playback stopped for one item (a ContinueWatching entry from GET /api/progress).
export type WatchProgress = Pick<ContinueWatching, 'item' | 'positionSec'> &
  Partial<Omit<ContinueWatching, 'item' | 'positionSec'>>;

async function json<T>(path: string, request: Promise<Response>): Promise<T> {
  const response = await request;
  if (!response.ok) {
    throw new Error(`${path} failed: ${response.status}`);
  }
  return (await response.json()) as T;
}

// hc's $url needs an absolute base (the TV app's server origin). The same-origin client ('/')
// throws there, so build it on a placeholder origin and keep the path ($path skips encoding).
const placeholder = createClient('http://same-origin.invalid');
const CLIENT_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().slice(0, 12)
    : Math.random().toString(36).slice(2, 14);

function mediaUrl(rpc: ApiClient, build: (c: ApiClient) => URL): string {
  try {
    return build(rpc).href;
  } catch {
    const url = build(placeholder);
    return url.pathname + url.search;
  }
}

// The server sends poster and subtitle URLs as '/api/...' paths; the TV app (file://) needs
// them on the API origin.
function withBase(base: string, media: MediaItem): MediaItem {
  if (base === '/') return media;
  return {
    ...media,
    posterUrl: apiUrl(base, media.posterUrl),
    ...(media.subtitles && {
      subtitles: media.subtitles.map((track) => ({ ...track, url: apiUrl(base, track.url) })),
    }),
  };
}

function tileWithBase(base: string, tile: LibraryTile): LibraryTile {
  if (tile.kind !== 'series') return withBase(base, tile);
  return base === '/' ? tile : { ...tile, posterUrl: apiUrl(base, tile.posterUrl) };
}

/** `base` must match `rpc`'s base ('/' or the absolute API origin, see platform/api-base). */
export function createHttpApi(rpc: ApiClient = client, base: string = apiBase): OrcflixApi {
  const item = rpc.api.items[':id'];
  const media = (list: MediaItem[]) => list.map((entry) => withBase(base, entry));
  const stream = (id: string) =>
    mediaUrl(rpc, (c) => c.api.items[':id'].stream.$url({ param: { id } }));
  return {
    source: 'http',
    categories: () => json<Category[]>('/api/categories', rpc.api.categories.$get()),
    items: (categoryId) =>
      json<MediaItem[]>(
        `/api/categories/${categoryId}/items`,
        rpc.api.categories[':id'].items.$get({ param: { id: categoryId } }),
      ).then(media),
    tiles: (categoryId) =>
      json<LibraryTile[]>(
        `/api/categories/${categoryId}/tiles`,
        rpc.api.categories[':id'].tiles.$get({ param: { id: categoryId } }),
      ).then((list) => list.map((tile) => tileWithBase(base, tile))),
    album: (categoryId, albumId) =>
      json<Album>(
        `/api/categories/${categoryId}/album`,
        rpc.api.categories[':id'].album.$get({
          param: { id: categoryId },
          query: albumId ? { album: albumId } : {},
        }),
      ).then((album) => ({
        ...album,
        items: media(album.items),
        albums: album.albums.map((a) => ({
          ...a,
          coverUrl: a.coverUrl && base !== '/' ? apiUrl(base, a.coverUrl) : a.coverUrl,
        })),
      })),
    recent: (limit = 20) =>
      json<MediaItem[]>(
        '/api/recent',
        rpc.api.recent.$get({ query: { limit: String(limit) } }),
      ).then(media),
    recentTiles: (limit = 20) =>
      json<LibraryTile[]>(
        '/api/recent/tiles',
        rpc.api.recent.tiles.$get({ query: { limit: String(limit) } }),
      ).then((list) => list.map((tile) => tileWithBase(base, tile))),
    series: (seriesId) =>
      json<Series>(
        `/api/series/${seriesId}`,
        rpc.api.series[':id'].$get({ param: { id: seriesId } }),
      ).then((series) => ({
        ...series,
        posterUrl: base === '/' ? series.posterUrl : apiUrl(base, series.posterUrl),
        seasons: series.seasons.map((season) => ({ ...season, episodes: media(season.episodes) })),
      })),
    continueWatching: () =>
      json<ContinueWatching[]>('/api/progress', rpc.api.progress.$get()).then((list) =>
        list.map((entry) => ({ ...entry, item: withBase(base, entry.item) })),
      ),
    progress: (itemId) =>
      json<PlaybackProgress | null>(
        `/api/items/${itemId}/progress`,
        item.progress.$get({ param: { id: itemId } }),
      ),
    saveProgress: async (itemId, positionSec, durationSec) => {
      // keepalive lets the last save finish even if the app is closing.
      await json<PlaybackProgress>(
        `/api/items/${itemId}/progress`,
        item.progress.$put(
          { param: { id: itemId }, json: { positionSec, durationSec } },
          { init: { keepalive: true } },
        ),
      );
    },
    streamUrl: (media) => stream(media.id),
    tvUrl: (media) => {
      const url = media.tv?.url;
      if (url) return apiUrl(base, url);
      return mediaUrl(rpc, (c) => c.api.items[':id'].tv.$url({ param: { id: media.id } }));
    },
    transcodeUrl: (media, startSec, copyVideo, container) =>
      mediaUrl(rpc, (c) =>
        c.api.items[':id'].transcode.$url({
          param: { id: media.id },
          query: {
            start: String(copyVideo ? Math.round(startSec * 1000) / 1000 : Math.floor(startSec)),
            ...(copyVideo ? { video: 'copy' } : {}),
            ...(container === 'ts' ? { container: 'ts' } : {}),
            cid: CLIENT_ID,
          },
        }),
      ),
    remuxStart: (media, atSec, minSec) =>
      json<RemuxStart>(
        `/api/items/${media.id}/remux-start`,
        item['remux-start'].$get({
          param: { id: media.id },
          query: {
            at: String(Math.round(atSec * 1000) / 1000),
            ...(minSec !== undefined ? { min: String(Math.round(minSec * 1000) / 1000) } : {}),
          },
        }),
      ),
    photoUrl: (media) => stream(media.id),
    subtitleText: async (media, track) => {
      const path = `/api/items/${media.id}/subtitles/${track.id}.vtt`;
      const response = await item.subtitles[':file'].$get({
        param: { id: media.id, file: `${track.id}.vtt` },
      });
      if (!response.ok) throw new Error(`${path} failed: ${response.status}`);
      return response.text();
    },
  };
}

// VITE_USE_MOCK=true serves generated data; anything else talks to the server's /api.
export function mockRequested(env: Record<string, string | undefined> = import.meta.env): boolean {
  return env.VITE_USE_MOCK === 'true';
}

export const api: OrcflixApi = mockRequested() ? createMockApi() : createHttpApi();
