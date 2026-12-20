import type { MediaItem } from '@orcflix/shared';
import { describe, expect, it, vi } from 'vitest';
import { createClient } from '../api/client';
import { createHttpApi } from '../data/api';
import { apiUrl, resolveApiBase } from './api-base';
import { exitToSystem, isWebOS, type WebOSWindow } from './webos';

describe('resolveApiBase', () => {
  it('is same-origin in the browser (dev proxy, tests)', () => {
    expect(resolveApiBase({ MODE: 'development' })).toBe('/');
    expect(resolveApiBase({ MODE: 'production', VITE_API_BASE: '' })).toBe('/');
    expect(resolveApiBase({ MODE: 'test', VITE_API_BASE: '  ' })).toBe('/');
  });

  it('has no default server in the webOS build: VITE_API_BASE is required', () => {
    expect(() => resolveApiBase({ MODE: 'webos' })).toThrow(/VITE_API_BASE is required/);
    expect(() => resolveApiBase({ MODE: 'webos', VITE_API_BASE: ' ' })).toThrow(/required/);
  });

  it('takes VITE_API_BASE, without a trailing slash', () => {
    expect(resolveApiBase({ MODE: 'webos', VITE_API_BASE: 'http://127.0.0.1:3091/' })).toBe(
      'http://127.0.0.1:3091',
    );
    expect(resolveApiBase({ MODE: 'development', VITE_API_BASE: 'https://tv.lan/orcflix//' })).toBe(
      'https://tv.lan/orcflix',
    );
    expect(resolveApiBase({ MODE: 'webos', VITE_API_BASE: '/' })).toBe('/');
  });

  it('rejects anything that is not / or an http(s) URL', () => {
    expect(() => resolveApiBase({ VITE_API_BASE: '192.0.2.10:3001' })).toThrow(/VITE_API_BASE/);
    expect(() => resolveApiBase({ VITE_API_BASE: 'file:///api' })).toThrow(/VITE_API_BASE/);
    expect(() => resolveApiBase({ VITE_API_BASE: 'api' })).toThrow(/VITE_API_BASE/);
  });
});

describe('apiUrl', () => {
  it('prefixes server paths with an absolute base', () => {
    expect(apiUrl('http://192.0.2.10:3001', '/api/items/a/poster')).toBe(
      'http://192.0.2.10:3001/api/items/a/poster',
    );
  });

  it('leaves same-origin builds and absolute URLs alone', () => {
    expect(apiUrl('/', '/api/items/a/poster')).toBe('/api/items/a/poster');
    expect(apiUrl('http://h:1', 'data:image/svg+xml,x')).toBe('data:image/svg+xml,x');
    expect(apiUrl('http://h:1', 'http://other/x.png')).toBe('http://other/x.png');
    expect(apiUrl('http://h:1', '//cdn/x.png')).toBe('//cdn/x.png');
  });
});

describe('HTTP data layer with an absolute API base (TV app)', () => {
  const base = 'http://192.0.2.10:3001';
  const item: MediaItem = {
    id: 'clip',
    categoryId: 'movies',
    title: 'Clip',
    kind: 'video',
    posterUrl: '/api/items/clip/poster',
    sizeBytes: 1,
    addedAt: '2026-11-30T00:00:00.000Z',
    subtitles: [
      {
        id: 'en',
        lang: 'en',
        label: 'English',
        format: 'srt',
        url: '/api/items/clip/subtitles/en.vtt',
      },
    ],
  };

  function tvApi(body: unknown) {
    const urls: string[] = [];
    const rpc = createClient(base, {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        urls.push(new Request(input, init).url);
        return Response.json(body);
      },
    });
    return { api: createHttpApi(rpc, base), urls };
  }

  it('calls the backend by absolute URL', async () => {
    const { api, urls } = tvApi([]);
    await api.categories();
    expect(urls).toEqual([`${base}/api/categories`]);
  });

  it('makes poster and subtitle URLs absolute (file:// cannot resolve /api/...)', async () => {
    const { api } = tvApi([item]);
    const [loaded] = await api.items('movies');
    expect(loaded.posterUrl).toBe(`${base}/api/items/clip/poster`);
    expect(loaded.subtitles?.[0].url).toBe(`${base}/api/items/clip/subtitles/en.vtt`);
    expect(item.posterUrl).toBe('/api/items/clip/poster'); // the response is not mutated

    const [recent] = await tvApi([item]).api.recent();
    expect(recent.posterUrl).toBe(`${base}/api/items/clip/poster`);

    const entry = { item, itemId: item.id, positionSec: 30, durationSec: 60, finished: false };
    const [watching] = await tvApi([entry]).api.continueWatching();
    expect(watching.item.posterUrl).toBe(`${base}/api/items/clip/poster`);
    expect(watching.positionSec).toBe(30);
  });

  it('builds absolute stream and transcode URLs', () => {
    const { api } = tvApi([]);
    expect(api.streamUrl(item)).toBe(`${base}/api/items/clip/stream`);
    expect(
      api.transcodeUrl(item, 61.7).startsWith(`${base}/api/items/clip/transcode?start=61&cid=`),
    ).toBe(true);
  });
});

const DESKTOP_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
const LG_UA =
  'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/94.0.4606.128 Safari/537.36 WebAppManager';

const win = (extra: Partial<WebOSWindow> = {}, userAgent = DESKTOP_UA): WebOSWindow => ({
  navigator: { userAgent },
  ...extra,
});

describe('isWebOS', () => {
  it('detects the TV by PalmSystem or the Web0S user agent', () => {
    expect(isWebOS(win({ PalmSystem: {} }))).toBe(true);
    expect(isWebOS(win({}, LG_UA))).toBe(true);
    expect(isWebOS(win({}, 'Mozilla/5.0 (webOS/1.0; ...)'))).toBe(true);
  });

  it('is false in a desktop browser', () => {
    expect(isWebOS(win())).toBe(false);
    expect(isWebOS(window as unknown as WebOSWindow)).toBe(false); // jsdom
  });
});

describe('exitToSystem', () => {
  it('calls PalmSystem.platformBack on the TV', () => {
    const PalmSystem = { platformBack: vi.fn() };
    expect(exitToSystem(win({ PalmSystem }, LG_UA))).toBe(true);
    expect(PalmSystem.platformBack).toHaveBeenCalledOnce();
  });

  it('prefers webOS.platformBack (webOSTV.js) when present', () => {
    const PalmSystem = { platformBack: vi.fn() };
    const webOS = { platformBack: vi.fn() };
    expect(exitToSystem(win({ PalmSystem, webOS }, LG_UA))).toBe(true);
    expect(webOS.platformBack).toHaveBeenCalledOnce();
    expect(PalmSystem.platformBack).not.toHaveBeenCalled();
  });

  it('does nothing in a desktop browser', () => {
    const webOS = { platformBack: vi.fn() };
    expect(exitToSystem(win({ webOS }))).toBe(false);
    expect(webOS.platformBack).not.toHaveBeenCalled();
    expect(exitToSystem(win())).toBe(false);
  });
});
