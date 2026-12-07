import { createContext, use } from 'react';
import type { Album, Category, LibraryTile, MediaItem, Series } from '@orcflix/shared';
import { api as defaultApi, type OrcflixApi, type WatchProgress } from './api';

export interface HomeData {
  categories: Category[];
  // Movies and series as tiles (one per series).
  itemsByCategory: Map<string, LibraryTile[]>;
  recent: LibraryTile[];
  continueWatching: WatchProgress[];
}

export const RECENT_LIMIT = 20;

// One promise per request, so `use()` sees the same promise across renders and Suspense retries.
export function createResources(api: OrcflixApi) {
  const cache = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    let promise = cache.get(key) as Promise<T> | undefined;
    if (!promise) {
      promise = load();
      promise.catch(() => cache.delete(key));
      cache.set(key, promise);
    }
    return promise;
  };

  const categories = () => once('categories', () => api.categories());
  const items = (categoryId: string) => once(`items:${categoryId}`, () => api.items(categoryId));
  const tiles = (categoryId: string) => once(`tiles:${categoryId}`, () => api.tiles(categoryId));
  // A new `version` reloads it (episode progress and up next, after playback).
  const series = (seriesId: string, version = 0) =>
    once(`series:${seriesId}:${version}`, () => api.series(seriesId));
  const album = (categoryId: string, albumId: string) =>
    once(`album:${categoryId}:${albumId}`, () => api.album(categoryId, albumId));

  return {
    source: api.source,
    api,
    categories,
    items,
    tiles,
    series,
    album,
    // Everything Home shows, loaded in parallel so the rows appear together. A new `version`
    // reloads it (Continue Watching after playback); category lists stay cached, so rows keep
    // their items and focus.
    home: (version = 0) =>
      once(`home:${version}`, async (): Promise<HomeData> => {
        const list = await categories();
        const [recent, continueWatching, ...lists] = await Promise.all([
          api.recentTiles(RECENT_LIMIT),
          api.continueWatching(),
          ...list.map((category) => tiles(category.id)),
        ] as const);
        return {
          categories: list,
          itemsByCategory: new Map(list.map((category, i) => [category.id, lists[i]])),
          recent,
          continueWatching,
        };
      }),
  };
}

export type Resources = ReturnType<typeof createResources>;

export const defaultResources = createResources(defaultApi);
export const ResourcesContext = createContext<Resources>(defaultResources);

export function useCategories(): Category[] {
  return use(use(ResourcesContext).categories());
}

export function useItems(categoryId: string): MediaItem[] {
  return use(use(ResourcesContext).items(categoryId));
}

export function useTiles(categoryId: string): LibraryTile[] {
  return use(use(ResourcesContext).tiles(categoryId));
}

export function useSeries(seriesId: string, version = 0): Series {
  return use(use(ResourcesContext).series(seriesId, version));
}

export function useAlbum(categoryId: string, albumId: string): Album {
  return use(use(ResourcesContext).album(categoryId, albumId));
}

export function useHomeData(version = 0): HomeData {
  return use(use(ResourcesContext).home(version));
}

export function useDataSource(): OrcflixApi['source'] {
  return use(ResourcesContext).source;
}
