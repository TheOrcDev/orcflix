import { createHash, randomBytes } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  existsSync,
  utimesSync,
  symlinkSync,
} from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MediaItem } from '@orcflix/shared';
import { afterEach, beforeAll, afterAll, describe, expect, it } from 'bun:test';
import { buildApp, type OrcflixApp } from './app.js';
import { loadConfig } from './config.js';
import { FakeDrive } from './dev/fake-drive.js';
import { DRIVE_SCOPE, tokenFileFor, writeStoredToken } from './drive/auth.js';
import { createDriveSource } from './drive/index.js';
import type { DriveSource } from './drive/source.js';
import { MediaActivity } from './media/activity.js';
import { CacheBudget } from './media/cache-budget.js';
import { run } from './media/ffmpeg.js';
import { MediaCache } from './media/media-cache.js';

const dirs: string[] = [];
const budgets: CacheBudget[] = [];
const apps: Array<{ app: OrcflixApp; source: DriveSource }> = [];

function dir(): string {
  const d = mkdtempSync(path.join(tmpdir(), 'orcflix-budget-'));
  dirs.push(d);
  return d;
}
function make(d: string, maxBytes: number, intervalMs = 0): CacheBudget {
  const b = new CacheBudget({ dataDir: d, maxBytes, intervalMs, log: () => {}, warn: () => {} });
  budgets.push(b);
  return b;
}
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function name(kind: 'media-cache' | 'renditions' | 'stream-cache', id: string, suffix?: string) {
  const base = `${hash(id)}-${hash(id + 'v').slice(0, 16)}`;
  if (kind === 'media-cache') return base + (suffix ?? '.mp4');
  if (kind === 'stream-cache') return base + (suffix ?? '.head');
  return `${id}-${hash(id).slice(0, 16)}-f1${suffix ?? '.mp4'}`;
}
function put(
  d: string,
  kind: 'media-cache' | 'renditions' | 'stream-cache',
  id: string,
  size: number,
  age = 0,
  suffix?: string,
): string {
  const folder = path.join(d, kind);
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, name(kind, id, suffix));
  writeFileSync(file, Buffer.alloc(size, 1));
  const at = new Date(Date.now() - 60_000 + age * 1000);
  utimesSync(file, at, at);
  return file;
}

afterEach(() => {
  for (const { app, source } of apps.splice(0)) {
    app.transcoder.killAll();
    app.cacheBudget.close();
    source.close();
  }
  for (const b of budgets.splice(0)) b.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('shared cache budget', () => {
  it('defaults to 100 GB and reads ORCFLIX_CACHE_MAX_BYTES', () => {
    expect(loadConfig({}).cacheMaxBytes).toBe(100_000_000_000);
    expect(loadConfig({ ORCFLIX_CACHE_MAX_BYTES: '123456' }).cacheMaxBytes).toBe(123_456);
    expect(loadConfig({ ORCFLIX_CACHE_MAX_BYTES: '0' }).cacheMaxBytes).toBe(0);
    expect(() => loadConfig({ ORCFLIX_CACHE_MAX_BYTES: '-1' })).toThrow();
    expect(() => loadConfig({ ORCFLIX_CACHE_MAX_BYTES: '100GB' })).toThrow();
    expect(loadConfig({}).mediaCachePrefetch).toBe(false);
    expect(loadConfig({ MEDIA_CACHE_PREFETCH: '1' }).mediaCachePrefetch).toBe(true);
  });

  it('evicts the least recently used files across all three caches before a write', async () => {
    const d = dir();
    const media = put(d, 'media-cache', 'a', 16_384, 1);
    const rendition = put(d, 'renditions', 'b', 16_384, 2);
    mkdirSync(path.join(d, 'renditions'), { recursive: true });
    const sidecar = rendition.replace(/\.mp4$/, '.json');
    writeFileSync(sidecar, '{}');
    const at = new Date(Date.now() - 58_000);
    utimesSync(sidecar, at, at);
    const stream = put(d, 'stream-cache', 'c', 16_384, 3);
    const b = make(d, 65_536);
    expect(b.use(media)).toBe(true);
    const next = path.join(d, 'stream-cache', name('stream-cache', 'd'));
    const reservation = b.reserve([next], 20_480);
    expect(reservation).not.toBeNull();
    expect(existsSync(rendition)).toBe(false);
    expect(existsSync(rendition.replace(/\.mp4$/, '.json'))).toBe(false);
    expect(existsSync(media)).toBe(true);
    reservation!.release();
    expect(b.status().bytes).toBeLessThanOrEqual(65_536);
    expect(existsSync(stream)).toBe(true);
  });

  it('remembers the order of use after a restart', async () => {
    const d = dir();
    const a = put(d, 'media-cache', 'a', 32_768, 1);
    const c = put(d, 'stream-cache', 'c', 32_768, 2);
    const first = make(d, 65_536);
    first.use(a);
    await Bun.sleep(30);
    first.close();
    const second = make(d, 65_536);
    const r = second.reserve([path.join(d, 'media-cache', name('media-cache', 'e'))], 32_768);
    expect(r).not.toBeNull();
    expect(existsSync(a)).toBe(true);
    expect(existsSync(c)).toBe(false);
    r!.release();
  });

  it('never evicts files being read or written, and counts reservations before writing', () => {
    const d = dir();
    const a = put(d, 'media-cache', 'a', 32_768, 1);
    const b = make(d, 65_536);
    const read1 = b.pin(a);
    const read2 = b.pin(a);
    const writing = path.join(d, 'media-cache', name('media-cache', 'b'));
    const w = b.reserve([writing], 32_768)!;
    expect(w).not.toBeNull();
    const third = path.join(d, 'stream-cache', name('stream-cache', 'c'));
    expect(b.reserve([third], 32_768)).toBeNull();
    expect(existsSync(a)).toBe(true);
    read1();
    read1(); // releasing twice does not release another reader
    expect(b.inUse(a)).toBe(true);
    read2();
    const r = b.reserve([third], 32_768);
    expect(r).not.toBeNull();
    expect(existsSync(a)).toBe(false);
    expect(b.inUse(writing)).toBe(true);
    r!.release();
    w.release();
  });

  it('enforces a lower cap at startup and periodically, refusing entries larger than the cap', async () => {
    const d = dir();
    const a = put(d, 'media-cache', 'a', 32_768, 1);
    const c = put(d, 'stream-cache', 'c', 32_768, 2);
    const b = make(d, 32_768, 20);
    expect(existsSync(a)).toBe(false);
    expect(existsSync(c)).toBe(true);
    expect(b.reserve([path.join(d, 'media-cache', name('media-cache', 'z'))], 65_536)).toBeNull();
    expect(existsSync(c)).toBe(true);
    const release = b.pin(c);
    put(d, 'media-cache', 'extra', 32_768, 3);
    await Bun.sleep(80);
    expect(b.status().bytes).toBeLessThanOrEqual(32_768);
    expect(existsSync(c)).toBe(true);
    release();
  });

  it('cleans stale partials and orphans, keeping recent resumable media downloads', () => {
    const d = dir();
    const old = put(d, 'media-cache', 'old', 100, 0, '.mp4.part');
    const longAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    utimesSync(old, longAgo, longAgo);
    const recent = put(d, 'media-cache', 'recent', 100, 0, '.mp4.part');
    const rendition = put(d, 'renditions', 'r', 100, 0, '.part.mp4');
    const orphan = put(d, 'renditions', 'o', 100, 0);
    const stream = put(d, 'stream-cache', 's', 100, 0, '.head.123.part');
    make(d, 1_000_000);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(rendition)).toBe(false);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(stream)).toBe(false);
  });

  it('never touches media, unknown files or symlink targets', () => {
    const d = dir();
    mkdirSync(path.join(d, 'media'));
    const original = path.join(d, 'media', 'original.mp4');
    writeFileSync(original, randomBytes(32_768));
    const cached = put(d, 'media-cache', 'a', 16_384);
    const unknown = path.join(d, 'media-cache', 'notes.txt');
    writeFileSync(unknown, 'keep');
    const link = path.join(d, 'media-cache', name('media-cache', 'link'));
    symlinkSync(original, link);
    const b = make(d, 0);
    expect(existsSync(cached)).toBe(false);
    expect(existsSync(original)).toBe(true);
    expect(existsSync(unknown)).toBe(true);
    expect(existsSync(link)).toBe(true);
    expect(() => b.reserve([original], 10)).toThrow();
  });

  it('keeps media cache indexes in step with eviction and external deletion', async () => {
    const d = dir();
    const b = make(d, 65_536);
    const data = new Map([
      ['a', new Uint8Array(randomBytes(32_768))],
      ['b', new Uint8Array(randomBytes(32_768))],
    ]);
    const cache = new MediaCache({
      dir: path.join(d, 'media-cache'),
      maxBytes: 1_000_000,
      budget: b,
      onDemand: true,
      log: () => {},
      open: async (ref, range) => {
        const bytes = data.get(ref)!;
        const start = range?.start ?? 0;
        const end = range?.end ?? bytes.length - 1;
        return new Response(bytes.slice(start, end + 1), {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${bytes.length}` },
        });
      },
    });
    const files = [...data].map(([ref, bytes]) => ({
      ref,
      name: `${ref}.mp4`,
      size: bytes.length,
      version: 'v1',
    }));
    await cache.sync(files);
    await cache.idle();
    expect(cache.status().files).toBe(0);
    cache.prioritize('a');
    await cache.idle();
    cache.prioritize('b');
    await cache.idle();
    expect(cache.blob('a')).not.toBeNull();
    expect(cache.status().files).toBe(2);

    const r = b.reserve([path.join(d, 'stream-cache', name('stream-cache', 's'))], 32_768)!;
    expect(cache.blob('b')).toBeNull();
    expect(cache.blob('a')).not.toBeNull();
    r.release();
    const p = cache.pathFor('a')!;
    rmSync(p);
    expect(cache.blob('a')).toBeNull();
    expect(cache.status().files).toBe(0);

    // A scan does not download evicted videos again.
    await cache.sync(files);
    await cache.idle();
    expect(cache.status().files).toBe(0);
  });
});

describe('on-demand caching in the app', () => {
  let drive: FakeDrive;
  let clip: Uint8Array;
  const generated = mkdtempSync(path.join(tmpdir(), 'orcflix-budget-video-'));

  beforeAll(async () => {
    const out = path.join(generated, 'clip.mkv');
    await run('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=25',
      '-t',
      '2',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      out,
    ]);
    clip = new Uint8Array(await Bun.file(out).arrayBuffer());
    drive = new FakeDrive().start();
    const rootFolder = drive.folder('My Videos');
    const folder = drive.folder('Cartoons', rootFolder);
    await drive.file('One.mkv', folder, new Blob([new Uint8Array(clip)]), {
      mimeType: 'video/x-matroska',
    });
    await drive.file('Two.mkv', folder, new Blob([new Uint8Array(clip)]), {
      mimeType: 'video/x-matroska',
    });
  });
  afterAll(() => {
    drive?.stop();
    rmSync(generated, { recursive: true, force: true });
  });

  it('streams the first play, caches only played videos, and pins files until the response ends', async () => {
    const d = dir();
    const config = loadConfig({
      MEDIA_SOURCE: 'drive',
      DATA_DIR: d,
      DRIVE_CLIENT_ID: drive.clientId,
      DRIVE_CLIENT_SECRET: drive.clientSecret,
      STREAM_CACHE_MB: '0',
    });
    await writeStoredToken(tokenFileFor(d), {
      refreshToken: drive.refreshToken,
      scope: DRIVE_SCOPE,
      savedAt: new Date().toISOString(),
    });
    const source = createDriveSource(config, { ...drive.endpoints, baseDelayMs: 5 });
    let now = 0;
    const app = buildApp(config, {
      source,
      overrides: {},
      activity: new MediaActivity(1000, () => now),
      mediaCache: { pollMs: 5 },
      renditions: { preset: 'ultrafast', threads: 2, nice: false },
      cacheIntervalMs: 0,
    });
    apps.push({ app, source });
    await app.catalog.rescan();
    await app.catalog.probesSettled();
    await Bun.sleep(30);
    await app.catalog.rescan();
    await app.mediaCache!.idle();
    await app.renditions!.idle();
    expect(app.mediaCache!.status().files).toBe(0);
    expect(app.renditions!.made).toBe(0);

    const categories = await app.catalog.categories();
    const items = (await app.catalog.items(categories[0].id)) as MediaItem[];
    const item = items.find((i) => i.title === 'One') ?? items[0];
    const head = await app.app.request(`/api/items/${item.id}/stream`, { method: 'HEAD' });
    expect(head.status).toBe(200);

    const first = await app.app.request(`/api/items/${item.id}/stream`, {
      headers: { range: 'bytes=0-99' },
    });
    expect(first.status).toBe(206);
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(clip.slice(0, 100));
    now = 5000;
    await Bun.sleep(30);
    await app.mediaCache!.idle();
    await app.renditions!.idle();
    expect(await readdir(path.join(d, 'media-cache'))).toHaveLength(1);
    expect(app.renditions!.made).toBe(1);

    const cached = await app.app.request(`/api/items/${item.id}/stream`);
    expect(app.cacheBudget.status().pinned).toBeGreaterThan(0);
    expect(Buffer.from(await cached.arrayBuffer()).equals(Buffer.from(clip))).toBe(true);
    expect(app.cacheBudget.status().pinned).toBe(0);

    const tv = await app.app.request(`/api/items/${item.id}/tv`, {
      headers: { range: 'bytes=0-99' },
    });
    expect(tv.status).toBe(206);
    expect(app.cacheBudget.status().pinned).toBeGreaterThan(0);
    await tv.body!.cancel();
    expect(app.cacheBudget.status().pinned).toBe(0);

    // Remove the cached originals as if evicted: playing the TV version must not copy again.
    for (const f of await readdir(path.join(d, 'media-cache'))) {
      app.cacheBudget.discard(path.join(d, 'media-cache', f));
    }
    now = 10_000;
    const again = await app.app.request(`/api/items/${item.id}/tv`);
    await again.arrayBuffer();
    await Bun.sleep(30);
    await app.mediaCache!.idle();
    expect(await readdir(path.join(d, 'media-cache'))).toHaveLength(0);
    const entry = await app.catalog.entry(item.id);
    expect(entry!.item.tv).toBeDefined();

    for (const f of await readdir(path.join(d, 'renditions'))) {
      if (f.endsWith('.json')) continue;
      app.cacheBudget.discard(path.join(d, 'renditions', f));
    }
    expect(entry!.item.tv).toBeUndefined();
  });
});
