import { describe, expect, it } from 'bun:test';
import { buildCategories, kindFromName, parseOverrides, slugify } from './categories.js';
import { detectKind, pickPoster, planCategory } from './media/layout.js';
import type { SourceFile, SourceFolder } from './media/source.js';
import { folderSubtitles, looseSidecar, numberLabels } from './media/subtitles.js';

const file = (name: string, durationSec?: number): SourceFile => ({
  ref: `ref:${name}`,
  name,
  sizeBytes: 1,
  addedAt: new Date(0),
  version: '1',
  ...(durationSec !== undefined ? { durationSec } : {}),
});
const folder = (name: string, files: SourceFile[], folders: SourceFolder[] = []): SourceFolder => ({
  ref: `dir:${name}`,
  name,
  files,
  folders,
});
const known = (f: SourceFile) => f.durationSec;

describe('category ids and order', () => {
  it('slugs folder names', () => {
    expect(slugify('Movies')).toBe('movies');
    expect(slugify('holiday pics')).toBe('holiday-pics');
    expect(slugify('Old Backup (2019)')).toBe('old-backup-2019');
    expect(slugify('Crtani Đak čćšž')).toBe('crtani-dak-ccsz');
    expect(slugify('***')).toBe('folder');
    expect(slugify('x'.repeat(60))).toHaveLength(40);
  });

  it('keeps ids unique and away from the client’s own (home)', () => {
    const cats = buildCategories(
      [
        { ref: '1', name: 'movies' },
        { ref: '2', name: 'Movies' },
        { ref: '3', name: 'Mövies' },
        { ref: '4', name: 'Home' },
        { ref: '5', name: '!!!' },
      ],
      {},
    );
    expect(cats.map((c) => [c.folderName, c.id])).toEqual([
      ['!!!', 'folder'],
      ['Home', 'home-2'],
      ['Movies', 'movies'],
      ['movies', 'movies-2'],
      ['Mövies', 'movies-3'],
    ]);
  });

  it('applies overrides by folder name: label, icon, shape, order, kind, hidden', () => {
    const cats = buildCategories(
      [
        { ref: 'a', name: 'Alpha' },
        { ref: 'b', name: 'Beta' },
        { ref: 'g', name: 'GoProVideos' },
        { ref: 'u', name: 'Archive' },
      ],
      parseOverrides({
        goprovideos: { label: 'GoPro', icon: 'camera', posterShape: 'tall', order: 2 },
        Beta: { order: 1, kind: 'media' },
        Archive: { hidden: true },
      }),
    );
    expect(cats.map((c) => c.id)).toEqual(['beta', 'goprovideos', 'alpha']);
    expect(cats[0]).toMatchObject({ label: 'Beta', kind: 'media', order: 1, icon: '' });
    expect(cats[1]).toMatchObject({ label: 'GoPro', icon: 'camera', posterShape: 'tall' });
    expect(cats[2]).toMatchObject({ label: 'Alpha', posterShape: 'wide' });
    expect(cats[2].kind).toBeUndefined();
  });

  it('validates the overrides file', () => {
    expect(() => parseOverrides([])).toThrow(/object keyed by folder name/);
    expect(() => parseOverrides({ A: 'x' })).toThrow(/must be an object/);
    expect(() => parseOverrides({ A: { label: '' } })).toThrow(/label/);
    expect(() => parseOverrides({ A: { posterShape: 'square' } })).toThrow(/posterShape/);
    expect(() => parseOverrides({ A: { kind: 'photos' } })).toThrow(/kind/);
    expect(() => parseOverrides({ A: { order: '1' } })).toThrow(/order/);
    expect(() => parseOverrides({ A: { hidden: 'yes' } })).toThrow(/hidden/);
    const warnings: string[] = [];
    expect(
      parseOverrides({ A: { folder: 'Movies', label: 'A' } }, (m) => warnings.push(m)),
    ).toEqual({
      A: { label: 'A' },
    });
    expect(warnings[0]).toContain("unknown key 'folder'");
  });

  it('accepts the committed categories.json (neutral defaults, nothing hidden)', async () => {
    const raw = await Bun.file(new URL('../categories.json', import.meta.url)).json();
    const overrides = parseOverrides(raw);
    expect(Object.keys(overrides)).toEqual([
      'Movies',
      'Shows',
      'Cartoons',
      'GoProVideos',
      'Home Videos',
      'Photos',
    ]);
    expect(Object.values(overrides).some((o) => o.hidden)).toBe(false);
  });
});

describe('poster image priority', () => {
  const imgs = (...names: string[]) => names.map((n) => file(n));
  const pick = (names: string[], video = 'Movie.mkv') => pickPoster(imgs(...names), video)?.name;

  it('poster.*, then folder.*, then cover.*, then the video’s name, then the only image', () => {
    expect(pick(['a.jpg', 'cover.jpg', 'folder.jpg', 'Poster.PNG'])).toBe('Poster.PNG');
    expect(pick(['a.jpg', 'cover.jpg', 'folder.webp'])).toBe('folder.webp');
    expect(pick(['a.jpg', 'cover.jpg', 'Movie.jpg'])).toBe('cover.jpg');
    expect(pick(['a.jpg', 'Movie.jpg'])).toBe('Movie.jpg');
    expect(pick(['still.png'])).toBe('still.png');
    expect(pick(['a.jpg', 'b.jpg'])).toBeUndefined();
    expect(pick([])).toBeUndefined();
  });

  it('prefers jpg over png over webp for the same name', () => {
    expect(pick(['poster.webp', 'poster.png', 'poster.jpg'])).toBe('poster.jpg');
    expect(pick(['poster.webp', 'poster.png'])).toBe('poster.png');
  });
});

describe('layout', () => {
  const movies = folder(
    'Movies',
    [file('Loose.mkv'), file('scale.jpg')],
    [
      folder('Pirate Cove', [
        file('Pirate.Cove.1953.mkv'),
        file('poster.jpg'),
        file('Pirate Cove.en.srt'),
        file('English.srt'),
      ]),
      folder('Crtani', [], [folder('Lark and the Toad', [file('lark.mp4'), file('x.png')])]),
      folder('Orc Life', [file('S01E01.mkv'), file('S01E02.mkv'), file('S01E02.sr.srt')]),
    ],
  );

  it('movie categories: loose videos, movie folders (nested too), series', () => {
    const plan = planCategory(movies, 'movies');
    expect(plan.map((p) => [p.title, p.file.name, p.poster?.name])).toEqual([
      ['Loose', 'Loose.mkv', undefined],
      ['Pirate Cove', 'Pirate.Cove.1953.mkv', 'poster.jpg'],
      ['Lark and the Toad', 'lark.mp4', 'x.png'],
      ['Orc Life – S1 E1', 'S01E01.mkv', undefined],
      ['Orc Life – S1 E2', 'S01E02.mkv', undefined],
    ]);
    expect(plan.every((p) => p.kind === 'video')).toBe(true);
    expect(plan[1].subtitles.map((s) => s.ref)).toEqual([
      'ref:English.srt',
      'ref:Pirate Cove.en.srt',
    ]);
    expect(plan[2].path).toEqual(['Crtani', 'Lark and the Toad']);
    expect(plan[3].subtitles).toEqual([]);
    expect(plan[4].subtitles.map((s) => s.lang)).toEqual(['sr']);
  });

  it('movie titles are cleaned, the year kept apart; media names are not', () => {
    const messy = folder(
      'Movies',
      [file('The.Goblin.Code.1999.1080p.BluRay.x264-GROUP.mkv')],
      [
        folder('Grumble Brrip 2024', [file('grumble.mkv')]),
        folder('Pirate Cove', [file('Pirate.Cove.1953.DVDRip.mkv')]),
        folder('Orc.Life.2020', [file('S01E01.720p.HDTV.mkv'), file('S01E02.mkv')]),
      ],
    );
    expect(planCategory(messy, 'movies').map((p) => [p.title, p.year])).toEqual([
      ['The Goblin Code', 1999],
      ['Grumble', 2024],
      ['Pirate Cove', 1953],
      ['Orc Life – S1 E1', undefined],
      ['Orc Life – S1 E2', undefined],
    ]);
    const clips = folder('GoPro', [file('GX010123.MP4'), file('Trip.2024.1080p.mp4')]);
    expect(planCategory(clips, 'media').map((p) => [p.title, p.year])).toEqual([
      ['GX010123', undefined],
      ['Trip 2024 1080p', undefined],
    ]);
  });

  it('media categories: every image and video is an item', () => {
    const plan = planCategory(movies, 'media');
    expect(plan.filter((p) => p.kind === 'photo').map((p) => p.file.name)).toEqual([
      'scale.jpg',
      'poster.jpg',
      'x.png',
    ]);
    expect(plan.filter((p) => p.kind === 'video')).toHaveLength(5);
    expect(plan.every((p) => !p.poster)).toBe(true);
  });

  it('reads languages from any subtitle name in a movie folder', () => {
    expect(looseSidecar('Pirate Cove.sr.forced.srt')).toMatchObject({
      lang: 'sr',
      label: 'Serbian (forced)',
    });
    expect(looseSidecar('English.srt')).toMatchObject({ lang: 'en', label: 'English' });
    expect(looseSidecar('Pirate Cove.srt')).toMatchObject({ lang: 'und', label: 'Default' });
    expect(folderSubtitles('Movie.mkv', ['Movie.en.srt', 'x.sr.srt']).map((s) => s.lang)).toEqual([
      'en',
      'sr',
    ]);
  });
});

describe('subtitle files', () => {
  const sub = (name: string, ref: string, contentHash?: string): SourceFile => ({
    ...file(name),
    ref,
    ...(contentHash && { contentHash }),
  });

  it('one track per file: same-name files apart, identical content once', () => {
    const plan = planCategory(
      folder(
        'Movies',
        [],
        [
          folder('Film', [
            file('Film.mkv'),
            sub('Film.sr.srt', 'b', 'same'),
            sub('Film.sr.srt', 'a', 'same'),
            sub('Film.srt', 'c', 'same'), // an untagged copy: the tagged one is kept
            sub('Film.en.srt', 'd', 'other'),
            sub('Film.en.srt', 'e', 'other2'),
            sub('Notes.srt', 'f'), // no hash (local files): never merged
            sub('Notes.srt', 'g'),
          ]),
        ],
      ),
      'movies',
    );
    const tracks = plan[0].subtitles;
    expect(tracks.map((t) => [t.lang, t.ref])).toEqual([
      ['en', 'd'],
      ['en', 'e'],
      ['sr', 'a'],
      ['und', 'f'],
      ['und', 'g'],
    ]);
    expect(new Set(tracks.map((t) => t.id)).size).toBe(5);
  });

  it('numbers labels that are still the same', () => {
    const t = (base: string) => ({ base, label: base });
    expect(
      numberLabels([t('Serbian'), t('Serbian'), t('English'), t('Serbian')]).map((x) => x.label),
    ).toEqual(['Serbian', 'Serbian 2', 'English', 'Serbian 3']);
  });
});

describe('kind detection', () => {
  it('trusts names that say it', () => {
    for (const n of ['Movies', 'Cartoons', 'Crtani', 'Shows', 'Filmovi', 'TV Series']) {
      expect(kindFromName(n)).toBe('movies');
    }
    for (const n of ['Photos', 'holiday pics', 'GoProVideos', 'GoPro', 'Videos', 'Clips']) {
      expect(kindFromName(n)).toBe('media');
    }
    expect(kindFromName('Archive')).toBeUndefined();
    // A media name wins over the content.
    const gopro = folder('GoProVideos', [], [folder('Bali', [file('GX01.MP4')])]);
    expect(detectKind(gopro, known)).toBe('media');
  });

  it('movie folders -> movies', () => {
    const f = folder(
      'Stuff',
      [],
      [
        folder('A', [file('A.mkv'), file('poster.jpg')]),
        folder('B', [file('B.mkv'), file('B.srt')]),
      ],
    );
    expect(detectKind(f, known)).toBe('movies');
  });

  it('feature-length loose videos -> movies; short loose clips -> media', () => {
    const long = folder('Stuff', [file('a.mp4', 5400), file('b.mp4', 6000), file('c.mp4', 300)]);
    expect(detectKind(long, known)).toBe('movies');
    const clips = folder('Stuff', [file('a.mp4', 30), file('b.mp4', 60)]);
    expect(detectKind(clips, known)).toBe('media');
    const unknown = folder('Stuff', [file('a.mp4'), file('b.mp4')]);
    expect(detectKind(unknown, known)).toBe('media');
  });

  it('camera days (several clips per folder, short clips alone) -> media', () => {
    const f = folder(
      'Trips',
      [],
      [
        folder('Austria', [file('GX1.MP4', 40), file('GX2.MP4', 50)]),
        folder('Bali', [file('GX3.MP4', 70), file('GX4.MP4', 20), file('GX5.MP4', 25)]),
        folder('New folder', [file('GX6.MP4', 15)]),
      ],
    );
    expect(detectKind(f, known)).toBe('media');
  });

  it('mostly images -> media; no videos -> media', () => {
    const imgs = Array.from({ length: 40 }, (_, i) => file(`IMG_${i}.jpg`));
    expect(detectKind(folder('Desk', [...imgs, file('a.mov', 4000)]), known)).toBe('media');
    expect(detectKind(folder('Desk', [file('a.png')]), known)).toBe('media');
    expect(detectKind(folder('Empty', []), known)).toBe('media');
  });
});
