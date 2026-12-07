import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MediaItem } from '@orcflix/shared';
import { afterAll, beforeAll, describe, expect, it, setSystemTime } from 'bun:test';
import { buildApp, type AppOptions, type OrcflixApp } from './app.js';
import { loadConfig, type Config, type Env } from './config.js';
import { FakeDrive } from './dev/fake-drive.js';
import { DRIVE_SCOPE, tokenFileFor, writeStoredToken } from './drive/auth.js';
import { createDriveSource } from './drive/index.js';
import type { DriveSource } from './drive/source.js';
import { keyframeOffset, run } from './media/ffmpeg.js';
import { TAIL_BYTES, tailStartFor } from './media/stream-cache.js';

// A GoPro-like MP4: no faststart, so `moov` is at the end, and a few MB long.
let tmp: string;
let drive: FakeDrive;
let video: Buffer<ArrayBuffer>;
// A bigger file (random bytes, not a real video): long enough to cancel a stream midway.
let big: Buffer<ArrayBuffer>;
const ids: Record<string, string> = {};

interface Server {
  config: Config;
  source: DriveSource;
  app: OrcflixApp;
}
const servers: Server[] = [];

// The tail-prefetch and metadata tests count Drive requests: no disk cache there.
const NO_DISK_CACHE: Env = { STREAM_CACHE_MB: '0' };

async function startServer(
  env: Env = NO_DISK_CACHE,
  streamCache?: AppOptions['streamCache'],
  readAhead?: AppOptions['readAhead'],
): Promise<Server> {
  const config = loadConfig({
    MEDIA_SOURCE: 'drive',
    DATA_DIR: path.join(tmp, `data-${servers.length}`),
    DRIVE_CLIENT_ID: drive.clientId,
    DRIVE_CLIENT_SECRET: drive.clientSecret,
    // The Drive streaming path itself: no whole copies (see media-cache.test.ts).
    MEDIA_CACHE_GB: '0',
    ...env,
  });
  await writeStoredToken(tokenFileFor(config.dataDir), {
    refreshToken: drive.refreshToken,
    scope: DRIVE_SCOPE,
    savedAt: new Date().toISOString(),
  });
  const source = createDriveSource(config, { ...drive.endpoints, baseDelayMs: 5 });
  const app = buildApp(config, { source, overrides: {}, streamCache, readAhead });
  const server = { config, source, app };
  servers.push(server);
  await app.catalog.rescan();
  await app.catalog.probesSettled();
  return server;
}

const itemOf = async (s: Server, title: string) =>
  ((await (await s.app.app.request('/api/categories/gopro/items')).json()) as MediaItem[]).find(
    (i) => i.title === title,
  )!;

const ranges = (id: string, from: number) =>
  drive
    .mediaRequests(id)
    .slice(from)
    .map((r) => r.range);

beforeAll(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), 'orcflix-stream-cache-'));
  const out = path.join(tmp, 'gopro.mp4');
  await run('ffmpeg', [
    ...['-hide_banner', '-loglevel', 'error', '-y'],
    ...['-f', 'lavfi', '-i', 'testsrc2=size=480x270:rate=25', '-t', '20'],
    ...['-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', '-g', '25'],
    ...['-pix_fmt', 'yuv420p', out],
  ]);
  video = Buffer.from(await Bun.file(out).arrayBuffer());
  drive = new FakeDrive().start();
  const root = drive.folder('My Videos');
  const gopro = drive.folder('GoPro', root);
  ids.video = await drive.file('GOPR0002.MP4', gopro, new Blob([video]), {
    mimeType: 'video/mp4',
  });
  big = randomBytes(24 << 20);
  // 12 MB/s (96 Mbit/s): read ahead on two connections.
  ids.big = await drive.file('GOPR0003.MP4', gopro, new Blob([big]), {
    mimeType: 'video/mp4',
    durationMillis: 2000,
  });
});

afterAll(async () => {
  for (const s of servers) s.source.close();
  drive?.stop();
  await rm(tmp, { recursive: true, force: true });
});

describe('Drive metadata for streams', () => {
  it('never waits for Drive metadata once the listing is old, and refreshes it in the background', async () => {
    const s = await startServer();
    const item = await itemOf(s, 'GOPR0002');
    const url = `/api/items/${item.id}/stream`;
    const metaCalls = () =>
      drive.requests.filter((r) => r.path.endsWith(`/files/${ids.video}`) && r.alt !== 'media')
        .length;
    const before = metaCalls();
    drive.metaDelayMs = 400;
    setSystemTime(new Date(Date.now() + 11 * 60_000));
    try {
      const t0 = performance.now();
      for (let i = 0; i < 3; i++) {
        const res = await s.app.app.request(url, { headers: { range: 'bytes=0-9' } });
        expect(res.status).toBe(206);
        expect(Buffer.from(await res.arrayBuffer())).toEqual(video.subarray(0, 10));
      }
      expect(performance.now() - t0).toBeLessThan(300);
      await Bun.sleep(600);
      // One background files.get for the three requests.
      expect(metaCalls() - before).toBe(1);
    } finally {
      setSystemTime();
      drive.metaDelayMs = 0;
    }
  });
});

describe('tail prefetch', () => {
  it('has a test video bigger than two tails, with moov at the end', () => {
    expect(video.length).toBeGreaterThan(TAIL_BYTES * 2);
    expect(video.subarray(4, 8).toString()).toBe('ftyp');
    expect(video.indexOf('moov')).toBeGreaterThan(video.length - TAIL_BYTES);
  });

  it('reads the end together with the head request and answers the end from it', async () => {
    const s = await startServer();
    const item = await itemOf(s, 'GOPR0002');
    const url = `/api/items/${item.id}/stream`;
    const before = drive.mediaRequests(ids.video).length;
    const head = await s.app.app.request(url, { headers: { range: 'bytes=0-' } });
    expect(head.status).toBe(206);
    await head.body!.cancel();

    const start = video.length - 300_000;
    const tail = await s.app.app.request(url, { headers: { range: `bytes=${start}-` } });
    expect(tail.status).toBe(206);
    expect(tail.headers.get('content-range')).toBe(
      `bytes ${start}-${video.length - 1}/${video.length}`,
    );
    expect(tail.headers.get('content-length')).toBe(String(video.length - start));
    expect(Buffer.from(await tail.arrayBuffer())).toEqual(video.subarray(start));
    // Drive saw the head and one prefetch of the last TAIL_BYTES, not the player's range.
    expect(ranges(ids.video, before).sort()).toEqual(
      [
        `bytes=0-${video.length - 1}`,
        `bytes=${video.length - TAIL_BYTES}-${video.length - 1}`,
      ].sort(),
    );

    // A closed range inside the tail is served from it too.
    const mid = await s.app.app.request(url, {
      headers: { range: `bytes=${start + 10}-${start + 19}` },
    });
    expect(Buffer.from(await mid.arrayBuffer())).toEqual(video.subarray(start + 10, start + 20));
    expect(drive.mediaRequests(ids.video).length).toBe(before + 2);
  });

  it('asks Drive as before when nothing was prefetched or the range starts before the tail', async () => {
    const s = await startServer();
    const item = await itemOf(s, 'GOPR0002');
    const url = `/api/items/${item.id}/stream`;
    const before = drive.mediaRequests(ids.video).length;
    const end = video.length - 1;
    const cold = await s.app.app.request(url, { headers: { range: `bytes=${end - 99}-` } });
    expect(Buffer.from(await cold.arrayBuffer())).toEqual(video.subarray(end - 99));
    const early = video.length - TAIL_BYTES - 50;
    const split = await s.app.app.request(url, {
      headers: { range: `bytes=${early}-${early + 99}` },
    });
    expect(Buffer.from(await split.arrayBuffer())).toEqual(video.subarray(early, early + 100));
    expect(ranges(ids.video, before)).toEqual([
      `bytes=${end - 99}-${end}`,
      `bytes=${early}-${early + 99}`,
    ]);
  });

  it('falls back to Drive when the prefetch fails', async () => {
    const s = await startServer();
    const item = await itemOf(s, 'GOPR0002');
    const url = `/api/items/${item.id}/stream`;
    drive.fail(1, 404, (_p, alt) => alt === 'media');
    const head = await s.app.app.request(url, { headers: { range: 'bytes=0-9' } });
    // Either the head or the prefetch got the 404; the tail must still come out right.
    await head.arrayBuffer();
    const start = video.length - 1000;
    const tail = await s.app.app.request(url, { headers: { range: `bytes=${start}-` } });
    expect(tail.status).toBe(206);
    expect(Buffer.from(await tail.arrayBuffer())).toEqual(video.subarray(start));
  });
});

const HEAD = 512 * 1024;
const cacheFiles = async (s: Server) =>
  (await readdir(path.join(s.config.dataDir, 'stream-cache'))).sort();

describe('stream cache on disk', () => {
  // The video's `moov` follows its `mdat`: the tail should be exactly that.
  const tailStart = () => tailStartFor(video, video.length, HEAD - 1);

  it('finds the moov after mdat for the tail', () => {
    const moov = video.indexOf('moov') - 4;
    expect(tailStart() % 65536).toBe(0);
    expect(tailStart()).toBeLessThanOrEqual(moov - 65536);
    expect(tailStart()).toBeGreaterThan(moov - 2 * 65536);
    expect(video.length - tailStart()).toBeLessThan(TAIL_BYTES);
  });

  it('fills the head and tail of every video after a scan, owner-only', async () => {
    const s = await startServer({}, { headBytes: HEAD, headSeconds: 0, quietMs: 100 });
    await s.app.streamCache!.idle();
    const dir = path.join(s.config.dataDir, 'stream-cache');
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    const names = await cacheFiles(s);
    expect(names).toHaveLength(4); // two videos, a head and a tail each
    for (const name of names) expect((await stat(path.join(dir, name))).mode & 0o777).toBe(0o600);
    const sizes = (await Promise.all(names.map((n) => stat(path.join(dir, n))))).map(
      (st) => st.size,
    );
    expect(sizes.sort((a, b) => a - b)).toEqual(
      [HEAD, HEAD, TAIL_BYTES, video.length - tailStart()].sort((a, b) => a - b),
    );
    expect(s.app.streamCache!.usedBytes).toBe(sizes.reduce((a, b) => a + b, 0));
  });

  it('answers head and tail ranges from disk and stitches ranges that run past them', async () => {
    const s = await startServer({}, { headBytes: HEAD, headSeconds: 0, quietMs: 100 });
    await s.app.streamCache!.idle();
    const item = await itemOf(s, 'GOPR0002');
    const url = `/api/items/${item.id}/stream`;
    const get = async (range?: string) => {
      const res = await s.app.app.request(url, range ? { headers: { range } } : {});
      return { res, body: Buffer.from(await res.arrayBuffer()) };
    };
    const before = drive.mediaRequests(ids.video).length;

    const a = await get('bytes=0-99');
    expect(a.res.status).toBe(206);
    expect(a.res.headers.get('content-range')).toBe(`bytes 0-99/${video.length}`);
    expect(a.body).toEqual(video.subarray(0, 100));
    const t = tailStart();
    const b = await get(`bytes=${t}-`);
    expect(b.res.headers.get('content-length')).toBe(String(video.length - t));
    expect(b.body).toEqual(video.subarray(t));
    // What Chromium asks for: the moov from the 16 KiB boundary before it.
    const moov = video.indexOf('moov') - 4;
    const aligned = Math.floor(moov / 16384) * 16384;
    const m = await get(`bytes=${aligned}-`);
    expect(m.body).toEqual(video.subarray(aligned));
    expect(drive.mediaRequests(ids.video).length).toBe(before); // all from disk

    // Across the end of the head: cached bytes, then Drive from the first uncached byte.
    const c = await get(`bytes=${HEAD - 100}-${HEAD + 99}`);
    expect(c.res.status).toBe(206);
    expect(c.res.headers.get('content-range')).toBe(
      `bytes ${HEAD - 100}-${HEAD + 99}/${video.length}`,
    );
    expect(c.res.headers.get('content-length')).toBe('200');
    // Streamed (stitched) answers carry their length for the TV proxy too.
    expect(c.res.headers.get('x-content-length')).toBe('200');
    expect(c.body).toEqual(video.subarray(HEAD - 100, HEAD + 100));
    // Open-ended from 0, and no Range at all (200, the whole file).
    const d = await get('bytes=0-');
    expect(d.body).toEqual(video);
    const e = await get();
    expect(e.res.status).toBe(200);
    expect(e.res.headers.get('content-length')).toBe(String(video.length));
    expect(e.body).toEqual(video);
    // Uncached middle: straight to Drive.
    const f = await get(`bytes=${HEAD + 1000}-${HEAD + 1999}`);
    expect(f.body).toEqual(video.subarray(HEAD + 1000, HEAD + 2000));
    expect(ranges(ids.video, before)).toEqual([
      `bytes=${HEAD}-${HEAD + 99}`,
      `bytes=${HEAD}-${video.length - 1}`,
      `bytes=${HEAD}-${video.length - 1}`,
      `bytes=${HEAD + 1000}-${HEAD + 1999}`,
    ]);
  });

  it('serves concurrent requests correctly while a fill is running', async () => {
    const before = drive.mediaRequests(ids.video).length;
    const s = await startServer({}, { headBytes: HEAD, headSeconds: 0, quietMs: 100 });
    const item = await itemOf(s, 'GOPR0002');
    const url = `/api/items/${item.id}/stream`;
    const wanted = [
      [0, 99],
      [HEAD - 10, HEAD + 10],
      [tailStart(), video.length - 1],
      [1000, 400_000],
      [0, video.length - 1],
    ];
    const bodies = await Promise.all(
      wanted.map(async ([a, b]) => {
        const res = await s.app.app.request(url, { headers: { range: `bytes=${a}-${b}` } });
        return Buffer.from(await res.arrayBuffer());
      }),
    );
    bodies.forEach((body, i) =>
      expect(body).toEqual(video.subarray(wanted[i][0], wanted[i][1] + 1)),
    );
    await s.app.streamCache!.idle();
    // The play and the scan both asked for a fill: the head was read once.
    expect(ranges(ids.video, before).filter((r) => r === `bytes=0-${HEAD - 1}`)).toHaveLength(1);
  });

  it('stops reading Drive when the client goes away during the stitched part', async () => {
    const s = await startServer(
      {},
      { headBytes: HEAD, headSeconds: 0, quietMs: 100 },
      { chunkBytes: 1 << 20, maxBufferedBytes: 2 << 20 },
    );
    await s.app.streamCache!.idle();
    const item = await itemOf(s, 'GOPR0003');
    const before = drive.bytesSent.get(ids.big) ?? 0;
    const res = await s.app.app.request(`/api/items/${item.id}/stream`, {
      headers: { range: 'bytes=0-' },
    });
    const reader = res.body!.getReader();
    let got = 0;
    while (got < HEAD + 100_000) got += (await reader.read()).value!.byteLength;
    await reader.cancel();
    await Bun.sleep(200);
    const sent = (drive.bytesSent.get(ids.big) ?? 0) - before;
    expect(sent).toBeLessThan(big.length / 3);
  });

  it('drops and refills the cache when the file changes on Drive', async () => {
    const s = await startServer({}, { headBytes: HEAD, headSeconds: 0, quietMs: 100 });
    await s.app.streamCache!.idle();
    const old = await cacheFiles(s);
    const changed = Buffer.from(video);
    changed.fill(7, 0, 1000);
    const f = drive.files.get(ids.video)!;
    const saved = { content: f.content, md5: f.md5Checksum };
    f.content = new Blob([changed]);
    f.md5Checksum = createHash('md5').update(changed).digest('hex');
    try {
      await s.app.app.request('/api/rescan', { method: 'POST' });
      await s.app.streamCache!.idle();
      const now = await cacheFiles(s);
      expect(now).toHaveLength(4);
      expect(now.filter((n) => old.includes(n))).toHaveLength(2); // the other video's
      const item = await itemOf(s, 'GOPR0002');
      const res = await s.app.app.request(`/api/items/${item.id}/stream`, {
        headers: { range: 'bytes=0-1999' },
      });
      expect(Buffer.from(await res.arrayBuffer())).toEqual(changed.subarray(0, 2000));
    } finally {
      f.content = saved.content;
      f.md5Checksum = saved.md5;
    }
  });

  it('keeps under its cap, dropping the least recently used files', async () => {
    const cap = HEAD + TAIL_BYTES + 100_000; // room for one video's head and tail, not two
    const s = await startServer(
      {},
      { headBytes: HEAD, headSeconds: 0, maxBytes: cap, quietMs: 100 },
    );
    await s.app.streamCache!.idle();
    expect(s.app.streamCache!.usedBytes).toBeLessThanOrEqual(cap);
    expect(s.app.streamCache!.usedBytes).toBeGreaterThan(0);
    const dir = path.join(s.config.dataDir, 'stream-cache');
    const names = await cacheFiles(s);
    expect(names.length).toBeLessThan(4);
    const onDisk = (await Promise.all(names.map((n) => stat(path.join(dir, n))))).reduce(
      (sum, st) => sum + st.size,
      0,
    );
    expect(onDisk).toBe(s.app.streamCache!.usedBytes);
    // Background fills never evicted to make room; a play does.
    const cached = names.find((n) => n.endsWith('.head'))!;
    const other = ['GOPR0002', 'GOPR0003'];
    let evicted = false;
    for (const title of other) {
      const item = await itemOf(s, title);
      const res = await s.app.app.request(`/api/items/${item.id}/stream`, {
        headers: { range: 'bytes=0-99' },
      });
      await res.arrayBuffer();
      await s.app.streamCache!.idle();
      if (!(await cacheFiles(s)).includes(cached)) evicted = true;
    }
    expect(evicted).toBe(true);
    expect(s.app.streamCache!.usedBytes).toBeLessThanOrEqual(cap);
  });

  it('waits to fill while something else is busy', async () => {
    let busy = true;
    const s = await startServer(
      {},
      { headBytes: HEAD, headSeconds: 0, isBusy: () => busy, quietMs: 100 },
    );
    await Bun.sleep(1500);
    expect(s.app.streamCache!.fills).toBe(0);
    busy = false;
    await s.app.streamCache!.idle();
    expect(s.app.streamCache!.fills).toBe(4);
  });
});

describe('head size by bitrate', () => {
  it('keeps 3 s of video in the head (5 s from 48 Mbit/s), between the minimum and 40 MiB', async () => {
    const s = await startServer({}, { headBytes: HEAD, quietMs: 100 });
    const c = s.app.streamCache!;
    const mb = 1 << 20;
    // 60 Mbit/s for 300 s (a 4K60 GoPro clip): 5 s = 37.5 MB.
    const gopro = { ref: 'x', version: 'v', size: 7_500_000 * 300, durationSec: 300 };
    expect(c.headBytesFor(gopro)).toBe(37_500_000);
    // 40 Mbit/s: under the high-bitrate line, 3 s = 15 MB.
    expect(c.headBytesFor({ ...gopro, size: 5_000_000 * 300 })).toBe(15_000_000);
    expect(c.headBytesFor({ ...gopro, durationSec: undefined })).toBe(HEAD);
    expect(c.headBytesFor({ ...gopro, size: 100 * mb * 300 })).toBe(40 * mb);
    expect(c.headBytesFor({ ref: 'y', version: 'v', size: 1000, durationSec: 1 })).toBe(1000);
    // The test video: 20 s, so its head is 3/20 of it.
    await c.idle();
    const item = await itemOf(s, 'GOPR0002');
    expect(item.durationSec).toBeGreaterThan(7);
    const want = Math.ceil((video.length / item.durationSec!) * 3);
    const dir = path.join(s.config.dataDir, 'stream-cache');
    const sizes = await Promise.all((await cacheFiles(s)).map((n) => stat(path.join(dir, n))));
    expect(sizes.map((st) => st.size)).toContain(want);
  });
});

describe('read-ahead on two connections', () => {
  const MiB = 1 << 20;
  const small = { chunkBytes: MiB, maxBufferedBytes: 3 * MiB };
  const streamOf = async (s: Server, title: string, range: string) => {
    const item = await itemOf(s, title);
    return s.app.app.request(`/api/items/${item.id}/stream`, { headers: { range } });
  };

  it('reads a high-bitrate file in chunks on at most two connections, in order', async () => {
    const s = await startServer(NO_DISK_CACHE, undefined, small);
    const before = drive.mediaRequests(ids.big).length;
    drive.maxActiveMedia.set(ids.big, 0);
    drive.mediaPartDelayMs = 2;
    const res = await streamOf(s, 'GOPR0003', 'bytes=100-');
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe(`bytes 100-${big.length - 1}/${big.length}`);
    expect(res.headers.get('content-length')).toBe(String(big.length - 100));
    expect(Buffer.from(await res.arrayBuffer())).toEqual(big.subarray(100));
    const sent = ranges(ids.big, before);
    expect(sent[0]).toBe(`bytes=100-${100 + MiB - 1}`);
    expect(sent).toHaveLength(Math.ceil((big.length - 100) / MiB));
    drive.mediaPartDelayMs = 0;
    expect(drive.maxActiveMedia.get(ids.big)).toBe(2);
    expect(s.app.readAhead!.extraOpened).toBeGreaterThan(0);
  });

  it('starts both connections and reads ahead before the player asks', async () => {
    const s = await startServer(NO_DISK_CACHE, undefined, small);
    drive.maxActiveMedia.set(ids.big, 0);
    drive.mediaPartDelayMs = 2;
    const before = drive.bytesSent.get(ids.big) ?? 0;
    try {
      const res = await streamOf(s, 'GOPR0003', 'bytes=100-');
      await Bun.sleep(300); // nothing read by the player yet
      expect(drive.maxActiveMedia.get(ids.big)).toBe(2);
      const ahead = (drive.bytesSent.get(ids.big) ?? 0) - before;
      expect(ahead).toBeGreaterThan(MiB); // more than the first piece
      expect(ahead).toBeLessThan(big.length / 2); // and bounded by the cap
      await res.body!.cancel();
    } finally {
      drive.mediaPartDelayMs = 0;
    }
  });

  it('keeps one plain request for a low-bitrate file', async () => {
    const s = await startServer(NO_DISK_CACHE, undefined, small);
    const before = drive.mediaRequests(ids.video).length;
    const res = await streamOf(s, 'GOPR0002', 'bytes=100-');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(video.subarray(100));
    expect(ranges(ids.video, before)).toEqual([`bytes=100-${video.length - 1}`]);
  });

  it('holds at most its buffer while the player is not reading', async () => {
    const s = await startServer(NO_DISK_CACHE, undefined, small);
    const before = drive.bytesSent.get(ids.big) ?? 0;
    const res = await streamOf(s, 'GOPR0003', 'bytes=100-');
    await Bun.sleep(400);
    const sent = (drive.bytesSent.get(ids.big) ?? 0) - before;
    expect(sent).toBeLessThan(big.length / 2);
    await res.body!.cancel();
  });

  it('closes both Drive connections when the player goes away', async () => {
    const s = await startServer(NO_DISK_CACHE, undefined, small);
    const res = await streamOf(s, 'GOPR0003', 'bytes=100-');
    const reader = res.body!.getReader();
    let got = 0;
    while (got < 2 * MiB) got += (await reader.read()).value!.byteLength;
    await reader.cancel();
    await Bun.sleep(200);
    expect(drive.activeMedia.get(ids.big)).toBe(0);
    const after = drive.bytesSent.get(ids.big) ?? 0;
    await Bun.sleep(200);
    expect(drive.bytesSent.get(ids.big)).toBe(after);
  });

  it('fails the stream when a later chunk fails', async () => {
    const s = await startServer(NO_DISK_CACHE, undefined, small);
    const res = await streamOf(s, 'GOPR0003', 'bytes=100-');
    drive.fail(1, 404, (_p, alt) => alt === 'media');
    expect(res.arrayBuffer()).rejects.toThrow();
    await Bun.sleep(100);
    expect(drive.activeMedia.get(ids.big)).toBe(0);
  });

  it('asks again for a piece whose Drive connection goes silent', async () => {
    const s = await startServer(NO_DISK_CACHE, undefined, { ...small, stallMs: 300 });
    drive.stallNext = { id: ids.big, afterBytes: 0 };
    const res = await streamOf(s, 'GOPR0003', 'bytes=100-');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(big.subarray(100));
    expect(s.app.readAhead!.stallRetries).toBe(1);
    await Bun.sleep(50);
    expect(drive.activeMedia.get(ids.big)).toBe(0);
  });

  it('does not hold back a slow front piece while later pieces fill the buffer', async () => {
    const s = await startServer(NO_DISK_CACHE, undefined, { ...small, slowMs: 60_000 });
    const res = await streamOf(s, 'GOPR0003', 'bytes=100-');
    // The first piece is already asked for; the next one (the second connection) is slow
    // while the pieces after it come fast and fill the 3 MiB buffer.
    drive.slowNext = { id: ids.big, partDelayMs: 40 };
    const body = await Promise.race([res.arrayBuffer(), Bun.sleep(4000).then(() => null)]);
    expect(body).not.toBeNull();
    expect(Buffer.from(body!)).toEqual(big.subarray(100));
  });

  it('asks again for the front piece when the player waits on it too long', async () => {
    const s = await startServer(NO_DISK_CACHE, undefined, { ...small, slowMs: 200 });
    const res = await streamOf(s, 'GOPR0003', 'bytes=100-');
    drive.slowNext = { id: ids.big, partDelayMs: 250 }; // 1 MiB would take 4 s
    const t0 = performance.now();
    expect(Buffer.from(await res.arrayBuffer())).toEqual(big.subarray(100));
    expect(performance.now() - t0).toBeLessThan(3000);
    expect(s.app.readAhead!.stallRetries).toBeGreaterThan(0);
    await Bun.sleep(50);
    expect(drive.activeMedia.get(ids.big)).toBe(0);
  });

  it('opens no second connection when the global limit is used up', async () => {
    const s = await startServer(NO_DISK_CACHE, undefined, { ...small, maxExtraConnections: 0 });
    drive.maxActiveMedia.set(ids.big, 0);
    const res = await streamOf(s, 'GOPR0003', 'bytes=100-');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(big.subarray(100));
    expect(drive.maxActiveMedia.get(ids.big)).toBe(1);
    expect(s.app.readAhead!.extraOpened).toBe(0);
  });

  it('reads the part after the cached head on two connections too', async () => {
    const s = await startServer({}, { headBytes: HEAD, headSeconds: 0, quietMs: 100 }, small);
    await s.app.streamCache!.idle();
    const res = await streamOf(s, 'GOPR0003', 'bytes=0-');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(big);
    expect(s.app.readAhead!.extraOpened).toBeGreaterThan(0);
  });
});

describe('resume cache', () => {
  const opts = { headBytes: HEAD, headSeconds: 0, quietMs: 50, resumeDelayMs: 100 };
  const resumeFiles = async (s: Server) =>
    (await cacheFiles(s)).filter((n) => n.includes('.resume2-'));
  const save = async (s: Server, id: string, positionSec: number, durationSec: number) => {
    const res = await s.app.app.request(`/api/items/${id}/progress`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ positionSec, durationSec }),
    });
    expect(res.status).toBe(200);
  };
  const settle = async (s: Server) => {
    await Bun.sleep(200);
    await s.app.streamCache!.idle();
  };

  it('caches the bytes at a saved position, from before its keyframe', async () => {
    const s = await startServer({}, opts);
    await s.app.streamCache!.idle();
    const item = await itemOf(s, 'GOPR0002');
    await save(s, item.id, 14.4, item.durationSec!);
    await settle(s);
    const files = await resumeFiles(s);
    expect(files).toHaveLength(1);
    const kf = (await keyframeOffset('ffprobe', path.join(tmp, 'gopro.mp4'), 14.4))!;
    const [sec, start] = files[0].split('.resume2-')[1].split('-').map(Number);
    expect(sec).toBe(14);
    expect(start % 65536).toBe(0);
    expect(start).toBeLessThanOrEqual(kf - (1 << 20));
    const dir = path.join(s.config.dataDir, 'stream-cache');
    expect((await stat(path.join(dir, files[0]))).mode & 0o777).toBe(0o600);

    // A player resuming there reads from disk; past the segment, Drive takes over.
    const before = drive.mediaRequests(ids.video).length;
    const url = `/api/items/${item.id}/stream`;
    const a = await s.app.app.request(url, { headers: { range: `bytes=${kf}-${kf + 99_999}` } });
    expect(Buffer.from(await a.arrayBuffer())).toEqual(video.subarray(kf, kf + 100_000));
    expect(drive.mediaRequests(ids.video).length).toBe(before);
    const b = await s.app.app.request(url, { headers: { range: `bytes=${kf}-` } });
    expect(Buffer.from(await b.arrayBuffer())).toEqual(video.subarray(kf));
  });

  it('waits for the saves to stop, drops the old position at once, and the finished one', async () => {
    const s = await startServer({}, opts);
    await s.app.streamCache!.idle();
    const item = await itemOf(s, 'GOPR0002');
    const d = item.durationSec!;
    await save(s, item.id, 12, d);
    await settle(s);
    expect((await resumeFiles(s))[0]).toContain('.resume2-12-');
    const fills = s.app.streamCache!.fills;
    // Saves every few seconds while playing: nothing cached until they stop.
    await save(s, item.id, 13, d);
    await Bun.sleep(20);
    expect(await resumeFiles(s)).toHaveLength(0); // the old position is gone at once
    await save(s, item.id, 14, d);
    await settle(s);
    expect(await resumeFiles(s)).toEqual([expect.stringContaining('.resume2-14-')]);
    expect(s.app.streamCache!.fills).toBe(fills + 1);
    // Watched to the end: dropped, not refilled.
    await save(s, item.id, d, d);
    await settle(s);
    expect(await resumeFiles(s)).toHaveLength(0);
  });

  it('fills saved positions at scan time and refills them when the file changes', async () => {
    const s = await startServer({}, { ...opts, resumeDelayMs: 60_000 });
    await s.app.streamCache!.idle();
    const item = await itemOf(s, 'GOPR0002');
    await save(s, item.id, 14, item.durationSec!);
    await settle(s);
    expect(await resumeFiles(s)).toHaveLength(0); // still waiting for the saves to stop
    await s.app.app.request('/api/rescan', { method: 'POST' });
    await settle(s);
    const first = await resumeFiles(s);
    expect(first).toHaveLength(1);

    const changed = Buffer.from(video);
    changed.fill(9, 100_000, 101_000);
    const f = drive.files.get(ids.video)!;
    const saved = { content: f.content, md5: f.md5Checksum };
    f.content = new Blob([changed]);
    f.md5Checksum = createHash('md5').update(changed).digest('hex');
    try {
      await s.app.app.request('/api/rescan', { method: 'POST' });
      await settle(s);
      const now = await resumeFiles(s);
      expect(now).toHaveLength(1);
      expect(now[0]).not.toBe(first[0]); // the new version's file
      expect(s.app.streamCache!.usedBytes).toBeLessThanOrEqual(
        s.config.streamCacheMb * 1024 * 1024,
      );
    } finally {
      f.content = saved.content;
      f.md5Checksum = saved.md5;
    }
  });
});
