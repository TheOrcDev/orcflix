import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MediaItem } from '@orcflix/shared';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { FakeDrive } from './dev/fake-drive.js';
import { DRIVE_SCOPE, tokenFileFor, writeStoredToken } from './drive/auth.js';
import { createDriveSource } from './drive/index.js';
import { MediaActivity } from './media/activity.js';
import { run } from './media/ffmpeg.js';
import { MediaCache, type CachedVideo } from './media/media-cache.js';
import type { RefOpener } from './media/stream-cache.js';

let tmp: string;
beforeAll(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), 'orcflix-media-cache-'));
});
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const md5 = (b: Uint8Array) => createHash('md5').update(b).digest('hex');

function video(ref: string, data: Uint8Array, extra: Partial<CachedVideo> = {}): CachedVideo {
  return {
    ref,
    name: `${ref}.MP4`,
    version: `md5-${md5(data)}`,
    size: data.byteLength,
    durationSec: 10,
    ...extra,
  };
}

/** Ranged reads of in-memory files, in 64 KiB pieces, recording each request. */
function opener(files: Map<string, Uint8Array>, requests: string[], onPiece?: () => void) {
  const open: RefOpener = async (ref, range, signal) => {
    const data = files.get(ref);
    if (!data) return null;
    const start = range?.start ?? 0;
    const end = range?.end ?? data.byteLength - 1;
    requests.push(`${ref} ${start}-${end}`);
    let at = start;
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        if (signal.aborted) return c.error(new Error('aborted'));
        if (at > end) return c.close();
        const n = Math.min(65536, end + 1 - at);
        c.enqueue(data.slice(at, at + n));
        at += n;
        onPiece?.();
        await Bun.sleep(0);
      },
    });
    return new Response(body, {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${end}/${data.byteLength}` },
    });
  };
  return open;
}

let dirs = 0;
const newDir = () => path.join(tmp, `cache-${dirs++}`);

describe('MediaCache', () => {
  it('copies every synced video in order, checks it against the MD5, then serves it', async () => {
    const a = randomBytes(300_000);
    const b = randomBytes(200_000);
    const requests: string[] = [];
    const cache = new MediaCache({
      dir: newDir(),
      maxBytes: 10 << 20,
      open: opener(
        new Map([
          ['a', a],
          ['b', b],
        ]),
        requests,
      ),
      requestBytes: 128 * 1024,
      log: () => {},
    });
    expect(cache.blob('a')).toBeNull();
    await cache.sync([video('b', b), video('a', a)]);
    await cache.idle();
    expect(requests[0]).toStartWith('b 0-');
    expect(requests).toContain('a 262144-299999');
    expect(Buffer.from(await cache.blob('a')!.arrayBuffer())).toEqual(Buffer.from(a));
    expect(Buffer.from(await cache.blob('b')!.arrayBuffer())).toEqual(Buffer.from(b));
    expect(cache.pathFor('a')).toEndWith('.mp4');
    expect(cache.status()).toMatchObject({ files: 2, bytes: 500_000, queued: 0 });
    // Another version (the file changed on Drive) has no copy yet.
    expect(cache.blob('a', 'md5-other')).toBeNull();
  });

  it('stops while something plays and resumes from the same byte', async () => {
    const a = randomBytes(1_000_000);
    const requests: string[] = [];
    let busy = false;
    let pieces = 0;
    const cache = new MediaCache({
      dir: newDir(),
      maxBytes: 10 << 20,
      open: opener(new Map([['a', a]]), requests, () => {
        if (++pieces === 4) busy = true;
      }),
      isBusy: () => busy,
      pollMs: 5,
      log: () => {},
    });
    const done = cache.sync([video('a', a)]).then(() => cache.idle());
    for (let i = 0; i < 200 && !busy; i++) await Bun.sleep(5);
    await Bun.sleep(50);
    expect(requests).toEqual(['a 0-999999']);
    expect(cache.blob('a')).toBeNull();
    busy = false;
    await done;
    // The second read starts at the first byte not written yet (whole 64 KiB pieces here).
    expect(requests).toHaveLength(2);
    const resumeAt = Number(/^a (\d+)-999999$/.exec(requests[1])?.[1]);
    expect(resumeAt).toBeGreaterThan(0);
    expect(resumeAt % 65536).toBe(0);
    expect(Buffer.from(await cache.blob('a')!.arrayBuffer())).toEqual(Buffer.from(a));
  });

  it('continues a .part left by a previous run', async () => {
    const a = randomBytes(400_000);
    const dir = newDir();
    // What an interrupted run leaves: the first 150 000 bytes under the .part name (made here
    // by a run whose source answers nothing).
    const probe = new MediaCache({
      dir,
      maxBytes: 10 << 20,
      open: async () => null,
      log: () => {},
      warn: () => {},
    });
    await probe.sync([video('a', a)]);
    await probe.idle();
    const part = (await readdir(dir)).find((n) => n.endsWith('.part'));
    expect(part).toBeDefined();
    await writeFile(path.join(dir, part!), a.subarray(0, 150_000));
    const requests: string[] = [];
    const cache = new MediaCache({
      dir,
      maxBytes: 10 << 20,
      open: opener(new Map([['a', a]]), requests),
      log: () => {},
    });
    await cache.sync([video('a', a)]);
    await cache.idle();
    expect(requests).toEqual(['a 150000-399999']);
    expect(Buffer.from(await cache.blob('a')!.arrayBuffer())).toEqual(Buffer.from(a));
  });

  it('throws away a copy whose MD5 does not match Drive', async () => {
    const a = randomBytes(100_000);
    const warnings: string[] = [];
    const dir = newDir();
    const cache = new MediaCache({
      dir,
      maxBytes: 10 << 20,
      open: opener(new Map([['a', a]]), []),
      log: () => {},
      warn: (m) => warnings.push(m),
    });
    await cache.sync([video('a', a, { version: `md5-${'0'.repeat(32)}` })]);
    await cache.idle();
    expect(cache.blob('a')).toBeNull();
    expect(cache.failures).toBe(3);
    expect(warnings[0]).toContain('MD5');
    expect(await readdir(dir)).toEqual([]);
  });

  it('drops copies of videos that are gone or changed, and copies the new version', async () => {
    const a = randomBytes(100_000);
    const a2 = randomBytes(120_000);
    const b = randomBytes(50_000);
    const files = new Map([
      ['a', a],
      ['b', b],
    ]);
    const dir = newDir();
    const cache = new MediaCache({
      dir,
      maxBytes: 10 << 20,
      open: opener(files, []),
      log: () => {},
    });
    await cache.sync([video('a', a), video('b', b)]);
    await cache.idle();
    files.set('a', a2);
    await cache.sync([video('a', a2)]);
    await cache.idle();
    expect(cache.blob('b')).toBeNull();
    expect(Buffer.from(await cache.blob('a')!.arrayBuffer())).toEqual(Buffer.from(a2));
    expect((await readdir(dir)).length).toBe(1);
    expect(cache.usedBytes).toBe(120_000);
  });

  it('fills only free room in the background; a played video evicts the oldest copies', async () => {
    const a = randomBytes(400_000);
    const b = randomBytes(400_000);
    const c = randomBytes(400_000);
    const cache = new MediaCache({
      dir: newDir(),
      maxBytes: 900_000,
      open: opener(
        new Map([
          ['a', a],
          ['b', b],
          ['c', c],
        ]),
        [],
      ),
      log: () => {},
    });
    await cache.sync([video('a', a), video('b', b), video('c', c)]);
    await cache.idle();
    expect([!!cache.blob('a'), !!cache.blob('b'), !!cache.blob('c')]).toEqual([true, true, false]);
    await Bun.sleep(5);
    cache.blob('b'); // used more recently than a
    cache.prioritize('c');
    await cache.idle();
    expect([!!cache.blob('a'), !!cache.blob('b'), !!cache.blob('c')]).toEqual([false, true, true]);
    expect(cache.usedBytes).toBe(800_000);
  });
});

describe('media cache in the app (fake Drive)', () => {
  let drive: FakeDrive;
  let clip: Buffer<ArrayBuffer>;

  beforeAll(async () => {
    const out = path.join(tmp, 'gopro.mp4');
    await run('ffmpeg', [
      ...['-hide_banner', '-loglevel', 'error', '-y'],
      ...['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25', '-t', '4'],
      ...['-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-pix_fmt', 'yuv420p', out],
    ]);
    clip = Buffer.from(await Bun.file(out).arrayBuffer());
    drive = new FakeDrive().start();
    const root = drive.folder('My Videos');
    const gopro = drive.folder('GoPro', root);
    await drive.file('GOPR0010.MP4', gopro, new Blob([clip]), { mimeType: 'video/mp4' });
  });
  afterAll(() => drive?.stop());

  async function start(activity: MediaActivity) {
    const config = loadConfig({
      MEDIA_SOURCE: 'drive',
      DATA_DIR: newDir(),
      DRIVE_CLIENT_ID: drive.clientId,
      DRIVE_CLIENT_SECRET: drive.clientSecret,
      STREAM_CACHE_MB: '0',
      MEDIA_CACHE_GB: '1',
    });
    await writeStoredToken(tokenFileFor(config.dataDir), {
      refreshToken: drive.refreshToken,
      scope: DRIVE_SCOPE,
      savedAt: new Date().toISOString(),
    });
    const source = createDriveSource(config, { ...drive.endpoints, baseDelayMs: 5 });
    const app = buildApp(config, {
      source,
      overrides: {},
      activity,
      mediaCache: { pollMs: 5 },
    });
    await app.catalog.rescan();
    const item = (
      (await (await app.app.request('/api/categories/gopro/items')).json()) as MediaItem[]
    )[0];
    return { app, source, item };
  }

  it('serves a copied video from disk with a real length, ranges and ffmpeg reading it locally', async () => {
    let now = 0;
    const { app, source, item } = await start(new MediaActivity(1000, () => now));
    try {
      await Bun.sleep(20);
      await app.mediaCache!.idle();
      // Scanning does not download whole videos: the first play streams from Drive.
      expect(app.mediaCache!.status().files).toBe(0);
      const first = await app.app.request(`/api/items/${item.id}/stream`, {
        headers: { range: 'bytes=0-99' },
      });
      expect(first.status).toBe(206);
      expect(Buffer.from(await first.arrayBuffer())).toEqual(clip.subarray(0, 100));
      now = 5000;
      await Bun.sleep(20);
      await app.mediaCache!.idle();
      expect(app.mediaCache!.status().files).toBe(1);
      const before = drive.mediaRequests().length;
      const res = await app.app.request(`/api/items/${item.id}/stream`, {
        headers: { range: 'bytes=100-199' },
      });
      expect(res.status).toBe(206);
      expect(res.headers.get('content-length')).toBe('100');
      expect(res.headers.get('content-range')).toBe(`bytes 100-199/${clip.length}`);
      expect(Buffer.from(await res.arrayBuffer())).toEqual(clip.subarray(100, 200));
      const whole = await app.app.request(`/api/items/${item.id}/stream`);
      expect(whole.headers.get('content-length')).toBe(String(clip.length));
      await whole.arrayBuffer();
      expect(drive.mediaRequests().length).toBe(before);
      const id = [...drive.files.values()].find((f) => f.name === 'GOPR0010.MP4')!.id;
      expect(await app.source!.ffmpegInput(id)).toContain(`${path.sep}media-cache${path.sep}`);
    } finally {
      app.transcoder.killAll();
      source.close();
    }
  });

  it('waits while something plays', async () => {
    let now = 0;
    const activity = new MediaActivity(1000, () => now);
    activity.touch();
    const { app, source, item } = await start(activity);
    try {
      const res = await app.app.request(`/api/items/${item.id}/stream`, {
        headers: { range: 'bytes=0-99' },
      });
      await res.arrayBuffer();
      await Bun.sleep(100);
      expect(app.mediaCache!.status().files).toBe(0);
      now = 5000;
      await app.mediaCache!.idle();
      expect(app.mediaCache!.status().files).toBe(1);
    } finally {
      source.close();
    }
  });
});
