import type { ApiError, Category, MediaItem } from '@orcflix/shared';
import { describe, expect, it } from 'vitest';
import { client, createClient } from './client';

const category: Category = {
  id: 'movies',
  label: 'Movies',
  icon: 'film',
  kind: 'movies',
  posterShape: 'wide',
  itemCount: 0,
};

/** A client whose fetch records the request and answers with `body`. */
function recording(body: unknown, status = 200) {
  const calls: Request[] = [];
  const api = createClient('http://orcflix.test', {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(new Request(input, init));
      return Response.json(body, { status });
    },
  });
  return { api, calls };
}

describe('Hono RPC client', () => {
  it('defaults to same-origin and exposes the API routes', () => {
    expect(typeof client.api.categories.$get).toBe('function');
    expect(typeof client.api.rescan.$post).toBe('function');
  });

  it('calls /api/categories and types the JSON as Category[]', async () => {
    const { api, calls } = recording([category]);
    const res = await api.api.categories.$get();
    const cats: Category[] = await res.json(); // compile-time check against the server's types
    expect(cats).toEqual([category]);
    expect(new URL(calls[0].url).pathname).toBe('/api/categories');
  });

  it('fills path params and the typed ?limit= query', async () => {
    const { api, calls } = recording([]);
    const items = await api.api.categories[':id'].items.$get({ param: { id: 'go pro' } });
    const list: MediaItem[] = items.ok ? await items.json() : [];
    expect(list).toEqual([]);
    await api.api.recent.$get({ query: { limit: '5' } });
    expect(calls.map((r) => new URL(r.url).pathname + new URL(r.url).search)).toEqual([
      '/api/categories/go%20pro/items',
      '/api/recent?limit=5',
    ]);
  });

  it('types 404 bodies as ApiError', async () => {
    const { api } = recording({ error: 'item not found' }, 404);
    const res = await api.api.items[':id'].$get({ param: { id: 'nope' } });
    expect(res.status).toBe(404);
    if (res.status === 404) {
      const err: ApiError = await res.json();
      expect(err.error).toBe('item not found');
    }
  });
});
