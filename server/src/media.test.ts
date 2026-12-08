import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  Album,
  Category,
  ContinueWatching,
  LibraryTile,
  MediaItem,
  Series,
  SeriesSummary,
} from '@orcflix/shared';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { buildApp, type OrcflixApp } from './app.js';
import { loadOverrides, type CategoryOverrides } from './categories.js';
import { loadConfig } from './config.js';
import { writeFakeLibrary, writeFakeSubtitle, type FakeFile } from './dev/fake-media.js';
import { itemIdFor, seriesIdFor } from './media/catalog.js';
import { run } from './media/ffmpeg.js';
import { titleFromFilename } from './media/kinds.js';
import { LocalFolderSource } from './media/local-source.js';

const OVERRIDES: CategoryOverrides = {
  Shows: { posterShape: 'tall', order: 1 },
  'HOLIDAY PICS': { label: 'Photos' }, // matched case-insensitively
  Hidden: { hidden: true },
};

const image = (rel: string, color: string, width = 120, height = 180): FakeFile => ({
  rel,
  kind: 'photo',
  pattern: `color=c=${color}`,
  size: { width, height },
  ageDays: 0,
});
const video = (rel: string, ageDays: number, pattern = 'testsrc'): FakeFile => ({
  rel,
  kind: 'video',
  pattern,
  seconds: 2,
  ageDays,
});

const FILES: FakeFile[] = [
  video('Movies/Old_Movie.mp4', 10),
  // A movie folder: the one video, its poster (poster.jpg wins over cover.png and others).
  { ...video('Movies/Pirate Cove/Pirate.Cove.1953.mkv', 1, 'testsrc2'), fadeIn: true },
  image('Movies/Pirate Cove/poster.jpg', 'red', 120, 200),
  image('Movies/Pirate Cove/cover.png', 'blue'),
  image('Movies/Pirate Cove/still.jpg', 'green'),
  // Nested movie folders (like Movies/Crtani/...): the only image is the poster ...
  video('Movies/Crtani/Lark/Lark.and.the.Toad.mp4', 2),
  image('Movies/Crtani/Lark/art.jpg', 'blue'),
  // ... several unnamed images: none is, a frame is used.
  video('Movies/Crtani/Bramble/Bramble.mp4', 3),
  image('Movies/Crtani/Bramble/a.jpg', 'green'),
  image('Movies/Crtani/Bramble/b.jpg', 'green'),
  image('Movies/scale.jpg', 'yellow'), // a stray image in a movie category: not an item
  // A series (an S01E01 name), with its own poster: one tile; Bonus goes to Specials.
  video('Shows/Orc Life/Orc_Life_S01E01.MP4', 5, 'smptebars'),
  video('Shows/Orc Life/Bonus.mp4', 6, 'smptebars'),
  image('Shows/Orc Life/poster.jpg', 'purple', 120, 180),
  // A media category: images are items, nested folders too.
  { ...image('holiday pics/Pic.png', 'white', 160, 90), ageDays: 3.5 },
  { ...image('holiday pics/2024/Trip.jpg', 'gray', 160, 90), ageDays: 4 },
  video('Clips/2024 Trip/GX01.mp4', 7),
  video('Clips/2024 Trip/GX02.mp4', 8),
  // Not categories: loose files in the root, a hidden folder.
  video('Root.mp4', 0),
  video('Hidden/Secret.mp4', 0),
];

let root: string;
let mediaRoot: string;
let config: ReturnType<typeof loadConfig>;
let app: OrcflixApp;

function newApp(overrides: CategoryOverrides = OVERRIDES) {
  return buildApp(config, { overrides });
}

async function get(url: string, target: OrcflixApp = app): Promise<Response> {
  return target.app.request(url);
}

async function getJson<T>(
  url: string,
  target: OrcflixApp = app,
): Promise<{ status: number; body: T }> {
  const res = await get(url, target);
  return { status: res.status, body: (await res.json()) as T };
}

const items = async (category: string, target: OrcflixApp = app) =>
  (await getJson<MediaItem[]>(`/api/categories/${category}/items`, target)).body;
const byTitle = async (category: string, title: string) =>
  (await items(category)).find((i) => i.title === title)!;

async function rescan(): Promise<Response> {
  return app.app.request('/api/rescan', { method: 'POST' });
}

async function bytes(res: Response): Promise<Buffer> {
  return Buffer.from(await res.arrayBuffer());
}

async function jpegSize(buf: Buffer): Promise<{ width: number; height: number }> {
  const file = path.join(root, `probe-${Math.random()}.jpg`);
  await Bun.write(file, buf);
  const stdout = await run('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'stream=codec_name,width,height',
    '-of',
    'csv=p=0',
    file,
  ]);
  const [codec, w, h] = stdout.trim().split(',');
  expect(codec).toBe('mjpeg');
  return { width: Number(w), height: Number(h) };
}

async function posterColor(buf: Buffer, x = 'iw/2'): Promise<[number, number, number]> {
  const file = path.join(root, `px-${Math.random()}.jpg`);
  const raw = `${file}.rgb`;
  await Bun.write(file, buf);
  await run('ffmpeg', [
    ...['-hide_banner', '-loglevel', 'error', '-y', '-i', file],
    ...['-vf', `crop=2:2:${x}:ih/2,scale=1:1`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw],
  ]);
  const [r, g, b] = new Uint8Array(await Bun.file(raw).arrayBuffer());
  return [r, g, b];
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'orcflix-test-'));
  mediaRoot = path.join(root, 'media');
  await writeFakeLibrary(mediaRoot, FILES, { width: 160, height: 90 });
  for (const [rel, text] of [
    ['Movies/Pirate Cove/Pirate Cove.en.srt', 'First light'],
    ['Movies/Pirate Cove/Pirate Cove.sr.forced.srt', 'Prvo svetlo'],
    ['Shows/Orc Life/Bonus.en.srt', 'Bonus'],
  ]) {
    await writeFakeSubtitle(mediaRoot, {
      rel,
      encoding: 'utf-8',
      cues: [{ from: 0, to: 1, text }],
    });
  }
  // Non-media and hidden files are ignored.
  await Bun.write(path.join(mediaRoot, 'Movies', 'notes.txt'), 'hi');
  await Bun.write(path.join(mediaRoot, 'Movies', '.hidden.mp4'), 'x');
  await mkdir(path.join(mediaRoot, '.trash'), { recursive: true });
  config = loadConfig({ MEDIA_ROOT: mediaRoot, DATA_DIR: path.join(root, 'data') });
  app = newApp();
}, 60_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('titles', () => {
  it('cleans extension, dots and underscores', () => {
    expect(titleFromFilename('The.Big_Orc  Adventure.2024.mkv')).toBe('The Big Orc Adventure 2024');
    expect(titleFromFilename('GOPR0001.MP4')).toBe('GOPR0001');
  });
});

describe('GET /api/categories', () => {
  it('lists the root subfolders: ordered overrides first, then by name, hidden left out', async () => {
    const { status, body } = await getJson<Category[]>('/api/categories');
    expect(status).toBe(200);
    expect(body).toEqual([
      {
        id: 'shows',
        label: 'Shows',
        kind: 'movies',
        icon: 'tv',
        posterShape: 'tall',
        itemCount: 2,
      },
      {
        id: 'clips',
        label: 'Clips',
        kind: 'media',
        icon: 'camera',
        posterShape: 'wide',
        itemCount: 2,
      },
      {
        id: 'holiday-pics',
        label: 'Photos',
        kind: 'media',
        icon: 'image',
        posterShape: 'wide',
        itemCount: 2,
      },
      {
        id: 'movies',
        label: 'Movies',
        kind: 'movies',
        icon: 'film',
        posterShape: 'wide',
        itemCount: 4,
      },
    ]);
  });

  it('shows every folder with defaults when there are no overrides', async () => {
    const plain = newApp({});
    const cats = (await getJson<Category[]>('/api/categories', plain)).body;
    expect(cats.map((c) => [c.id, c.label])).toEqual([
      ['clips', 'Clips'],
      ['hidden', 'Hidden'],
      ['holiday-pics', 'holiday pics'],
      ['movies', 'Movies'],
      ['shows', 'Shows'],
    ]);
    expect(cats.every((c) => c.posterShape === 'wide')).toBe(true);
    // No name hint, one short clip: media, with the plain folder icon.
    expect(cats.find((c) => c.id === 'hidden')).toMatchObject({ kind: 'media', icon: 'folder' });
  });

  it('works with no MEDIA_ROOT (no categories)', async () => {
    const bare = buildApp(loadConfig({ DATA_DIR: path.join(root, 'bare') }), { overrides: {} });
    const res = await get('/api/categories', bare);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  it('never lists loose files in the root or hidden folders', async () => {
    const titles = (await getJson<MediaItem[]>('/api/recent?limit=200')).body.map((i) => i.title);
    expect(titles).not.toContain('Root');
    expect(titles).not.toContain('Secret');
    expect(titles).not.toContain('hidden');
  });
});

describe('movie categories', () => {
  it('lists loose videos and movie folders, never images', async () => {
    const list = await items('movies');
    expect(list.map((i) => i.title)).toEqual(['Bramble', 'Lark', 'Old Movie', 'Pirate Cove']);
    expect(list.every((i) => i.kind === 'video')).toBe(true);
  });

  it('sorts clean titles with Serbian letters, natural numbers, and stable ties', async () => {
    const sortRoot = path.join(root, 'sort-media');
    const tiedNames = ['Grumble.2003.BRRip.mp4', 'gRUMBLE.2003.WEBRip.mp4'];
    const files = [
      'Žaba.mp4',
      'Zulu.mp4',
      'Tin.Parade.10.mp4',
      'tIN.Parade.2.mp4',
      'The.Zebra.1999.1080p.mp4',
      'Šah.mp4',
      'Svet.mp4',
      'Grumble.mp4',
      'Grumble.2008.mp4',
      ...tiedNames,
      'Echo.mp4',
      'Đak.mp4',
      'Džungla.mp4',
      'Ćup.mp4',
      'Čaj.mp4',
      'Cvet.mp4',
    ];
    const clip = Bun.file(path.join(mediaRoot, 'Movies', 'Old_Movie.mp4'));
    await Promise.all(files.map((file) => Bun.write(path.join(sortRoot, 'Movies', file), clip)));
    const sortedApp = buildApp(
      loadConfig({ MEDIA_ROOT: sortRoot, DATA_DIR: path.join(root, 'sort-data') }),
      { overrides: {} },
    );
    const list = await items('movies', sortedApp);
    expect(list.slice(0, 6).map((i) => i.title)).toEqual([
      'Cvet',
      'Čaj',
      'Ćup',
      'Džungla',
      'Đak',
      'Echo',
    ]);
    const grumbles = list.slice(6, 10);
    expect(grumbles.map((i) => i.title.toLowerCase())).toEqual([
      'grumble',
      'grumble',
      'grumble',
      'grumble',
    ]);
    expect(grumbles.map((i) => i.year)).toEqual([2003, 2003, 2008, undefined]);
    expect(grumbles.slice(0, 2).map((i) => i.id)).toEqual(
      tiedNames.map((file) => itemIdFor('local', `Movies/${file}`)).sort(),
    );
    expect(list.slice(10).map((i) => i.title)).toEqual([
      'Svet',
      'Šah',
      'The Zebra',
      'tIN Parade 2',
      'Tin Parade 10',
      'Zulu',
      'Žaba',
    ]);
  });

  it('takes a movie folder’s title from the folder and all its subtitles', async () => {
    const pirate = await byTitle('movies', 'Pirate Cove');
    expect(pirate.subtitles?.map((s) => [s.lang, s.label])).toEqual([
      ['en', 'English'],
      ['sr', 'Serbian (forced)'],
    ]);
    const res = await get(pirate.subtitles![0].url);
    expect(await res.text()).toContain('First light');
  });

  it('titles episodes with their series (a folder with S01E01 in it is a series)', async () => {
    const list = await items('shows');
    expect(list.map((i) => i.title)).toEqual(['Orc Life – Bonus', 'Orc Life – S1 E1']);
    expect(list[0].subtitles?.map((s) => s.lang)).toEqual(['en']);
    // Ids stay the file's, so resume positions saved before series existed still apply.
    expect(list[1].id).toBe(itemIdFor('local', 'Shows/Orc Life/Orc_Life_S01E01.MP4'));
  });

  it('picks the poster image: poster.* first, else the only image, else a frame', async () => {
    const entry = async (title: string) =>
      (await app.catalog.entry((await byTitle('movies', title)).id))!;
    expect((await entry('Pirate Cove')).poster?.name).toBe('poster.jpg');
    expect((await entry('Lark')).poster?.name).toBe('art.jpg');
    expect((await entry('Bramble')).poster).toBeUndefined();
    expect((await entry('Old Movie')).poster).toBeUndefined();
  });
});

describe('media categories', () => {
  it('lists images and videos, recursively', async () => {
    const photos = await items('holiday-pics');
    expect(photos.map((i) => [i.title, i.kind])).toEqual([
      ['Pic', 'photo'],
      ['Trip', 'photo'],
    ]);
    expect(photos[0].durationSec).toBeUndefined();
    const clips = await items('clips');
    expect(clips.map((i) => i.title)).toEqual(['GX01', 'GX02']);
  });
});

describe('GET /api/categories/:id/items', () => {
  it('returns items with metadata', async () => {
    const [item] = await items('movies');
    expect(item.id).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(item).toMatchObject({
      categoryId: 'movies',
      kind: 'video',
    });
    expect(item.posterUrl).toMatch(
      new RegExp(`^/api/items/${item.id}/poster\\?shape=wide&v=3\\.[0-9a-f]{12}$`),
    );
    expect(item.durationSec).toBeCloseTo(2, 0);
    expect(item.sizeBytes).toBeGreaterThan(0);
    expect(new Date(item.addedAt).toISOString()).toBe(item.addedAt);
  });

  it('404s for an unknown category', async () => {
    const { status, body } = await getJson<{ error: string }>('/api/categories/nope/items');
    expect(status).toBe(404);
    expect(body.error).toMatch(/not found/);
    expect((await getJson('/api/categories/hidden/items')).status).toBe(404);
  });
});

describe('item ids', () => {
  it('are stable across app restarts', async () => {
    const first = (await getJson<MediaItem[]>('/api/recent')).body.map((i) => i.id);
    const other = newApp();
    const res = await get('/api/recent', other);
    expect(((await res.json()) as MediaItem[]).map((i) => i.id)).toEqual(first);
  });

  it('do not depend on the category or the overrides', async () => {
    const id = (await byTitle('movies', 'Pirate Cove')).id;
    const relabeled = newApp({ Movies: { label: 'Films', kind: 'media' } });
    const same = (await items('movies', relabeled)).find((i) => i.title === 'Pirate Cove 1953');
    expect(same?.id).toBe(id);
  });

  it('GET /api/items/:id returns the item, 404 when unknown', async () => {
    const [first] = await items('shows');
    const { status, body } = await getJson<MediaItem>(`/api/items/${first.id}`);
    expect(status).toBe(200);
    expect(body).toEqual(first);
    expect((await getJson('/api/items/doesnotexist')).status).toBe(404);
    expect((await getJson('/api/items/..%2F..%2Fetc%2Fpasswd')).status).toBe(404);
  });
});

describe('GET /api/categories/:id/items paging', () => {
  it('slices the alphabetized list with ?limit=&offset= and returns it all without params', async () => {
    const all = await items('movies');
    expect(all.length).toBe(4);
    const first = (await getJson<MediaItem[]>('/api/categories/movies/items?limit=1')).body;
    expect(first.map((i) => i.title)).toEqual(['Bramble']);
    const second = (await getJson<MediaItem[]>('/api/categories/movies/items?limit=1&offset=1'))
      .body;
    expect(second.map((i) => i.title)).toEqual(['Lark']);
    expect((await getJson<MediaItem[]>('/api/categories/movies/items?offset=1')).body).toEqual(
      all.slice(1),
    );
    expect((await getJson<MediaItem[]>('/api/categories/movies/items?offset=9')).body).toEqual([]);
    // Junk is ignored.
    expect(
      (await getJson<MediaItem[]>('/api/categories/movies/items?limit=x&offset=-2')).body,
    ).toEqual(all);
    expect((await getJson('/api/categories/nope/items?limit=1')).status).toBe(404);
  });
});

describe('series', () => {
  const tiles = async (category: string, target: OrcflixApp = app) =>
    (await getJson<LibraryTile[]>(`/api/categories/${category}/tiles`, target)).body;
  const put = (id: string, positionSec: number, durationSec: number) =>
    app.app.request(`/api/items/${id}/progress`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ positionSec, durationSec }),
    });

  it('lists a series as one tile among the movies (/tiles), A to Z', async () => {
    const [orc] = (await tiles('shows')) as SeriesSummary[];
    expect(orc).toMatchObject({
      kind: 'series',
      categoryId: 'shows',
      title: 'Orc Life',
      seasonCount: 2,
      episodeCount: 2,
    });
    expect(orc.id).toBe(seriesIdFor('local', 'Shows/Orc Life'));
    expect((await tiles('shows')).length).toBe(1);
    // Movies stay single tiles, in the same order as before.
    expect((await tiles('movies')).map((t) => t.title)).toEqual(
      (await items('movies')).map((i) => i.title),
    );
    expect((await getJson('/api/categories/nope/tiles')).status).toBe(404);
    // Recently Added as tiles: the series once, where its newest episode is.
    const recent = (await getJson<LibraryTile[]>('/api/recent/tiles')).body;
    expect(recent.map((t) => t.title)).toEqual([
      'Pirate Cove',
      'Lark',
      'Bramble',
      'Pic',
      'Trip',
      'Orc Life',
      'GX01',
      'GX02',
      'Old Movie',
    ]);
  });

  it('opens a series: seasons, episodes in order with labels, 404 for others', async () => {
    const [orc] = (await tiles('shows')) as SeriesSummary[];
    const { status, body } = await getJson<Series>(`/api/series/${orc.id}`);
    expect(status).toBe(200);
    expect(
      body.seasons.map((s) => [s.number, s.label, s.episodes.map((e) => e.episode?.label)]),
    ).toEqual([
      [1, 'Season 1', ['S1 E1']],
      [undefined, 'Specials', ['Bonus']],
    ]);
    const [e1] = body.seasons[0].episodes;
    expect(e1.episode).toEqual({
      seriesId: orc.id,
      seriesTitle: 'Orc Life',
      season: 1,
      seasonLabel: 'Season 1',
      number: 1,
      label: 'S1 E1',
    });
    expect(body.upNext).toEqual({ itemId: e1.id, positionSec: 0 });
    expect((await getJson(`/api/series/nope`)).status).toBe(404);
    expect((await getJson(`/api/items/${orc.id}`)).status).toBe(404);
  });

  it('makes the series poster from the series folder image, versioned like item posters', async () => {
    const [orc] = (await tiles('shows')) as SeriesSummary[];
    expect(orc.posterUrl).toMatch(
      new RegExp(`^/api/items/${orc.id}/poster\\?shape=tall&v=\\d+\\.[0-9a-f]{12}$`),
    );
    expect(orc.posterShape).toBe('tall');
    const res = await get(orc.posterUrl);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    const buf = await bytes(res);
    expect(await jpegSize(buf)).toEqual({ width: 400, height: 600 });
    const [r, g, b] = await posterColor(buf);
    expect(r).toBeGreaterThan(90); // poster.jpg is purple
    expect(b).toBeGreaterThan(90);
    expect(g).toBeLessThan(60);
    // Episodes get 16:9 frames.
    const [episode] = await items('shows');
    expect(episode.posterUrl).toContain('shape=wide');
    expect(episode.posterShape).toBe('wide');
    expect(await jpegSize(await bytes(await get(episode.posterUrl)))).toEqual({
      width: 640,
      height: 360,
    });
    // Replacing the series poster gives a new URL.
    const file = path.join(mediaRoot, 'Shows/Orc Life/poster.jpg');
    const before = await Bun.file(file).arrayBuffer();
    await writeFakeLibrary(mediaRoot, [image('Shows/Orc Life/poster.jpg', 'orange', 120, 180)]);
    await rescan();
    const [after] = (await tiles('shows')) as SeriesSummary[];
    expect(after.id).toBe(orc.id);
    expect(after.posterUrl).not.toBe(orc.posterUrl);
    await Bun.write(file, before);
    await rescan();
  });

  it('a series without an image uses its first episode’s frame', async () => {
    const dir = path.join(mediaRoot, 'Shows', 'Bog Show');
    await writeFakeLibrary(
      dir,
      [video('Season 1/Bog S01E01.mp4', 0), video('Season 1/Bog S01E02.mp4', 0)],
      {
        width: 160,
        height: 90,
      },
    );
    try {
      await rescan();
      const bog = (await tiles('shows')).find((t) => t.title === 'Bog Show')!;
      expect(bog.kind).toBe('series');
      const res = await get(bog.posterUrl);
      expect(res.status).toBe(200);
      expect(await jpegSize(await bytes(res))).toEqual({ width: 400, height: 600 });
      expect((await tiles('shows')).map((t) => t.title)).toEqual(['Bog Show', 'Orc Life']);
    } finally {
      await rm(dir, { recursive: true });
      await rescan();
    }
  });

  it('grows as an upload lands: one episode first, then more, ids and positions kept', async () => {
    const dir = path.join(mediaRoot, 'Shows', 'Moss Knight');
    const write = (rel: string) =>
      writeFakeLibrary(dir, [video(rel, 0)], { width: 160, height: 90 });
    const knight = async () => (await tiles('shows')).find((t) => t.title === 'Moss Knight')!;
    const open = async () => (await getJson<Series>(`/api/series/${(await knight()).id}`)).body;
    const labels = (s: Series) =>
      s.seasons.map((x) => [x.label, x.episodes.map((e) => e.episode?.label)]);
    await writeFakeLibrary(dir, [image('poster.jpg', 'red', 120, 180)]);
    await mkdir(path.join(dir, 'Season 2'), { recursive: true }); // created, still empty
    try {
      await write('Season 1/Moss Knight S01E01.mp4');
      await rescan();
      const first = (await knight()) as SeriesSummary;
      expect(first).toMatchObject({ kind: 'series', seasonCount: 1, episodeCount: 1 });
      const poster = await get(first.posterUrl);
      expect(poster.status).toBe(200);
      expect(await jpegSize(await bytes(poster))).toEqual({ width: 400, height: 600 });
      const one = await open();
      expect(labels(one)).toEqual([['Season 1', ['S1 E1']]]);
      const e1 = one.seasons[0].episodes[0];
      await put(e1.id, 2, 2); // watched to the end: nothing after it yet

      // More of the upload lands: S01E03 (E02 still missing) and Season 3.
      await write('Season 1/Moss Knight S01E03.mp4');
      await write('Season 3/Moss Knight S03E01.mp4');
      await rescan();
      const more = await open();
      expect(more.id).toBe(first.id);
      expect(more.posterUrl).toBe(first.posterUrl);
      expect(labels(more)).toEqual([
        ['Season 1', ['S1 E1', 'S1 E3']],
        ['Season 3', ['S3 E1']],
      ]);
      expect(more.seasons[0].episodes[0].id).toBe(e1.id);
      expect(more.progress[e1.id]).toMatchObject({ finished: true });
      // Up next goes on to the episode that arrived, skipping the missing E02.
      const e3 = more.seasons[0].episodes[1];
      expect(more.upNext).toEqual({ itemId: e3.id, positionSec: 0 });
      const cw = (await getJson<ContinueWatching[]>('/api/progress')).body;
      expect(cw.find((c) => c.item.episode?.seriesId === first.id)).toMatchObject({
        itemId: e3.id,
        upNext: true,
      });
    } finally {
      await rm(dir, { recursive: true });
      await rm(path.join(config.dataDir, 'progress.json'), { force: true });
      app = newApp();
    }
  });

  it('Continue Watching: a series once, its episode in progress, or the next after a finished one', async () => {
    const [orc] = (await tiles('shows')) as SeriesSummary[];
    const series = (await getJson<Series>(`/api/series/${orc.id}`)).body;
    const [e1] = series.seasons[0].episodes;
    const [bonus] = series.seasons[1].episodes;
    const cw = async () => (await getJson<ContinueWatching[]>('/api/progress')).body;
    const mine = async () => (await cw()).filter((c) => c.item.episode?.seriesId === orc.id);
    try {
      // Saves a few ms apart: the most recent one decides.
      const later = () => Bun.sleep(5);
      await put(e1.id, 1, 2); // 50% of a 2 s clip
      await later();
      await put(bonus.id, 0.5, 2); // opened later; under 10 s: not "watching" yet
      expect(await mine()).toEqual([]);

      // Bonus opened and left at the start, after S1 E1 was finished: Bonus is next, from 0.
      await later();
      await put(e1.id, 2, 2);
      await later();
      await put(bonus.id, 0.5, 2);
      const [next] = await mine();
      expect(next).toMatchObject({
        itemId: bonus.id,
        positionSec: 0,
        finished: false,
        upNext: true,
      });
      const again = (await getJson<Series>(`/api/series/${orc.id}`)).body;
      expect(again.upNext).toEqual({ itemId: bonus.id, positionSec: 0 });
      expect(again.progress[e1.id]).toEqual({ positionSec: 2, durationSec: 2, finished: true });

      // S1 E1 finished last: Bonus is a special, so nothing plays on into it.
      await later();
      await put(e1.id, 2, 2);
      expect(await mine()).toEqual([]);
      expect((await getJson<Series>(`/api/series/${orc.id}`)).body.upNext?.itemId).toBe(e1.id);
    } finally {
      // Leave no progress behind for the other tests.
      await rm(path.join(config.dataDir, 'progress.json'), { force: true });
      app = newApp();
    }
  });
});

describe('GET /api/recent', () => {
  it('returns all categories newest first, honoring limit', async () => {
    const { body } = await getJson<MediaItem[]>('/api/recent');
    expect(body.map((i) => i.title)).toEqual([
      'Pirate Cove',
      'Lark',
      'Bramble',
      'Pic',
      'Trip',
      'Orc Life – S1 E1',
      'Orc Life – Bonus',
      'GX01',
      'GX02',
      'Old Movie',
    ]);
    const { body: two } = await getJson<MediaItem[]>('/api/recent?limit=2');
    expect(two).toHaveLength(2);
  });
});

describe('GET /api/items/:id/poster', () => {
  it('renders a wide JPEG once and serves it from the disk cache', async () => {
    const { id, posterUrl } = await byTitle('movies', 'Old Movie');
    const before = app.posters.generated;
    const res = await get(posterUrl);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/jpeg');
    // The current version's URL is cached for good; any other URL is revalidated.
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    const first = await bytes(res);
    expect(await jpegSize(first)).toEqual({ width: 640, height: 360 });
    expect(app.posters.generated).toBe(before + 1);

    const again = await get(`/api/items/${id}/poster`);
    expect(again.status).toBe(200);
    expect(again.headers.get('cache-control')).toBe('no-cache');
    expect((await bytes(again)).equals(first)).toBe(true);
    expect(app.posters.generated).toBe(before + 1);
    const etag = again.headers.get('etag')!;
    expect(etag).toBe(`"${new URL(posterUrl, 'http://x').searchParams.get('v')}"`);
    const stale = await app.app.request(`/api/items/${id}/poster?shape=wide&v=2`, {
      headers: { 'if-none-match': etag },
    });
    expect(stale.status).toBe(304);

    // A fresh app (restart) reuses the file on disk too.
    const other = newApp();
    const third = await get(`/api/items/${id}/poster`, other);
    expect(third.status).toBe(200);
    expect((await bytes(third)).equals(first)).toBe(true);
    expect(other.posters.generated).toBe(0);
  });

  it('dedupes concurrent requests for the same poster', async () => {
    const id = (await byTitle('movies', 'Bramble')).id;
    const before = app.posters.generated;
    const results = await Promise.all([1, 2, 3].map(() => get(`/api/items/${id}/poster`)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    const bodies = await Promise.all(results.map(bytes));
    expect(bodies.every((b) => b.equals(bodies[0]))).toBe(true);
    expect(app.posters.generated).toBe(before + 1);
  });

  it('makes a movie folder’s poster from its image, whole, in the category shape', async () => {
    const pirate = await byTitle('movies', 'Pirate Cove');
    const res = await get(pirate.posterUrl);
    expect(res.status).toBe(200);
    const buf = await bytes(res);
    expect(await jpegSize(buf)).toEqual({ width: 640, height: 360 });
    const [r, g, b] = await posterColor(buf);
    expect(r).toBeGreaterThan(200); // poster.jpg is red
    expect(g + b).toBeLessThan(80);
    expect((await posterColor(buf, '8'))[0]).toBeLessThan(235); // darkened fill
    const lark = await bytes(await get((await byTitle('movies', 'Lark')).posterUrl));
    const [, , blue] = await posterColor(lark);
    expect(blue).toBeGreaterThan(200); // art.jpg, the folder's only image, is blue
  });

  it('covers a tall tile with the folder image and center-crops frame grabs', async () => {
    const overrides = loadOverrides(path.join(import.meta.dir, '../categories.json'));
    const tall = newApp(overrides);
    const pirate = (await items('movies', tall)).find((item) => item.title === 'Pirate Cove')!;
    const wide = await byTitle('movies', 'Pirate Cove');
    expect(pirate.posterUrl).not.toBe(wide.posterUrl);
    expect(pirate.posterShape).toBe('tall');
    expect(wide.posterShape).toBe('wide');

    const image = await bytes(await get(pirate.posterUrl, tall));
    expect(await jpegSize(image)).toEqual({ width: 400, height: 600 });
    const [r, g, b] = await posterColor(image, '8');
    expect(r).toBeGreaterThan(245);
    expect(g + b).toBeLessThan(20);

    const frame = (await items('movies', tall)).find((item) => item.title === 'Old Movie')!;
    expect(await jpegSize(await bytes(await get(frame.posterUrl, tall)))).toEqual({
      width: 400,
      height: 600,
    });
    expect((await get('/api/categories/holiday-pics/items', tall)).status).toBe(200);
  });

  it('gives the hero and the rows the same folder poster', async () => {
    const pirate = await byTitle('movies', 'Pirate Cove');
    const recent = (await getJson<MediaItem[]>('/api/recent')).body.find((i) => i.id === pirate.id);
    expect(recent?.posterUrl).toBe(pirate.posterUrl);
    const item = (await getJson<MediaItem>(`/api/items/${pirate.id}`)).body;
    expect(item.posterUrl).toBe(pirate.posterUrl);
  });

  it('uses the category shape (tall 400x600) and resizes photos', async () => {
    const [show] = (await getJson<LibraryTile[]>('/api/categories/shows/tiles')).body;
    const tall = await get(show.posterUrl);
    expect(tall.status).toBe(200);
    expect(await jpegSize(await bytes(tall))).toEqual({ width: 400, height: 600 });

    const [photo] = await items('holiday-pics');
    const pic = await get(photo.posterUrl);
    expect(pic.status).toBe(200);
    expect(await jpegSize(await bytes(pic))).toEqual({ width: 640, height: 360 });
  });

  it('falls back to a frame when the poster image is unreadable', async () => {
    const dir = path.join(mediaRoot, 'Movies', 'Broken Poster');
    await writeFakeLibrary(dir, [video('Clip.mp4', 0)], { width: 160, height: 90 });
    await Bun.write(path.join(dir, 'poster.jpg'), 'not an image');
    await rescan();
    const item = await byTitle('movies', 'Broken Poster');
    expect((await app.catalog.entry(item.id))!.poster?.name).toBe('poster.jpg');
    const res = await get(item.posterUrl);
    expect(res.status).toBe(200);
    // A stand-in: never cached, not kept as the poster.
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await jpegSize(await bytes(res))).toEqual({ width: 640, height: 360 });
    const entry = (await app.catalog.entry(item.id))!;
    expect(await Bun.file(app.posters.fileFor(entry, 'wide')).exists()).toBe(false);
    await rm(dir, { recursive: true });
    await rescan();
  });

  it('404s for an unknown item and 500s for an unreadable file', async () => {
    expect((await get('/api/items/nope/poster')).status).toBe(404);
    const broken = path.join(mediaRoot, 'Movies', 'Broken.mp4');
    await Bun.write(broken, 'not a video');
    await rescan();
    const item = await byTitle('movies', 'Broken');
    expect(item).toBeDefined();
    expect(item?.durationSec).toBeUndefined();
    const res = await get(item!.posterUrl);
    expect(res.status).toBe(500);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(((await res.json()) as { error: string }).error).toBe('poster generation failed');
    const entry = (await app.catalog.entry(item!.id))!;
    expect(await Bun.file(app.posters.fileFor(entry, 'wide')).exists()).toBe(false);
    // Not retried on every request, but again once the retry time is up.
    const before = app.posters.generated;
    expect((await get(item!.posterUrl)).status).toBe(500);
    expect(app.posters.generated).toBe(before);
    app.posters.retryMs = 0;
    expect((await get(item!.posterUrl)).status).toBe(500);
    expect(app.posters.generated).toBe(before + 1);
    app.posters.retryMs = 10 * 60_000;
    await rm(broken);
    await rescan();
  });

  it('changes the poster URL when a poster image is added or replaced, else keeps it', async () => {
    const dir = path.join(mediaRoot, 'Movies', 'Frog Tales');
    await writeFakeLibrary(dir, [video('FrogTales.mp4', 0)], { width: 160, height: 90 });
    await rescan();
    const grab = await byTitle('movies', 'Frog Tales');
    const grabRes = await get(grab.posterUrl);
    expect(grabRes.status).toBe(200);
    expect(grabRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    const grabFile = app.posters.fileFor((await app.catalog.entry(grab.id))!, 'wide');
    expect(await Bun.file(grabFile).exists()).toBe(true);

    // Nothing changed: the same URL, across rescans and restarts.
    await rescan();
    expect((await byTitle('movies', 'Frog Tales')).posterUrl).toBe(grab.posterUrl);
    const restarted = (await items('movies', newApp())).find((i) => i.id === grab.id)!;
    expect(restarted.posterUrl).toBe(grab.posterUrl);

    // A poster.jpg lands: a new URL, the image is served, the old grab is gone.
    await writeFakeLibrary(dir, [image('poster.jpg', 'red', 120, 200)]);
    await rescan();
    const added = await byTitle('movies', 'Frog Tales');
    expect(added.posterUrl).not.toBe(grab.posterUrl);
    const addedRes = await get(added.posterUrl);
    expect(addedRes.status).toBe(200);
    expect(addedRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect((await posterColor(await bytes(addedRes)))[0]).toBeGreaterThan(200);
    expect(await Bun.file(grabFile).exists()).toBe(false);
    // The old URL gets the new poster too, revalidated (not cached for good).
    const oldRes = await get(grab.posterUrl);
    expect(oldRes.headers.get('cache-control')).toBe('no-cache');
    expect((await posterColor(await bytes(oldRes)))[0]).toBeGreaterThan(200);

    // Replaced (other content): another URL and the new image.
    await rm(path.join(dir, 'poster.jpg'));
    await writeFakeLibrary(dir, [image('poster.jpg', 'blue', 120, 200)]);
    await rescan();
    const replaced = await byTitle('movies', 'Frog Tales');
    expect(replaced.posterUrl).not.toBe(added.posterUrl);
    expect(replaced.posterUrl).not.toBe(grab.posterUrl);
    const [, , blue] = await posterColor(await bytes(await get(replaced.posterUrl)));
    expect(blue).toBeGreaterThan(200);
    await rm(dir, { recursive: true });
    await rescan();
  });

  it('does not keep a black frame grab as the poster', async () => {
    const dir = path.join(mediaRoot, 'Movies', 'Black');
    await writeFakeLibrary(dir, [video('Black.mp4', 0, 'color=c=black')], {
      width: 160,
      height: 90,
    });
    await rescan();
    const item = await byTitle('movies', 'Black');
    const res = await get(item.posterUrl);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const entry = (await app.catalog.entry(item.id))!;
    expect(await Bun.file(app.posters.fileFor(entry, 'wide')).exists()).toBe(false);
    // Served as a stand-in for a while, rendered again after a rescan.
    const before = app.posters.generated;
    await get(item.posterUrl);
    expect(app.posters.generated).toBe(before);
    await rescan();
    await get(item.posterUrl);
    expect(app.posters.generated).toBe(before + 1);
    await rm(dir, { recursive: true });
    await rescan();
  });

  it('writes posters under DATA_DIR/posters', async () => {
    const [first] = await items('movies');
    const entry = await app.catalog.entry(first.id);
    const file = app.posters.fileFor(entry!, 'wide');
    expect(file.startsWith(path.join(config.dataDir, 'posters'))).toBe(true);
    expect(Bun.file(file).size).toBeGreaterThan(1000);
    expect(
      Buffer.from(await Bun.file(file).arrayBuffer())
        .subarray(0, 2)
        .toString('hex'),
    ).toBe('ffd8');
  });
});

describe('GET /api/categories/:id/album', () => {
  it('shows a media category’s albums and own items, and opens an album', async () => {
    const top = (await getJson<Album>('/api/categories/holiday-pics/album')).body;
    const trip = await byTitle('holiday-pics', 'Trip');
    expect(top).toMatchObject({ id: '', categoryId: 'holiday-pics', name: 'Photos' });
    expect(top.breadcrumb).toEqual([{ id: '', name: 'Photos' }]);
    expect(top.items.map((i) => i.title)).toEqual(['Pic']);
    expect(top.albums).toEqual([
      { id: expect.any(String), name: '2024', itemCount: 1, coverUrl: trip.posterUrl },
    ]);
    const inner = (
      await getJson<Album>(`/api/categories/holiday-pics/album?album=${top.albums[0].id}`)
    ).body;
    expect(inner.breadcrumb.map((b) => b.name)).toEqual(['Photos', '2024']);
    expect(inner.breadcrumb[0].id).toBe('');
    expect(inner.items.map((i) => i.title)).toEqual(['Trip']);
    expect(inner.albums).toEqual([]);
  });

  it('mixes videos and photos in one album, in file-name order', async () => {
    const clips = (await getJson<Album>('/api/categories/clips/album')).body;
    expect(clips.items).toEqual([]);
    expect(clips.albums.map((a) => [a.name, a.itemCount])).toEqual([['2024 Trip', 2]]);
    const trip = (await getJson<Album>(`/api/categories/clips/album?album=${clips.albums[0].id}`))
      .body;
    expect(trip.items.map((i) => [i.title, i.kind])).toEqual([
      ['GX01', 'video'],
      ['GX02', 'video'],
    ]);
  });

  it('gives movie categories one level with every item', async () => {
    const movies = (await getJson<Album>('/api/categories/movies/album')).body;
    expect(movies.albums).toEqual([]);
    expect(movies.items).toEqual(await items('movies'));
  });

  it('404s for an unknown category or album', async () => {
    expect((await getJson('/api/categories/nope/album')).status).toBe(404);
    expect((await getJson('/api/categories/holiday-pics/album?album=nope')).status).toBe(404);
  });
});

describe('POST /api/rescan', () => {
  it('picks up new files and new folders', async () => {
    await writeFakeLibrary(
      mediaRoot,
      [
        { ...image('holiday pics/Fresh.jpg', 'white', 160, 90), ageDays: -1 },
        video('Shows/New Show/Pilot.mp4', 0),
      ],
      { width: 160, height: 90 },
    );
    const res = await rescan();
    expect(res.status).toBe(200);
    expect(((await res.json()) as { itemCount: number }).itemCount).toBe(12);
    const { body } = await getJson<MediaItem[]>('/api/recent?limit=1');
    expect(body[0].title).toBe('Fresh');
    expect((await items('shows')).map((i) => i.title)).toContain('New Show');
  });
});

describe('staying inside MEDIA_ROOT', () => {
  let outside: string;

  beforeAll(async () => {
    outside = path.join(root, 'outside');
    await writeFakeLibrary(outside, [video('Secret/Leak.mp4', 0), video('Leak2.mp4', 0)], {
      width: 160,
      height: 90,
    });
    await symlink(path.join(outside, 'Secret'), path.join(mediaRoot, 'Linked')); // a category?
    await symlink(path.join(outside, 'Secret'), path.join(mediaRoot, 'Movies', 'LinkedDir'));
    await symlink(path.join(outside, 'Leak2.mp4'), path.join(mediaRoot, 'Movies', 'Leak2.mp4'));
    await rescan();
  });

  it('does not follow symlinks to folders or files', async () => {
    const cats = (await getJson<Category[]>('/api/categories')).body.map((c) => c.id);
    expect(cats).not.toContain('linked');
    const titles = (await getJson<MediaItem[]>('/api/recent?limit=200')).body.map((i) => i.title);
    expect(titles.some((t) => t.includes('Leak'))).toBe(false);
    expect(titles).not.toContain('LinkedDir');
  });

  it('refuses refs and folders outside the root', async () => {
    const source = new LocalFolderSource(mediaRoot);
    for (const bad of ['..', '../outside', 'Movies/../..', '/etc', '.trash', '']) {
      expect(source.scanFolder(bad)).rejects.toThrow();
    }
    expect(() => source.resolve('../outside/Leak2.mp4')).toThrow(/escapes/);
    expect(await source.stat('../outside/Leak2.mp4')).toBeNull();
    expect(await source.stat('Movies/Leak2.mp4')).toBeNull(); // the symlink itself
    expect(source.file('../../etc/passwd')).toBeNull();
  });
});
