import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Category, LibraryTile, MediaItem, Series, SeriesSummary } from '@orcflix/shared';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { buildApp, type OrcflixApp } from './app.js';
import { loadOverrides, type CategoryOverrides } from './categories.js';
import { loadConfig, type Config } from './config.js';
import { FakeDrive } from './dev/fake-drive.js';
import { DriveApi, DriveHttpError } from './drive/api.js';
import {
  AccessTokens,
  DRIVE_SCOPE,
  DriveAuthError,
  readStoredToken,
  tokenFileFor,
  writeStoredToken,
} from './drive/auth.js';
import { createDriveSource } from './drive/index.js';
import { redact } from './drive/redact.js';
import { signIn } from './drive/sign-in.js';
import type { DriveSource } from './drive/source.js';
import { Catalog, itemIdFor, seriesIdFor } from './media/catalog.js';
import { Limiter, run } from './media/ffmpeg.js';
import { serveNode } from './serve.js';

const shippedOverrides = loadOverrides(path.join(import.meta.dir, '../categories.json'));
const OVERRIDES: CategoryOverrides = {
  ...shippedOverrides,
  Private: { hidden: true },
  'holiday pics': { label: 'Photos', icon: 'image', order: 5 },
};

let tmp: string;
let drive: FakeDrive;
let config: Config;
let source: DriveSource;
let app: OrcflixApp;
const ids: Record<string, string> = {};
const bytes: Record<string, Buffer<ArrayBuffer>> = {};
let bigFile: string;
let bigSize: number;

const req = (url: string, init?: RequestInit) => app.app.request(url, init);
const json = async <T>(url: string) => (await (await req(url)).json()) as T;
const itemByTitle = async (category: string, title: string) =>
  (await json<MediaItem[]>(`/api/categories/${category}/items`)).find((i) => i.title === title)!;

async function encode(out: string, args: string[]): Promise<Buffer<ArrayBuffer>> {
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, out]);
  return Buffer.from(await Bun.file(out).arrayBuffer());
}

beforeAll(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), 'orcflix-drive-'));
  const lavfi = (src: string, sec: number) => ['-f', 'lavfi', '-i', src, '-t', String(sec)];
  bytes.clip = await encode(path.join(tmp, 'clip.mp4'), [
    ...lavfi('testsrc=size=160x90:rate=25', 2),
    ...[
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
    ],
  ]);
  bytes.old = await encode(path.join(tmp, 'old.avi'), [
    ...lavfi('testsrc=size=160x90:rate=25', 2),
    ...['-c:v', 'mpeg4'],
  ]);
  // ~100 MB (lossless 720p), index at the front: ffprobe and a poster grab should need a
  // small part of it. Much bigger than the few MB loopback sockets buffer per connection.
  bigFile = path.join(tmp, 'big.mp4');
  await run('ffmpeg', [
    ...['-hide_banner', '-loglevel', 'error', '-y'],
    ...lavfi('testsrc2=size=1280x720:rate=25', 60),
    ...['-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', '-pix_fmt', 'yuv420p'],
    ...['-movflags', '+faststart', bigFile],
  ]);
  bigSize = Bun.file(bigFile).size;
  bytes.photo = await encode(path.join(tmp, 'photo.jpg'), [
    ...['-f', 'lavfi', '-i', 'smptebars=size=320x240', '-frames:v', '1'],
  ]);
  const srt = '1\n00:00:00,000 --> 00:00:01,000\nHello orc\n';

  drive = new FakeDrive().start();
  const root = drive.folder('My Videos');
  ids.root = root;
  ids.archive = drive.folder('Archive'); // elsewhere in My Drive: never read
  drive.folder('My Videos', ids.archive, {
    createdTime: '2025-06-01T00:00:00.000Z', // newer duplicate: the oldest one wins
  });
  await drive.file('Outside.mp4', ids.archive, new Blob([bytes.clip]), { mimeType: 'video/mp4' });
  const movies = drive.folder('Movies', root);
  ids.movies = movies;
  // A movie folder: one video, a poster image, read through Drive.
  const oldTape = drive.folder('Old Tape', movies);
  ids.oldTapeFolder = oldTape;
  const gopro = drive.folder('GoProVideos', root);
  const photos = drive.folder('holiday pics', root); // a media category (by name)
  ids.private = drive.folder('Private', root); // hidden by the overrides: never listed
  await drive.file('Secret.mp4', ids.private, new Blob([bytes.clip]), { mimeType: 'video/mp4' });
  await drive.file('Root.mp4', root, new Blob([bytes.clip]), { mimeType: 'video/mp4' });
  ids.clip = await drive.file('Clip.mp4', movies, new Blob([bytes.clip]), {
    mimeType: 'video/mp4',
    durationMillis: 2000,
    createdTime: '2024-03-01T00:00:00.000Z',
  });
  ids.sub = await drive.file('Clip.en.srt', movies, new Blob([srt]));
  await drive.file('Other.srt', movies, new Blob([srt]));
  ids.old = await drive.file('Old.Tape.avi', oldTape, new Blob([bytes.old]), {
    mimeType: 'video/x-msvideo',
  });
  ids.poster = await drive.file('poster.jpg', oldTape, new Blob([bytes.photo]), {
    mimeType: 'image/jpeg',
  });
  await drive.file('stray.jpg', movies, new Blob([bytes.photo]), { mimeType: 'image/jpeg' });
  await drive.file('Deleted.mp4', movies, new Blob([bytes.clip]), { trashed: true });
  await drive.file('Notes', movies, new Blob([]), {
    mimeType: 'application/vnd.google-apps.document',
  });
  await drive.file('Clip shortcut.mp4', movies, new Blob([]), {
    mimeType: 'application/vnd.google-apps.shortcut',
  });
  ids.big = await drive.file('GOPR0001.MP4', gopro, Bun.file(bigFile), {
    mimeType: 'video/mp4',
    durationMillis: 60_000,
  });
  ids.photo = await drive.file('IMG_0001.jpg', photos, new Blob([bytes.photo]), {
    mimeType: 'image/jpeg',
  });
  // Drive renders a thumbnail for this one: its poster should not download the photo.
  ids.thumbed = await drive.file('IMG_0002.jpg', photos, new Blob([bytes.photo]), {
    mimeType: 'image/jpeg',
    thumbnail: new Blob([bytes.photo]),
  });

  config = loadConfig({
    MEDIA_SOURCE: 'drive',
    DATA_DIR: path.join(tmp, 'data'),
    DRIVE_CLIENT_ID: drive.clientId,
    DRIVE_CLIENT_SECRET: drive.clientSecret,
    DRIVE_API_CONCURRENCY: '2',
    // These tests count Drive requests; the stream and media caches have their own tests.
    STREAM_CACHE_MB: '0',
    MEDIA_CACHE_GB: '0',
  });
  await writeStoredToken(tokenFileFor(config.dataDir), {
    refreshToken: drive.refreshToken,
    scope: DRIVE_SCOPE,
    savedAt: new Date().toISOString(),
  });
  source = createDriveSource(config, { ...drive.endpoints, baseDelayMs: 5 });
  app = buildApp(config, { source, overrides: OVERRIDES });
});

afterAll(async () => {
  app?.transcoder.killAll();
  source?.close();
  drive?.stop();
  await rm(tmp, { recursive: true, force: true });
});

describe('Drive listing', () => {
  it('makes a category of each folder in the root, listed recursively, with paging', async () => {
    const cats = await json<Category[]>('/api/categories');
    expect(cats.map((c) => [c.id, c.label, c.kind, c.posterShape, c.itemCount])).toEqual([
      ['movies', 'Movies', 'movies', 'tall', 2],
      ['goprovideos', 'GoPro', 'media', 'wide', 1],
      ['holiday-pics', 'Photos', 'media', 'wide', 2],
    ]);
    const movies = await json<MediaItem[]>('/api/categories/movies/items');
    expect(movies.map((i) => i.title).sort()).toEqual(['Clip', 'Old Tape']);
    // Paging: the fake returns 2 files per page, Movies has more.
    expect(drive.requests.some((r) => r.pageToken)).toBe(true);
  });

  it('uses Drive metadata: createdTime, size, duration before probing', async () => {
    const clip = await itemByTitle('movies', 'Clip');
    expect(clip.addedAt).toBe('2024-03-01T00:00:00.000Z');
    expect(clip.sizeBytes).toBe(bytes.clip.length);
    expect(clip.durationSec).toBe(2);
  });

  it('skips trashed files, Google Docs and shortcuts', async () => {
    const titles = (await json<MediaItem[]>('/api/recent?limit=50')).map((i) => i.title);
    expect(titles).not.toContain('Deleted');
    expect(titles).not.toContain('Notes');
    expect(titles).not.toContain('Clip shortcut');
  });

  it('asks Drive only for the fields it needs, read-only', async () => {
    const lists = drive.requests.filter((r) => r.path === '/drive/v3/files');
    expect(lists.length).toBeGreaterThan(0);
    for (const r of lists) {
      expect(r.fields).toMatch(/^nextPageToken,files\(/);
      expect(r.fields).not.toContain('*');
      expect(r.q).toContain('trashed = false');
    }
    // Every Drive call is a GET; the only POSTs are to the OAuth token endpoint.
    for (const r of drive.requests) {
      if (r.path.startsWith('/drive/')) expect(r.method).toBe('GET');
      else expect(r.path).toBe('/token');
    }
  });

  it('limits concurrent Drive calls', async () => {
    drive.listDelayMs = 20;
    drive.maxActiveLists = 0;
    try {
      await req('/api/rescan', { method: 'POST' });
    } finally {
      drive.listDelayMs = 0;
    }
    expect(drive.maxActiveLists).toBeGreaterThan(0);
    expect(drive.maxActiveLists).toBeLessThanOrEqual(2);
  });

  it('reads nothing outside the root, nor hidden folders, nor loose root files', async () => {
    const titles = (await json<MediaItem[]>('/api/recent?limit=50')).map((i) => i.title);
    for (const t of ['Outside', 'Secret', 'Root', 'stray']) expect(titles).not.toContain(t);
    // Every listing is scoped to the root or a folder under it, except the one name lookup.
    const under = new Set([ids.root]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const f of drive.files.values()) {
        if (!under.has(f.id) && f.parents.some((p) => under.has(p))) {
          under.add(f.id);
          grew = true;
        }
      }
    }
    for (const r of drive.requests.filter((r) => r.path === '/drive/v3/files')) {
      if (r.q?.startsWith('name = ')) continue;
      const parent = /^'([^']+)' in parents/.exec(r.q ?? '')?.[1];
      expect(parent).toBeDefined();
      expect(under.has(parent!)).toBe(true);
      expect(parent).not.toBe(ids.private);
      expect(parent).not.toBe(ids.archive);
    }
    expect(await source.scanFolder(ids.archive, 'Archive').catch((e: Error) => e.message)).toMatch(
      /not a folder of the Drive root/,
    );
  });

  it('makes a movie folder’s poster from its image, downloaded read-only', async () => {
    const tape = await itemByTitle('movies', 'Old Tape');
    expect((await app.catalog.entry(tape.id))!.poster?.ref).toBe(ids.poster);
    const res = await req(tape.posterUrl);
    expect(res.status).toBe(200);
    expect(drive.mediaRequests(ids.poster).length).toBeGreaterThan(0);
    const movies = await json<MediaItem[]>('/api/categories/movies/items');
    expect(movies.every((i) => i.kind === 'video')).toBe(true); // stray.jpg is not an item
  });

  it('changes the poster URL when a poster image is added or replaced on Drive', async () => {
    const folder = drive.folder('Frog Tales', ids.movies);
    const videoId = await drive.file('FrogTales.mp4', folder, new Blob([bytes.clip]), {
      mimeType: 'video/mp4',
      durationMillis: 2000,
    });
    await req('/api/rescan', { method: 'POST' });
    const grab = await itemByTitle('movies', 'Frog Tales');
    expect((await req(grab.posterUrl)).headers.get('cache-control')).toBe(
      'public, max-age=31536000, immutable',
    );
    const grabFile = app.posters.fileFor((await app.catalog.entry(grab.id))!, 'tall');
    expect(await Bun.file(grabFile).exists()).toBe(true);
    await req('/api/rescan', { method: 'POST' });
    expect((await itemByTitle('movies', 'Frog Tales')).posterUrl).toBe(grab.posterUrl);

    // A poster.jpg is uploaded: a new URL, made from it, and the old grab is dropped.
    const posterId = await drive.file('poster.jpg', folder, new Blob([bytes.photo]), {
      mimeType: 'image/jpeg',
    });
    await req('/api/rescan', { method: 'POST' });
    const added = await itemByTitle('movies', 'Frog Tales');
    expect(added.posterUrl).not.toBe(grab.posterUrl);
    expect((await req(added.posterUrl)).status).toBe(200);
    expect(drive.mediaRequests(posterId).length).toBeGreaterThan(0);
    expect(await Bun.file(grabFile).exists()).toBe(false);

    // The same Drive file gets new content (a new md5Checksum): a new URL again.
    await drive.file('poster.jpg', folder, new Blob([bytes.photo, 'x']), {
      id: posterId,
      mimeType: 'image/jpeg',
    });
    await req('/api/rescan', { method: 'POST' });
    const replaced = await itemByTitle('movies', 'Frog Tales');
    expect(replaced.posterUrl).not.toBe(added.posterUrl);
    expect((await req(replaced.posterUrl)).status).toBe(200);

    for (const id of [folder, videoId, posterId]) drive.files.get(id)!.trashed = true;
    await req('/api/rescan', { method: 'POST' });
  });

  it('keeps item ids when a folder moves to another category, and finds new folders', async () => {
    const before = await itemByTitle('movies', 'Old Tape');
    await req(`/api/items/${before.id}/progress`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ positionSec: 30, durationSec: 120 }),
    });
    const cartoons = drive.folder('Cartoons', ids.root);
    drive.files.get(ids.oldTapeFolder)!.parents = [cartoons];
    try {
      expect((await req('/api/rescan', { method: 'POST' })).status).toBe(200);
      const moved = await itemByTitle('cartoons', 'Old Tape');
      expect(moved.id).toBe(before.id);
      expect(moved.categoryId).toBe('cartoons');
      const cats = await json<Category[]>('/api/categories');
      expect(cats.find((c) => c.id === 'cartoons')).toMatchObject({
        kind: 'movies',
        label: 'Cartoons',
        icon: 'smile',
        posterShape: 'tall',
      });
      const resume = await json<{ positionSec: number }>(`/api/items/${moved.id}/progress`);
      expect(resume.positionSec).toBe(30);
    } finally {
      drive.files.get(ids.oldTapeFolder)!.parents = [ids.movies];
      drive.files.delete(cartoons);
      await req('/api/rescan', { method: 'POST' });
    }
  });

  it('makes a series of a Drive folder with season folders: one tile, its poster.jpg', async () => {
    const cartoons = drive.folder('Cartoons', ids.root);
    const knight = drive.folder('Moss Knight', cartoons);
    const s1 = drive.folder('Season 1', knight);
    const s2 = drive.folder('Season 2', knight);
    const clip = (name: string, parent: string) =>
      drive.file(name, parent, new Blob([bytes.clip]), {
        mimeType: 'video/mp4',
        durationMillis: 1_320_000,
      });
    const e2 = await clip('Moss.Knight.S01E02.The.Princess.mkv', s1);
    const e1 = await clip('Moss.Knight.S01E01.720p.mkv', s1);
    const e3 = await clip('Moss Knight S02E01 - XIV.mkv', s2);
    const posterId = await drive.file('poster.jpg', knight, new Blob([bytes.photo]), {
      mimeType: 'image/jpeg',
    });
    const garden = drive.folder('Vilinska Basta', cartoons);
    for (const n of [1, 2, 3]) {
      await clip(`00${n} - Epizoda ${n} - Naslov ${n}.mkv`, garden);
    }
    try {
      await req('/api/rescan', { method: 'POST' });
      const tiles = await json<LibraryTile[]>('/api/categories/cartoons/tiles');
      expect(tiles.map((t) => [t.kind, t.title])).toEqual([
        ['series', 'Moss Knight'],
        ['series', 'Vilinska Basta'],
      ]);
      const summary = tiles[0] as SeriesSummary;
      expect(summary.id).toBe(seriesIdFor('drive', knight));
      const res = await req(summary.posterUrl);
      expect(res.status).toBe(200);
      expect(drive.mediaRequests(posterId).length).toBeGreaterThan(0);

      const series = await json<Series>(`/api/series/${summary.id}`);
      expect(series.seasons.map((s) => s.episodes.map((e) => [e.id, e.episode?.label]))).toEqual([
        [
          [itemIdFor('drive', e1), 'S1 E1'],
          [itemIdFor('drive', e2), 'S1 E2 · The Princess'],
        ],
        [[itemIdFor('drive', e3), 'S2 E1 · XIV']],
      ]);
      const dbzSeries = await json<Series>(`/api/series/${(tiles[1] as SeriesSummary).id}`);
      expect(dbzSeries.seasons.map((s) => s.label)).toEqual(['Episodes']);
      expect(dbzSeries.seasons[0].episodes.map((e) => e.title)).toEqual([
        'Vilinska Basta – E1 · Naslov 1',
        'Vilinska Basta – E2 · Naslov 2',
        'Vilinska Basta – E3 · Naslov 3',
      ]);

      // Moving the series folder keeps its id (the Drive folder id) and its episodes' ids.
      drive.files.get(knight)!.parents = [ids.movies];
      await req('/api/rescan', { method: 'POST' });
      const moved = await json<LibraryTile[]>('/api/categories/movies/tiles');
      expect(moved.find((t) => t.title === 'Moss Knight')?.id).toBe(summary.id);
    } finally {
      drive.files.get(knight)!.parents = [cartoons];
      for (const id of [cartoons]) drive.files.get(id)!.trashed = true;
      await req('/api/rescan', { method: 'POST' });
    }
  });

  it('matches sidecar subtitles in the same Drive folder', async () => {
    const clip = await itemByTitle('movies', 'Clip');
    expect(clip.subtitles?.map((s) => s.lang)).toEqual(['en']);
    const res = await req(clip.subtitles![0].url);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('WEBVTT\n\n1\n00:00:00.000 --> 00:00:01.000\nHello orc\n');
  });
});

describe('duplicate subtitle files', () => {
  it('shows identical files once and numbers different ones with the same language', async () => {
    const folder = drive.folder('Pip And Pog', ids.movies);
    const clip = (name: string) =>
      drive.file(name, folder, new Blob([bytes.clip]), { mimeType: 'video/mp4' });
    const srt = (name: string, text: string) =>
      drive.file(name, folder, new Blob([`1\n00:00:00,000 --> 00:00:01,000\n${text}\n`]));
    await clip('Pip And Pog - Volume 01 - DVDRip.mkv');
    await clip('Pip And Pog - Volume 02 - DVDRip.mkv');
    await clip('Pip And Pog - Volume 03 - DVDRip.mkv');
    // Volume 3: the same file uploaded twice (same name, same bytes), as on the real Drive.
    await srt('Pip And Pog - Volume 03 - DVDRip.sr.srt', 'Pip i Pog');
    await srt('Pip And Pog - Volume 03 - DVDRip.sr.srt', 'Pip i Pog');
    // Volume 2: two different Serbian files with one name, and an untagged copy of one.
    await srt('Pip And Pog - Volume 02 - DVDRip.sr.srt', 'Prvi prevod');
    await srt('Pip And Pog - Volume 02 - DVDRip.sr.srt', 'Drugi prevod');
    await srt('Pip And Pog - Volume 02 - DVDRip.srt', 'Prvi prevod');
    try {
      await req('/api/rescan', { method: 'POST' });
      const items = await json<MediaItem[]>('/api/categories/movies/items');
      const volume = (n: number) => items.find((i) => i.title === `Pip And Pog – Volume ${n}`)!;

      expect(volume(3).subtitles?.map((s) => [s.lang, s.label])).toEqual([['sr', 'Serbian']]);
      const two = volume(2).subtitles!;
      expect(two.map((s) => [s.lang, s.label])).toEqual([
        ['sr', 'Serbian'],
        ['sr', 'Serbian 2'],
      ]);
      expect(new Set(two.map((s) => s.id)).size).toBe(2);
      const texts = await Promise.all(two.map(async (s) => (await req(s.url)).text()));
      expect(texts.map((t) => t.split('\n').at(-2)).sort()).toEqual([
        'Drugi prevod',
        'Prvi prevod',
      ]);
      // Ids stay the same on the next scan (a remembered track keeps working).
      await req('/api/rescan', { method: 'POST' });
      const again = (await json<MediaItem[]>('/api/categories/movies/items')).find(
        (i) => i.id === volume(2).id,
      )!;
      expect(again.subtitles?.map((s) => s.id)).toEqual(two.map((s) => s.id));
    } finally {
      drive.files.get(folder)!.trashed = true;
      await req('/api/rescan', { method: 'POST' });
    }
  });
});

describe('Drive streaming', () => {
  it('proxies a Range to Drive and passes 206 through', async () => {
    const clip = await itemByTitle('movies', 'Clip');
    const before = drive.mediaRequests(ids.clip).length;
    const res = await req(`/api/items/${clip.id}/stream`, { headers: { range: 'bytes=100-299' } });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe(`bytes 100-299/${bytes.clip.length}`);
    expect(res.headers.get('content-length')).toBe('200');
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('content-type')).toBe('video/mp4');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes.clip.subarray(100, 300));
    const sent = drive.mediaRequests(ids.clip).slice(before);
    expect(sent.map((r) => r.range)).toEqual(['bytes=100-299']);
  });

  it('serves the whole file without a Range, and answers HEAD/416/304 without Drive', async () => {
    const clip = await itemByTitle('movies', 'Clip');
    const url = `/api/items/${clip.id}/stream`;
    const full = await req(url);
    expect(full.status).toBe(200);
    expect(Buffer.from(await full.arrayBuffer())).toEqual(bytes.clip);
    const before = drive.mediaRequests().length;
    const head = await req(url, { method: 'HEAD', headers: { range: 'bytes=0-9' } });
    expect(head.status).toBe(206);
    expect(head.headers.get('content-length')).toBe('10');
    const bad = await req(url, { headers: { range: `bytes=${bytes.clip.length}-` } });
    expect(bad.status).toBe(416);
    const etag = full.headers.get('etag')!;
    expect((await req(url, { headers: { 'if-none-match': etag } })).status).toBe(304);
    expect(drive.mediaRequests().length).toBe(before);
  });

  it('streams without buffering and stops Drive when the client goes away', async () => {
    const big = await itemByTitle('goprovideos', 'GOPR0001');
    const res = await req(`/api/items/${big.id}/stream`, { headers: { range: 'bytes=0-' } });
    expect(res.status).toBe(206);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.value!.byteLength).toBeGreaterThan(0);
    await reader.cancel();
    await Bun.sleep(100);
    const sent = drive.bytesSent.get(ids.big) ?? 0;
    expect(sent).toBeLessThan(bigSize / 4);
  });

  // Bun.serve drops Content-Length on a streamed body; the TV's player can't seek without it,
  // so the length also goes out as X-Content-Length (the Vite proxy restores it).
  it('sends the length of every streamed answer as X-Content-Length', async () => {
    const clip = await itemByTitle('movies', 'Clip');
    const url = `/api/items/${clip.id}/stream`;
    const size = bytes.clip.length;
    const mid = Math.floor(size / 2);
    const far = Math.floor(size * 0.7);
    const cases: [string | undefined, number, number, number, string | null][] = [
      [undefined, 200, 0, size, null],
      ['bytes=0-', 206, 0, size, `bytes 0-${size - 1}/${size}`],
      [`bytes=${mid}-${mid + 999}`, 206, mid, 1000, `bytes ${mid}-${mid + 999}/${size}`],
      [`bytes=${far}-`, 206, far, size - far, `bytes ${far}-${size - 1}/${size}`],
    ];
    for (const [range, status, start, length, contentRange] of cases) {
      const res = await req(url, { headers: range ? { range } : {} });
      expect(res.status).toBe(status);
      expect(res.headers.get('accept-ranges')).toBe('bytes');
      expect(res.headers.get('content-range')).toBe(contentRange);
      expect(res.headers.get('content-length')).toBe(String(length));
      expect(res.headers.get('x-content-length')).toBe(String(length));
      expect(Buffer.from(await res.arrayBuffer())).toEqual(
        bytes.clip.subarray(start, start + length),
      );
    }
  });

  // The packaged TV app talks to 3001 directly, without the Vite proxy's fix-up.
  it('sends a real Content-Length for Drive streams over the node:http server', async () => {
    const server = await serveNode({ port: 0, hostname: '127.0.0.1', fetch: app.app.fetch });
    try {
      const clip = await itemByTitle('movies', 'Clip');
      for (const range of [null, 'bytes=100-']) {
        const proc = Bun.spawn(
          [
            'curl',
            '-s',
            '-D',
            '-',
            '-o',
            '/dev/null',
            ...(range ? ['-H', `range: ${range}`] : []),
            new URL(`/api/items/${clip.id}/stream`, server.url).href,
          ],
          { stdout: 'pipe' },
        );
        const head = (await new Response(proc.stdout).text()).toLowerCase();
        expect(head).toContain(`content-length: ${range ? clip.sizeBytes - 100 : clip.sizeBytes}`);
        expect(head).not.toContain('transfer-encoding');
      }
    } finally {
      await server.close();
    }
  });

  it('retries a 503 from Drive before the stream starts', async () => {
    const clip = await itemByTitle('movies', 'Clip');
    drive.fail(2, 503, (_p, alt) => alt === 'media');
    const res = await req(`/api/items/${clip.id}/stream`, { headers: { range: 'bytes=0-9' } });
    expect(res.status).toBe(206);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes.clip.subarray(0, 10));
  });
});

describe('ffmpeg through the loopback proxy', () => {
  it('probes in the background and fills in codecs', async () => {
    await app.catalog.probesSettled();
    const clip = await itemByTitle('movies', 'Clip');
    expect(clip.playback).toBe('direct');
    expect(clip.videoCodec).toBe('h264');
    const old = await itemByTitle('movies', 'Old Tape');
    expect(old.playback).toBe('transcode');
    expect(old.videoCodec).toBe('mpeg4');
  });

  it('reads only part of a big file for the probe and the poster', async () => {
    await app.catalog.probesSettled();
    const big = await itemByTitle('goprovideos', 'GOPR0001');
    expect(big.videoCodec).toBe('h264');
    const poster = await req(`/api/items/${big.id}/poster`);
    expect(poster.status).toBe(200);
    expect(poster.headers.get('content-type')).toBe('image/jpeg');
    expect((await poster.arrayBuffer()).byteLength).toBeGreaterThan(1000);
    // Probe + poster (seek to 10%, ~24 frames) together: well under half of the file.
    const sent = drive.bytesSent.get(ids.big) ?? 0;
    expect(sent).toBeGreaterThan(0);
    expect(sent).toBeLessThan(bigSize / 2);
  });

  it('renders photo posters through the proxy', async () => {
    const photo = await itemByTitle('holiday-pics', 'IMG 0001');
    const res = await req(`/api/items/${photo.id}/poster`);
    expect(res.status).toBe(200);
    expect(drive.mediaRequests(ids.photo).length).toBeGreaterThan(0);
  });

  it('makes photo posters from Drive’s thumbnail when there is one', async () => {
    const photo = await itemByTitle('holiday-pics', 'IMG 0002');
    const before = app.posters.thumbnailsUsed;
    const res = await req(`/api/items/${photo.id}/poster`);
    expect(res.status).toBe(200);
    expect(app.posters.thumbnailsUsed).toBe(before + 1);
    expect(drive.thumbRequests).toContain(`${ids.thumbed}=s800`);
    expect(drive.mediaRequests(ids.thumbed)).toEqual([]); // the photo itself is never read
  });

  it('gives ffmpeg a loopback URL with an unguessable path', async () => {
    const url = (await source.ffmpegInput(ids.clip))!;
    const u = new URL(url);
    expect(u.hostname).toBe('127.0.0.1');
    const [, secret] = u.pathname.split('/');
    expect(secret.length).toBeGreaterThanOrEqual(32);
    const ok = await fetch(url, { headers: { range: 'bytes=0-3' } });
    expect(ok.status).toBe(206);
    expect(Buffer.from(await ok.arrayBuffer())).toEqual(bytes.clip.subarray(0, 4));
    const guess = await fetch(`${u.origin}/${'a'.repeat(secret.length)}/${ids.clip}/x.mp4`);
    expect(guess.status).toBe(404);
    expect((await fetch(`${u.origin}/${secret}/unknown-file/x`)).status).toBe(404);
    expect(await source.ffmpegInput('not-listed')).toBeNull();
  });

  it('transcodes from Drive through the same proxy', async () => {
    const old = await itemByTitle('movies', 'Old Tape');
    const res = await req(`/api/items/${old.id}/transcode?start=0.5`);
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.value!.byteLength).toBeGreaterThan(0);
    await reader.cancel();
  });
});

describe('probe failures over the network', () => {
  // Seen on the real Drive: under load a few ffprobe reads failed once, and the files then
  // stayed "transcode" without codecs for good because the failure was cached forever.
  const catalogFor = (dataDir: string, probeRetryMs: number) =>
    new Catalog({
      source,
      overrides: OVERRIDES,
      tools: { ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', limiter: new Limiter(2) },
      dataDir,
      scanTtlSec: 0,
      deferProbes: true,
      probeRetryMs,
    });
  const big = async (catalog: Catalog) => {
    const snap = await catalog.rescan();
    await catalog.probesSettled();
    return snap.all.find((e) => e.ref === ids.big)!.item;
  };

  it('probes a file again after a failed probe, not on every scan', async () => {
    const dataDir = path.join(tmp, 'probe-retry');
    let broken = true;
    drive.fail(50, 404, (p, alt) => broken && alt === 'media' && p.endsWith(`/files/${ids.big}`));
    const catalog = catalogFor(dataDir, 300);
    const failed = await big(catalog);
    expect(failed.videoCodec).toBeUndefined();
    expect(failed.playback).toBe('transcode');
    const cache = (await Bun.file(path.join(dataDir, 'probe-cache.json')).json()) as Record<
      string,
      { failedAt?: number }
    >;
    expect(Object.values(cache).some((v) => typeof v?.failedAt === 'number')).toBe(true);

    broken = false;
    drive.faults.length = 0; // the unused ones
    const reads = drive.mediaRequests(ids.big).length;
    expect((await big(catalog)).videoCodec).toBeUndefined(); // within the retry delay
    expect(drive.mediaRequests(ids.big).length).toBe(reads);

    await Bun.sleep(350);
    const retried = await big(catalog);
    expect(retried.videoCodec).toBe('h264');
  });

  it('retries failures from older caches (bare null) on the next start', async () => {
    const dataDir = path.join(tmp, 'probe-legacy');
    const version = (await source.stat(ids.big))!.version;
    await Bun.write(
      path.join(dataDir, 'probe-cache.json'),
      JSON.stringify({ [`drive:${ids.big}@${version}`]: null }),
    );
    expect((await big(catalogFor(dataDir, 3_600_000))).videoCodec).toBe('h264');
  });
});

describe('Drive auth and errors', () => {
  it('refreshes the access token after a 401 and carries on', async () => {
    const before = drive.tokenRefreshes;
    drive.expireAccessTokens();
    const res = await req('/api/rescan', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(drive.tokenRefreshes).toBe(before + 1);
  });

  it('backs off on 429 (Retry-After) and succeeds', async () => {
    drive.fail(3, 429, (p) => p === '/drive/v3/files', { retryAfter: '0' });
    const res = await req('/api/rescan', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { itemCount: number }).itemCount).toBe(5);
    expect(drive.faults.length).toBe(0);
  });

  it('treats rate-limit 403s as retryable, other 403s as final', async () => {
    const tokens = new AccessTokens({
      client: {
        clientId: drive.clientId,
        clientSecret: drive.clientSecret,
        tokenUrl: drive.endpoints.tokenUrl,
      },
      loadRefreshToken: async () => drive.refreshToken,
    });
    const api = new DriveApi({ tokens, baseUrl: drive.endpoints.apiUrl, baseDelayMs: 1 });
    drive.fail(1, 403, (p) => p.includes(ids.clip));
    expect((await api.getFile(ids.clip, 'id'))?.id).toBe(ids.clip);
    drive.fail(1, 403, (p) => p.includes(ids.clip), {
      body: {
        error: { code: 403, message: 'no', errors: [{ reason: 'insufficientFilePermissions' }] },
      },
    });
    expect(api.getFile(ids.clip, 'id')).rejects.toBeInstanceOf(DriveHttpError);
  });

  it('gives up after the retries and keeps the last good catalog', async () => {
    const tokens = new AccessTokens({
      client: {
        clientId: drive.clientId,
        clientSecret: drive.clientSecret,
        tokenUrl: drive.endpoints.tokenUrl,
      },
      loadRefreshToken: async () => drive.refreshToken,
    });
    const api = new DriveApi({
      tokens,
      baseUrl: drive.endpoints.apiUrl,
      baseDelayMs: 1,
      retries: 2,
    });
    drive.fail(3, 429, () => true);
    const err = await api.getFile(ids.clip, 'id').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriveHttpError);
    expect((err as DriveHttpError).status).toBe(429);
    expect(drive.faults.length).toBe(0);

    // A scan that fails mid-way does not wipe the library.
    drive.fail(100, 500, (p) => p === '/drive/v3/files');
    const failed = await req('/api/rescan', { method: 'POST' });
    expect(failed.status).toBe(500);
    drive.faults.length = 0;
    const cats = await json<Category[]>('/api/categories');
    expect(cats.find((c) => c.id === 'movies')!.itemCount).toBe(2);
  });

  it('reports an expired sign-in clearly, without leaking the token', async () => {
    const tokens = new AccessTokens({
      client: {
        clientId: drive.clientId,
        clientSecret: drive.clientSecret,
        tokenUrl: drive.endpoints.tokenUrl,
      },
      loadRefreshToken: async () => '1//revoked-refresh-token-value',
    });
    const err = (await tokens.get().catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(DriveAuthError);
    expect(err.message).toContain('drive:auth');
    expect(err.message).not.toContain('revoked-refresh-token-value');
    const none = new AccessTokens({
      client: { clientId: drive.clientId, clientSecret: drive.clientSecret },
      loadRefreshToken: async () => null,
    });
    expect(none.get()).rejects.toBeInstanceOf(DriveAuthError);
  });

  it('redacts tokens, secrets and the proxy path from text', () => {
    const text = [
      'Authorization: Bearer ya29.a0AfH6SMBx-secret',
      'refresh_token=1//0gAbCdEf-secret&client_secret=GOCSPX-abc123',
      '{"access_token": "ya29.zzz", "code": "4/0AY0e-g7secret"}',
      'http://127.0.0.1:41234/AbCdEfGhIjKlMnOpQrStUvWxYz012345/fileid/x.mp4: Invalid data',
    ].join('\n');
    const out = redact(text);
    for (const leak of ['a0AfH6SMBx', '0gAbCdEf', 'abc123', 'zzz', '4/0AY0e', 'AbCdEfGhIjKl']) {
      expect(out).not.toContain(leak);
    }
    expect(out).toContain('Invalid data');
  });
});

describe('drive:auth sign-in', () => {
  it('runs the loopback flow and saves the refresh token with 0600', async () => {
    const tokenFile = path.join(tmp, 'auth', 'drive-token.json');
    let consent = '';
    const result = await signIn({
      client: {
        clientId: drive.clientId,
        clientSecret: drive.clientSecret,
        tokenUrl: drive.endpoints.tokenUrl,
      },
      tokenFile,
      authUrl: drive.endpoints.authUrl,
      apiUrl: drive.endpoints.apiUrl,
      onConsentUrl: (url) => {
        consent = url;
        // The "browser": the fake consents at once and redirects back to the loopback server.
        void fetch(url).then((r) => r.text());
      },
    });
    const u = new URL(consent);
    expect(u.searchParams.get('scope')).toBe(DRIVE_SCOPE);
    expect(u.searchParams.get('access_type')).toBe('offline');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(result.account).toBe('viewer@example.com');
    const saved = await readStoredToken(tokenFile);
    expect(saved?.refreshToken).toBe(drive.refreshToken);
    expect(saved?.scope).toBe(DRIVE_SCOPE);
    expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
  });

  it('accepts the redirected address pasted by hand and rejects a wrong state', async () => {
    const tokenFile = path.join(tmp, 'auth2', 'drive-token.json');
    let pushLine!: (line: string) => void;
    const lines = (async function* () {
      for (;;) yield await new Promise<string>((resolve) => (pushLine = resolve));
    })();
    const done = signIn({
      client: {
        clientId: drive.clientId,
        clientSecret: drive.clientSecret,
        tokenUrl: drive.endpoints.tokenUrl,
      },
      tokenFile,
      authUrl: drive.endpoints.authUrl,
      apiUrl: drive.endpoints.apiUrl,
      pastedUrls: lines,
      onConsentUrl: (url) => {
        // Browser on another computer: follow the consent redirect but do not open it.
        void fetch(url, { redirect: 'manual' }).then(async (r) => {
          const location = new URL(r.headers.get('location')!);
          const forged = new URL(location);
          forged.searchParams.set('state', 'forged');
          pushLine(forged.toString());
          await Bun.sleep(20);
          pushLine(location.toString());
        });
      },
    });
    await done;
    expect((await readStoredToken(tokenFile))?.refreshToken).toBe(drive.refreshToken);
  });
});

describe('MEDIA_SOURCE switch', () => {
  it('defaults to local and rejects unknown values', () => {
    expect(loadConfig({}).mediaSource).toBe('local');
    expect(loadConfig({ MEDIA_SOURCE: 'drive' }).mediaSource).toBe('drive');
    expect(() => loadConfig({ MEDIA_SOURCE: 'ftp' })).toThrow(/MEDIA_SOURCE/);
  });

  it('builds a DriveSource for MEDIA_SOURCE=drive and needs the client id/secret', () => {
    const built = buildApp(config, { overrides: {} });
    expect(built.source?.kind).toBe('drive');
    (built.source as DriveSource).close();
    expect(() =>
      buildApp(loadConfig({ MEDIA_SOURCE: 'drive', DATA_DIR: config.dataDir }), {
        overrides: {},
      }),
    ).toThrow(/DRIVE_CLIENT_ID/);
  });
});
