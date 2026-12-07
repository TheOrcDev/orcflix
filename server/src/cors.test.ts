import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MediaItem } from '@orcflix/shared';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { buildApp, type OrcflixApp } from './app.js';
import { loadConfig } from './config.js';
import { corsOrigins, DEFAULT_CORS_ORIGINS } from './cors.js';
import { writeFakeLibrary } from './dev/fake-media.js';

const TV = 'null'; // file:// pages (the packaged webOS app) send `Origin: null`
const DEV = 'http://localhost:5173';

let root: string;
let app: OrcflixApp;
let movie: MediaItem;

const req = (url: string, origin?: string, init: RequestInit = {}) =>
  app.app.request(url, {
    ...init,
    headers: { ...(origin ? { origin } : {}), ...(init.headers as Record<string, string>) },
  });

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'orcflix-cors-'));
  const media = path.join(root, 'media');
  await writeFakeLibrary(
    media,
    [{ rel: 'Movies/Clip.mp4', kind: 'video', pattern: 'testsrc', seconds: 1, ageDays: 1 }],
    { width: 160, height: 90 },
  );
  await writeFile(
    path.join(media, 'Movies', 'Clip.en.srt'),
    '1\n00:00:00,000 --> 00:00:01,000\nHi\n',
  );
  app = buildApp(loadConfig({ MEDIA_ROOT: media, DATA_DIR: path.join(root, 'data') }), {
    overrides: {},
  });
  [movie] = (await (await req('/api/categories/movies/items')).json()) as MediaItem[];
});

afterAll(async () => {
  app.transcoder.killAll();
  await rm(root, { recursive: true, force: true });
});

describe('CORS_ORIGINS', () => {
  it('defaults to the TV app (null, file://) and the dev server origins', () => {
    expect(corsOrigins({})).toEqual(DEFAULT_CORS_ORIGINS);
    expect(DEFAULT_CORS_ORIGINS).toContain('null');
    expect(DEFAULT_CORS_ORIGINS).toContain('file://');
    expect(DEFAULT_CORS_ORIGINS).toContain('http://localhost:5173');
    expect(
      DEFAULT_CORS_ORIGINS.some((o) => /\d+\.\d+\.\d+\.\d+/.test(o) && !o.includes('127.0.0.1')),
    ).toBe(false);
    expect(DEFAULT_CORS_ORIGINS).not.toContain('*');
  });

  it('parses a comma-separated list, trimming spaces and trailing slashes', () => {
    expect(corsOrigins({ CORS_ORIGINS: ' null , http://tv.lan:8080/ ,file:,' })).toEqual([
      'null',
      'http://tv.lan:8080',
      'file://',
    ]);
    expect(loadConfig({ CORS_ORIGINS: 'null' }).corsOrigins).toEqual(['null']);
  });
});

describe('CORS on /api', () => {
  it('echoes the TV app origin on JSON routes, never *', async () => {
    const res = await req('/api/categories', TV);
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('null');
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    expect(res.headers.get('vary')).toContain('Origin');
  });

  it('allows the LAN dev server and file://', async () => {
    expect((await req('/api/health', DEV)).headers.get('access-control-allow-origin')).toBe(DEV);
    expect((await req('/api/health', 'file://')).headers.get('access-control-allow-origin')).toBe(
      'file://',
    );
  });

  it('sends no CORS header to other origins or same-origin requests', async () => {
    const other = await req('/api/categories', 'https://evil.example');
    expect(other.status).toBe(200);
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
    expect((await req('/api/categories')).headers.get('access-control-allow-origin')).toBeNull();
  });

  it('answers the preflight for saving progress (PUT + JSON)', async () => {
    const res = await req(`/api/items/${movie.id}/progress`, TV, {
      method: 'OPTIONS',
      headers: {
        'access-control-request-method': 'PUT',
        'access-control-request-headers': 'content-type',
        'access-control-request-private-network': 'true',
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('null');
    expect(res.headers.get('access-control-allow-methods')).toContain('PUT');
    expect(res.headers.get('access-control-allow-headers')).toBe('content-type');
    expect(res.headers.get('access-control-allow-private-network')).toBe('true');
    expect(res.headers.get('access-control-max-age')).toBe('600');
  });

  it('refuses the preflight from other origins', async () => {
    const res = await req(`/api/items/${movie.id}/progress`, 'https://evil.example', {
      method: 'OPTIONS',
      headers: {
        'access-control-request-method': 'PUT',
        'access-control-request-private-network': 'true',
      },
    });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('access-control-allow-private-network')).toBeNull();
  });

  it('covers ranged streams and exposes the range headers', async () => {
    const res = await req(`/api/items/${movie.id}/stream`, TV, { headers: { range: 'bytes=0-9' } });
    expect(res.status).toBe(206);
    expect(res.headers.get('access-control-allow-origin')).toBe('null');
    expect(res.headers.get('access-control-expose-headers')).toContain('Content-Range');
    expect(res.headers.get('content-range')).toMatch(/^bytes 0-9\//);
    expect((await res.arrayBuffer()).byteLength).toBe(10);
  });

  it('covers posters, subtitles and transcodes', async () => {
    const poster = await req(movie.posterUrl, TV);
    expect(poster.status).toBe(200);
    expect(poster.headers.get('access-control-allow-origin')).toBe('null');

    const subtitle = await req(movie.subtitles![0].url, TV);
    expect(subtitle.status).toBe(200);
    expect(subtitle.headers.get('access-control-allow-origin')).toBe('null');

    const abort = new AbortController();
    const transcode = await req(`/api/items/${movie.id}/transcode?start=0`, TV, {
      signal: abort.signal,
    });
    expect(transcode.status).toBe(200);
    expect(transcode.headers.get('access-control-allow-origin')).toBe('null');
    expect(transcode.headers.get('access-control-expose-headers')).toContain('X-Transcode-Start');
    abort.abort();
    await transcode.body?.cancel();
  });

  it('covers JSON errors too', async () => {
    const res = await req('/api/items/nope', TV);
    expect(res.status).toBe(404);
    expect(res.headers.get('access-control-allow-origin')).toBe('null');
  });
});
