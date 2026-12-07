import type { MediaItem, PlaybackProgress } from '@orcflix/shared';
import { describe, expect, it } from 'bun:test';
import { planCategory } from './media/layout.js';
import { episodeLabel, isSeries, parseEpisode, seasonDir } from './media/series.js';
import type { SourceFile, SourceFolder } from './media/source.js';
import { upNextFor } from './media/up-next.js';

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
const min = 60;

describe('season folders', () => {
  it('reads Season/Sezona/S/Volume folders, not other names', () => {
    expect(seasonDir('Season 1')).toEqual({ number: 1, label: 'Season 1' });
    expect(seasonDir('Sezona 02')).toEqual({ number: 2, label: 'Season 2' });
    expect(seasonDir('S3')).toEqual({ number: 3, label: 'Season 3' });
    expect(seasonDir('season.4 (2004) 720p')).toEqual({ number: 4, label: 'Season 4' });
    expect(seasonDir('Vol. 2')).toEqual({ number: 2, label: 'Volume 2' });
    for (const name of ['Specials', 'Moss Knight', 'S1mple', 'Season', '2001', 'Seasons']) {
      expect(seasonDir(name)).toBeNull();
    }
  });
});

describe('series detection', () => {
  const seasons = folder(
    'Moss Knight',
    [file('poster.jpg')],
    [folder('Season 1', [file('Moss Knight S01E01.mkv')])],
  );

  it('season folders, SxxExx / 1x02 names, or two numbered episodes', () => {
    expect(isSeries(seasons)).toBe(true);
    expect(isSeries(folder('Show', [file('Show.S01E01.mkv')]))).toBe(true);
    expect(isSeries(folder('Show', [file('Show 1x02 Title.avi')]))).toBe(true);
    expect(isSeries(folder('Show', [file('Episode 1.mkv'), file('Episode 2.mkv')]))).toBe(true);
    expect(isSeries(folder('T&J', [file('Pip i Pog Vol 1.avi'), file('Vol 2.avi')]))).toBe(true);
  });

  it('three or more videos numbered in sequence, whatever their length', () => {
    const garden = folder('Vilinska Basta', [
      file('001 - Epizoda 1 - Mila.mkv', 100 * min),
      file('002 - Epizoda 2 - Brko.mkv', 100 * min),
      file('003 - Epizoda 3 - Gile.mkv', 100 * min),
    ]);
    expect(isSeries(garden)).toBe(true);
    // Leading numbers that are no sequence (films named after numbers): not by numbering.
    const films = folder('Numbers', [
      file('12 Grumpy Orcs.mkv', 96 * min),
      file('300.mkv', 117 * min),
      file('101 Goblins.mkv', 79 * min),
    ]);
    expect(isSeries(films, known)).toBe(false);
  });

  it('several plain videos of episode length are a series', () => {
    const tj = folder('Pip And Pog', [
      file('Classic Shorts.avi', 60 * min),
      file('Toad Tales.avi', 55 * min),
      file('Mud Trouble.avi', 62 * min),
    ]);
    expect(isSeries(tj, known)).toBe(true);
    expect(isSeries(folder('X', [file('a.mkv'), file('b.mkv'), file('c.mkv')]))).toBe(true);
  });

  it('a film with extras or in parts, or a film collection, is not', () => {
    // Two videos: a film and its trailer, or a film in two parts.
    expect(isSeries(folder('Movie', [file('Movie.mkv'), file('Movie.Trailer.mkv')]))).toBe(false);
    expect(isSeries(folder('Movie', [file('Movie.CD1.avi'), file('Movie.CD2.avi')]))).toBe(false);
    // Extras by name.
    const extras = folder('Movie', [
      file('Movie.mkv'),
      file('Trailer.mkv'),
      file('Behind the Scenes.mkv'),
    ]);
    expect(isSeries(extras)).toBe(false);
    expect(isSeries(folder('Extras', [file('a.mkv'), file('b.mkv'), file('c.mkv')]))).toBe(false);
    // Every file a part.
    const parts = folder('Long Movie', [
      file('Long Movie Part 1.mkv'),
      file('Long Movie Part 2.mkv'),
      file('Long Movie Part 3.mkv'),
    ]);
    expect(isSeries(parts)).toBe(false);
    // One long video with short ones (unnamed extras).
    const film = folder('Film', [
      file('Film.mkv', 110 * min),
      file('Gag reel.mkv', 6 * min),
      file('Alternate ending.mkv', 4 * min),
    ]);
    expect(isSeries(film, known)).toBe(false);
    // Feature films side by side.
    const collection = folder('Grumpkin', [
      file('Grumpkin.mkv', 90 * min),
      file('Grumpkin 2.mkv', 93 * min),
      file('Grumpkin the Third.mkv', 92 * min),
    ]);
    expect(isSeries(collection, known)).toBe(false);
  });

  it('a movie folder with an Extras folder stays a movie with separate extras', () => {
    const movies = folder(
      'Movies',
      [],
      [
        folder(
          'Pirate Cove',
          [file('Pirate.Cove.1953.mkv'), file('poster.jpg')],
          [folder('Extras', [file('Trailer.mkv'), file('Making of.mkv'), file('Interview.mkv')])],
        ),
      ],
    );
    const plan = planCategory(movies, 'movies');
    expect(plan.map((p) => [p.title, Boolean(p.episode)])).toEqual([
      ['Pirate Cove', false],
      ['Extras – Trailer', false],
      ['Extras – Making of', false],
      ['Extras – Interview', false],
    ]);
  });

  it('loose videos in the category folder are never a series', () => {
    const cat = folder('Shows', [file('S01E01.mkv'), file('S01E02.mkv')]);
    expect(planCategory(cat, 'movies').every((p) => !p.episode)).toBe(true);
  });
});

describe('episode names', () => {
  const parse = (name: string, series = 'Moss Knight') => parseEpisode(name, series);

  it('SxxExx and 1x02, the series name and junk dropped', () => {
    expect(parse('Moss.Knight.S01E02.The.Princess.720p.WEB-DL.x264.mkv')).toEqual({
      season: 1,
      episode: 2,
      title: 'The Princess',
    });
    expect(parse('Moss Knight - s02e10 - Knight and the Haunted House.avi')).toEqual({
      season: 2,
      episode: 10,
      title: 'Knight and the Haunted House',
    });
    expect(parse('S01E01.720p.HDTV.mkv')).toEqual({ season: 1, episode: 1 });
    // Scene-style names: REPACK, resolution, source, audio and group tags.
    expect(parse('Moss.Knight.S04E03.REPACK.1080p.BluRay.DD2.0.x264-GROUP.mkv')).toEqual({
      season: 4,
      episode: 3,
    });
    expect(parse('Moss.Knight.S01E11.1080p.BluRay.DD2.0.x264-GROUP.mkv')).toEqual({
      season: 1,
      episode: 11,
    });
    expect(parse('Show.S01E02.PROPER.The.Title.720p.mkv', 'Show')).toEqual({
      season: 1,
      episode: 2,
      title: 'The Title',
    });
    expect(parse('Moss Knight 3x05 Episode XXXVII.mp4')).toEqual({
      season: 3,
      episode: 5,
      title: 'Episode XXXVII',
    });
  });

  it('leading numbers: 001 - Epizoda 1 - Title', () => {
    expect(parse('001 - Epizoda 1 - Tajna Vilinske Baste.mkv', 'Vilinska Basta')).toEqual({
      episode: 1,
      title: 'Tajna Vilinske Baste',
    });
    expect(parse('136 - Epizoda 136.avi', 'Vilinska Basta')).toEqual({ episode: 136 });
    expect(parse('02. Vilinska Basta - Brko.mkv', 'Vilinska Basta')).toEqual({
      episode: 2,
      title: 'Brko',
    });
  });

  it('episode words, volumes and trailing numbers', () => {
    expect(parse('Pip and Pog Vol 3.avi', 'Pip And Pog')).toEqual({ episode: 3, volume: true });
    expect(parse('Pip & Pog - Volume 12 - Best Of.avi', 'Pip And Pog')).toEqual({
      episode: 12,
      volume: true,
      title: 'Best Of',
    });
    expect(parse('Pip and Pog 07.mp4', 'Pip And Pog')).toEqual({ episode: 7 });
    expect(parse('Show Episode 4 - Title.mkv', 'Show')).toEqual({ episode: 4, title: 'Title' });
    expect(parse('Pilot.mkv', 'Show')).toEqual({ title: 'Pilot' });
  });

  it('labels: S1 E1 · Title, or just the number', () => {
    expect(episodeLabel({ season: 1, episode: 2, title: 'The Princess' }, true, 1)).toBe(
      'S1 E2 · The Princess',
    );
    expect(episodeLabel({ episode: 2 }, true, 1)).toBe('S1 E2');
    expect(episodeLabel({ episode: 1, title: 'Mila' }, false)).toBe('E1 · Mila');
    expect(episodeLabel({ episode: 136 }, false)).toBe('Episode 136');
    expect(episodeLabel({ episode: 3, volume: true }, false)).toBe('Volume 3');
    expect(episodeLabel({ title: 'Pilot' }, true)).toBe('Pilot');
  });
});

describe('series plans', () => {
  const cartoons = folder(
    'Cartoons',
    [],
    [
      folder('Pirate Cove', [file('Pirate.Cove.1953.mkv'), file('poster.jpg')]),
      folder(
        'Moss Knight',
        [file('poster.jpg'), file('banner.png')],
        [
          // Out of order on purpose; Season 10 after Season 2.
          folder('Season 2', [file('Moss Knight S02E01.mkv'), file('Moss Knight S02E01.en.srt')]),
          folder('Season 10', [file('Moss Knight S10E01 - Late.mkv')]),
          folder('Season 1', [
            file('Moss Knight S01E10 - Ten.mkv'),
            file('Moss Knight S01E02 - The Princess.mkv'),
            file('Moss Knight S01E01 - The Beginning.mkv'),
          ]),
          folder('Specials', [file('Making Knight.mkv')]),
        ],
      ),
      folder('Vilinska Basta', [file('folder.jpg')], []),
    ],
  );
  cartoons.folders[2].files.push(
    file('002 - Epizoda 2 - Brko.mkv'),
    file('010 - Epizoda 10.mkv'),
    file('001 - Epizoda 1 - Mila.mkv'),
  );

  it('groups seasons in order, episodes by number, with clean titles', () => {
    const plan = planCategory(cartoons, 'movies');
    expect(plan.map((p) => [p.title, p.episode?.seasonLabel])).toEqual([
      ['Pirate Cove', undefined],
      ['Moss Knight – S1 E1 · The Beginning', 'Season 1'],
      ['Moss Knight – S1 E2 · The Princess', 'Season 1'],
      ['Moss Knight – S1 E10 · Ten', 'Season 1'],
      ['Moss Knight – S2 E1', 'Season 2'],
      ['Moss Knight – S10 E1 · Late', 'Season 10'],
      ['Moss Knight – Making Knight', 'Specials'],
      ['Vilinska Basta – E1 · Mila', 'Episodes'],
      ['Vilinska Basta – E2 · Brko', 'Episodes'],
      ['Vilinska Basta – Episode 10', 'Episodes'],
    ]);
    const knight = plan[1].episode!;
    expect(knight).toMatchObject({ season: 1, number: 1, episodeTitle: 'The Beginning' });
    expect(knight.series).toMatchObject({ ref: 'dir:Moss Knight', title: 'Moss Knight' });
    expect(knight.series.poster?.name).toBe('poster.jpg');
    expect(plan[4].subtitles.map((s) => s.lang)).toEqual(['en']);
    expect(plan[7].episode?.series.poster?.name).toBe('folder.jpg');
    expect(plan[7].episode?.season).toBeUndefined();
    // The same series object for all its episodes (the catalog groups by it).
    expect(new Set(plan.slice(1, 7).map((p) => p.episode!.series)).size).toBe(1);
  });

  it('seasons from SxxExx names when there are no season folders', () => {
    const show = folder(
      'Shows',
      [],
      [
        folder('Orc Life', [
          file('Orc_Life_S02E01.mp4'),
          file('Orc_Life_S01E02.mp4'),
          file('Orc_Life_S01E01.mp4'),
          file('Orc Life Christmas.mp4'),
        ]),
      ],
    );
    expect(planCategory(show, 'movies').map((p) => [p.title, p.episode?.seasonLabel])).toEqual([
      ['Orc Life – S1 E1', 'Season 1'],
      ['Orc Life – S1 E2', 'Season 1'],
      ['Orc Life – S2 E1', 'Season 2'],
      ['Orc Life – Christmas', 'Specials'],
    ]);
  });
});

describe('up next', () => {
  const ep = (id: string) => ({ id }) as MediaItem;
  const eps = [ep('e1'), ep('e2'), ep('e3')];
  const at = (itemId: string, positionSec: number, finished: boolean, t: number) =>
    ({
      itemId,
      positionSec,
      durationSec: 1200,
      finished,
      updatedAt: `2026-12-0${t}`,
    }) as PlaybackProgress;
  const run = (...saved: PlaybackProgress[]) => {
    const r = upNextFor(eps, (id) => saved.find((p) => p.itemId === id));
    return r && [r.item.id, r.positionSec, r.reason];
  };

  it('starts at the first, resumes the latest, goes on after a finished one', () => {
    expect(run()).toEqual(['e1', 0, 'start']);
    expect(run(at('e1', 300, false, 1))).toEqual(['e1', 300, 'resume']);
    expect(run(at('e1', 5, false, 1))).toEqual(['e1', 0, 'start']);
    expect(run(at('e1', 1200, true, 1))).toEqual(['e2', 0, 'next']);
    // The latest save decides, even when an earlier episode is further along.
    expect(run(at('e2', 400, false, 1), at('e1', 1200, true, 2))).toEqual(['e2', 400, 'resume']);
    expect(run(at('e1', 1200, true, 1), at('e2', 4, false, 2))).toEqual(['e2', 0, 'next']);
    expect(run(at('e3', 1200, true, 1))).toEqual(['e1', 0, 'again']);
    expect(upNextFor([], () => undefined)).toBeNull();
  });
});

describe('partial uploads', () => {
  const ep = (id: string, season: number | undefined, seasonLabel: string) =>
    ({
      id,
      episode: {
        seriesId: 's',
        seriesTitle: 'S',
        seasonLabel,
        label: id,
        ...(season && { season }),
      },
    }) as MediaItem;

  it('lists only the seasons and episodes that are there, in order, no gaps filled', () => {
    const knight = folder(
      'Cartoons',
      [],
      [
        folder(
          'Moss Knight',
          [file('poster.jpg')],
          [
            folder('Season 1', [
              file('Moss Knight S01E10.mkv'),
              file('Moss Knight S01E01.mkv'),
              file('Moss Knight S01E03.mkv'),
            ]),
            folder('Season 2', []), // created, nothing uploaded yet
            folder('Season 3', [file('Moss Knight S03E02.mkv')]),
            folder('Season 4', [file('poster.jpg'), file('notes.srt')]), // no video yet
          ],
        ),
      ],
    );
    const plan = planCategory(knight, 'movies');
    expect(plan.map((p) => [p.episode?.seasonLabel, p.episode?.label])).toEqual([
      ['Season 1', 'S1 E1'],
      ['Season 1', 'S1 E3'],
      ['Season 1', 'S1 E10'],
      ['Season 3', 'S3 E2'],
    ]);
  });

  it('a folder with only empty season folders shows nothing', () => {
    const empty = folder(
      'Cartoons',
      [],
      [
        folder(
          'Moss Knight',
          [file('poster.jpg')],
          [folder('Season 1', []), folder('Season 2', [])],
        ),
      ],
    );
    expect(planCategory(empty, 'movies')).toEqual([]);
  });

  it('one episode is already a series: in a season folder, or named 001 - Epizoda 1', () => {
    const cartoons = folder(
      'Cartoons',
      [],
      [
        folder(
          'Moss Knight',
          [file('poster.jpg')],
          [folder('Season 1', [file('Moss Knight S01E01.mkv')])],
        ),
        folder('Vilinska Basta', [file('poster.jpg'), file('001 - Epizoda 1 - Mila.mkv')]),
        // A film folder whose file starts with a number is still a film.
        folder('Ogre’s Eleven', [file('11 - Ogres Eleven.mkv')]),
      ],
    );
    const plan = planCategory(cartoons, 'movies');
    expect(plan.map((p) => [p.title, p.episode?.series.title])).toEqual([
      ['Moss Knight – S1 E1', 'Moss Knight'],
      ['Vilinska Basta – E1 · Mila', 'Vilinska Basta'],
      ['Ogre’s Eleven', undefined],
    ]);
  });

  it('up next skips missing episodes and seasons, but not into Specials', () => {
    const eps = [
      ep('s1e1', 1, 'Season 1'),
      ep('s1e3', 1, 'Season 1'),
      ep('s3e2', 3, 'Season 3'),
      ep('pilot', undefined, 'Specials'),
    ];
    const done = (itemId: string) =>
      ({
        itemId,
        positionSec: 1,
        durationSec: 1,
        finished: true,
        updatedAt: 'x',
      }) as PlaybackProgress;
    const after = (id: string) => upNextFor(eps, (i) => (i === id ? done(i) : undefined));
    expect(after('s1e1')).toMatchObject({ item: { id: 's1e3' }, reason: 'next' });
    expect(after('s1e3')).toMatchObject({ item: { id: 's3e2' }, reason: 'next' });
    expect(after('s3e2')).toMatchObject({ item: { id: 's1e1' }, reason: 'again' });
  });
});
