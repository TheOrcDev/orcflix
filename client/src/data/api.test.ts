import type { MediaItem } from '@orcflix/shared';
import { describe, expect, it } from 'vitest';
import { createClient } from '../api/client';
import { createHttpApi } from './api';

function recording(body: unknown, status = 200) {
  const urls: string[] = [];
  const requests: Request[] = [];
  const rpc = createClient('http://orcflix.test', {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      urls.push(url.pathname + url.search);
      requests.push(request);
      return Response.json(body, { status });
    },
  });
  return { api: createHttpApi(rpc), urls, requests };
}

const item: MediaItem = {
  id: 'go pro',
  categoryId: 'gopro',
  title: 'Go pro',
  kind: 'video',
  posterUrl: '/api/items/go%20pro/poster',
  sizeBytes: 1,
  addedAt: '2026-11-30T00:00:00.000Z',
};

describe('HTTP data layer', () => {
  it('loads categories, items and recent through the RPC client', async () => {
    const { api, urls } = recording([]);
    await api.categories();
    await api.items('go pro');
    await api.recent(5);
    expect(urls).toEqual([
      '/api/categories',
      '/api/categories/go%20pro/items',
      '/api/recent?limit=5',
    ]);
  });

  it('throws on an error status', async () => {
    const { api } = recording({ error: 'category not found' }, 404);
    await expect(api.items('nope')).rejects.toThrow('/api/categories/nope/items failed: 404');
  });

  it('loads Continue Watching from /api/progress', async () => {
    const entry = { item, itemId: item.id, positionSec: 30, durationSec: 60, finished: false };
    const { api, urls } = recording([entry]);
    expect(await api.continueWatching()).toEqual([entry]);
    expect(urls).toEqual(['/api/progress']);
  });

  it('reads and saves one item’s progress', async () => {
    const { api, urls, requests } = recording(null);
    expect(await api.progress('go pro')).toBeNull();
    await api.saveProgress('go pro', 12.5, 60);
    expect(urls).toEqual(['/api/items/go%20pro/progress', '/api/items/go%20pro/progress']);
    expect(requests[1].method).toBe('PUT');
    expect(await requests[1].json()).toEqual({ positionSec: 12.5, durationSec: 60 });
  });

  it('builds media URLs on the server origin', () => {
    const { api } = recording(null);
    expect(api.streamUrl(item)).toBe('http://orcflix.test/api/items/go%20pro/stream');
    expect(api.transcodeUrl(item, 90.8)).toMatch(
      /^http:\/\/orcflix\.test\/api\/items\/go%20pro\/transcode\?start=90&cid=[a-z0-9-]+$/i,
    );
    expect(api.transcodeUrl(item, 30, true)).toMatch(
      /^http:\/\/orcflix\.test\/api\/items\/go%20pro\/transcode\?start=30&video=copy&cid=[a-z0-9-]+$/i,
    );
    expect(api.transcodeUrl(item, 30, true, 'ts')).toMatch(
      /^http:\/\/orcflix\.test\/api\/items\/go%20pro\/transcode\?start=30&video=copy&container=ts&cid=[a-z0-9-]+$/i,
    );
  });

  it('builds same-origin media paths for the default client', () => {
    const api = createHttpApi(createClient('/'));
    expect(api.streamUrl(item)).toBe('/api/items/go%20pro/stream');
    expect(api.transcodeUrl(item, 0)).toMatch(
      /^\/api\/items\/go%20pro\/transcode\?start=0&cid=[a-z0-9-]+$/i,
    );
    expect(api.photoUrl(item)).toBe('/api/items/go%20pro/stream');
  });
});
