import type { CategoryKind, MediaKind } from '@orcflix/shared';
import { kindFromName } from '../categories.js';
import { baseName, kindOf, titleFromFilename } from './kinds.js';
import type { SourceFile, SourceFolder } from './source.js';
import { episodeLabel, isSeries, looksLikeSeries, parseEpisode, seasonDir } from './series.js';
import { cleanTitle, type CleanTitle } from './title.js';
import {
  assignSidecars,
  findSidecars,
  folderSubtitles,
  subtitleFiles,
  subtitleId,
  type SidecarMatch,
} from './subtitles.js';

/**
 * The library layout rule, the same for every source:
 *
 *   root/                      loose files here belong to no category
 *     <Category>/              one category per direct subfolder
 *       Loose Movie.mkv        a loose video is an item (title from the file name)
 *                              movie titles are cleaned (cleanTitle: 'Grumble.2024.BRRip' -> 'Grumble')
 *       Pirate Cove/           a movie folder: exactly one video inside
 *         Pirate.Cove.1953.mkv   the item, titled "Pirate Cove" (the folder name)
 *         poster.jpg             its poster (see pickPoster)
 *         Pirate Cove.en.srt     its subtitles: every subtitle file in the folder
 *       Crtani/                folders without exactly one video are walked into, so
 *         Lark and the Toad/   movie folders can be nested ('Movies/Crtani/...')
 *       Moss Knight/           a series (see series.ts): one tile, its poster.jpg the poster;
 *         Season 1/S01E01.mkv    every video under it is an episode ('Moss Knight – S1 E1')
 *       Clips/                 other folders with several videos: each is an item, titled
 *         a.mkv  b.mkv           with the folder ("Clips – a"), subtitles matched by file name
 *
 * In movie categories images are never items (they are posters or ignored). In media
 * categories (photos, camera clips) every image and video is an item.
 */

export interface PlannedSubtitle extends SidecarMatch {
  id: string;
  ref: string;
  version: string;
  sizeBytes: number;
}

export interface PlannedItem {
  file: SourceFile;
  kind: MediaKind;
  title: string;
  /** Movie categories: the release year found in the name (never in the title). */
  year?: number;
  /** An image in the movie's folder to make the poster from; else a frame grab. */
  poster?: SourceFile;
  subtitles: PlannedSubtitle[];
  /** Folder names from the category folder (exclusive) down to the file's folder. */
  path: string[];
  /** Episodes of a series only (see series.ts). */
  episode?: PlannedEpisode;
}

/** A series folder, shared by its episodes' plans. */
export interface PlannedSeries {
  /** The series folder's ref (local path / Drive folder id): the series id's seed. */
  ref: string;
  title: string;
  year?: number;
  /** The series folder's poster image (poster/folder/cover, named like it, or the only one). */
  poster?: SourceFile;
  /** Season folders, or S01E01-style names: labels read 'S1 E2'. */
  seasoned: boolean;
}

export interface PlannedEpisode {
  series: PlannedSeries;
  season?: number;
  seasonLabel: string;
  number?: number;
  episodeTitle?: string;
  label: string;
}

const files = (folder: SourceFolder, kind: MediaKind) =>
  folder.files.filter((f) => kindOf(f.name) === kind);

/** Poster names, best first; any image extension, matched case-insensitively. */
const POSTER_NAMES = ['poster', 'folder', 'cover'];
const IMAGE_ORDER = ['jpg', 'jpeg', 'png', 'webp'];

function extRank(name: string): number {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  const i = IMAGE_ORDER.indexOf(ext);
  return i < 0 ? IMAGE_ORDER.length : i;
}

/**
 * The poster image among a movie folder's images: poster.*, else folder.*, else cover.*,
 * else one named like the video ('Pirate Cove.jpg' for 'Pirate Cove.mkv'), else the folder's
 * only image. Several unnamed images: none (a frame grab is used).
 */
export function pickPoster(images: SourceFile[], videoName: string): SourceFile | undefined {
  return pickNamed(images, baseName(videoName));
}

/** poster.*, folder.*, cover.*, else `<name>.*`, else the only image. */
function pickNamed(images: SourceFile[], name: string): SourceFile | undefined {
  const named = (base: string) =>
    images
      .filter((f) => baseName(f.name).toLowerCase() === base)
      .sort((a, b) => extRank(a.name) - extRank(b.name))[0];
  for (const poster of POSTER_NAMES) {
    const hit = named(poster);
    if (hit) return hit;
  }
  return named(name.toLowerCase()) ?? (images.length === 1 ? images[0] : undefined);
}

/** Only an image named like the video ('Movie.jpg' next to 'Movie.mkv'). */
function sameNamePoster(images: SourceFile[], videoName: string): SourceFile | undefined {
  const base = baseName(videoName).toLowerCase();
  return images
    .filter((f) => baseName(f.name).toLowerCase() === base)
    .sort((a, b) => extRank(a.name) - extRank(b.name))[0];
}

/**
 * One track per subtitle file. Drive allows several files with one name (a folder uploaded
 * twice): each is a track of its own with its own id (the first by ref keeps the name's),
 * and files with identical content (same contentHash, any name) are one track, the first in
 * track order (a known language before 'und').
 */
function subtitlesFor(
  matches: Array<SidecarMatch & { id: string }>,
  subs: SourceFile[],
): PlannedSubtitle[] {
  const byName = new Map<string, SourceFile[]>();
  for (const s of [...subs].sort((a, b) => a.ref.localeCompare(b.ref))) {
    byName.set(s.name, [...(byName.get(s.name) ?? []), s]);
  }
  const used = new Map<string, number>();
  const contents = new Set<string>();
  const out: PlannedSubtitle[] = [];
  for (const m of matches) {
    const n = used.get(m.name) ?? 0;
    used.set(m.name, n + 1);
    const file = byName.get(m.name)?.[n];
    if (!file) continue;
    if (file.contentHash) {
      if (contents.has(file.contentHash)) continue;
      contents.add(file.contentHash);
    }
    const { ref, version, sizeBytes } = file;
    const id = n === 0 ? m.id : subtitleId(`${m.name}\0${ref}`);
    out.push({ ...m, id, ref, version, sizeBytes });
  }
  return out;
}

/**
 * 'Orc Life' + 'Clip' -> 'Orc Life – Clip'; 'Orc Life' + 'Orc Life Clip' stays. The folder is
 * the nearest one that is not a season folder ('Show/Season 1/Clip' -> 'Show – Clip').
 */
function withFolder(path: string[], file: CleanTitle): CleanTitle {
  const folderName = [...path].reverse().find((name) => !seasonDir(name)) ?? path.at(-1)!;
  const folder = cleanTitle(folderName);
  return file.title.toLowerCase().includes(folder.title.toLowerCase())
    ? file
    : { ...file, title: `${folder.title} – ${file.title}` };
}

/** Videos in a folder, each with the subtitles whose name matches it. */
function videosByName(
  folder: SourceFolder,
  path: string[],
  title: (video: SourceFile) => CleanTitle,
  poster: (video: SourceFile) => SourceFile | undefined,
): PlannedItem[] {
  const videos = files(folder, 'video');
  const subs = subtitleFiles(folder.files);
  const assigned = assignSidecars(
    videos.map((v) => v.name),
    subs.map((s) => s.name),
  );
  return videos.map((video) => ({
    file: video,
    kind: 'video',
    ...title(video),
    poster: poster(video),
    subtitles: subtitlesFor(findSidecars(video.name, assigned.get(video.name) ?? []), subs),
    path,
  }));
}

type DurationOf = (file: SourceFile) => number | undefined;

/** One group of a series' episodes: a season, Specials, or another named subfolder. */
interface EpisodeGroup {
  season?: number;
  label: string;
  /** Sort key: season number; Specials and named groups after the seasons. */
  order: number;
}

const SPECIALS: EpisodeGroup = { label: 'Specials', order: 100_000 };
const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/** Every video under a series folder, as episodes in play order (seasons, then the rest). */
function planSeries(folder: SourceFolder, path: string[], out: PlannedItem[]): void {
  const named = cleanTitle(folder.name);
  const images = files(folder, 'photo');
  const series: PlannedSeries = {
    ref: folder.ref,
    title: named.title,
    ...(named.year === undefined ? {} : { year: named.year }),
    seasoned: false,
  };
  const poster = pickNamed(images, folder.name);
  if (poster) series.poster = poster;

  const found: Array<{ plan: PlannedItem; group?: EpisodeGroup }> = [];
  const walk = (f: SourceFolder, p: string[], group?: EpisodeGroup) => {
    for (const plan of videosByName(
      f,
      p,
      () => ({ title: '' }),
      () => undefined,
    )) {
      found.push({ plan, group });
    }
    for (const sub of f.folders) {
      let g = group;
      if (!g) {
        const season = seasonDir(sub.name);
        if (season && season.number > 0) {
          g = { season: season.number, label: season.label, order: season.number };
        } else if (season || /^specials?$/i.test(sub.name.trim())) g = SPECIALS;
        else g = { label: cleanTitle(sub.name).title, order: 200_000 };
      }
      walk(sub, [...p, sub.name], g);
    }
  };
  walk(folder, path);

  const parsed = found.map(({ plan, group }) => ({
    plan,
    group,
    ep: parseEpisode(plan.file.name, series.title),
  }));
  series.seasoned = parsed.some((x) => x.group?.season !== undefined || x.ep.season !== undefined);
  const episodes = parsed.map(({ plan, group, ep }) => {
    let g = group;
    if (!g && ep.season !== undefined) {
      g =
        ep.season > 0
          ? { season: ep.season, label: `Season ${ep.season}`, order: ep.season }
          : SPECIALS;
    }
    g ??= series.seasoned ? SPECIALS : { label: 'Episodes', order: 0 };
    const label = episodeLabel(ep, series.seasoned, g.season) || cleanTitle(plan.file.name).title;
    const episode: PlannedEpisode = {
      series,
      ...(g.season === undefined ? {} : { season: g.season }),
      seasonLabel: g.label,
      ...(ep.episode === undefined ? {} : { number: ep.episode }),
      ...(ep.title === undefined ? {} : { episodeTitle: ep.title }),
      label,
    };
    return { plan: { ...plan, title: `${series.title} – ${label}`, episode }, group: g, episode };
  });
  episodes.sort(
    (a, b) =>
      a.group.order - b.group.order ||
      natural.compare(a.group.label, b.group.label) ||
      (a.episode.number ?? Infinity) - (b.episode.number ?? Infinity) ||
      natural.compare(a.plan.file.name, b.plan.file.name),
  );
  for (const { plan } of episodes) out.push(plan);
}

function planMovies(
  folder: SourceFolder,
  path: string[],
  out: PlannedItem[],
  durationOf: DurationOf,
): void {
  if (path.length > 0 && isSeries(folder, durationOf)) {
    planSeries(folder, path, out);
    return;
  }
  const videos = files(folder, 'video');
  const images = files(folder, 'photo');
  if (path.length > 0 && videos.length === 1) {
    const [video] = videos;
    const subs = subtitleFiles(folder.files);
    // The folder name is the title; its year, else the file name's.
    const named = cleanTitle(folder.name);
    const year = named.year ?? cleanTitle(video.name).year;
    out.push({
      file: video,
      kind: 'video',
      title: named.title,
      ...(year === undefined ? {} : { year }),
      poster: pickPoster(images, video.name),
      subtitles: subtitlesFor(
        folderSubtitles(
          video.name,
          subs.map((s) => s.name),
        ),
        subs,
      ),
      path,
    });
  } else {
    out.push(
      ...videosByName(
        folder,
        path,
        (v) => (path.length ? withFolder(path, cleanTitle(v.name)) : cleanTitle(v.name)),
        (v) => sameNamePoster(images, v.name),
      ),
    );
  }
  for (const sub of folder.folders) planMovies(sub, [...path, sub.name], out, durationOf);
}

function planMedia(folder: SourceFolder, path: string[], out: PlannedItem[]): void {
  out.push(
    ...videosByName(
      folder,
      path,
      (v) => ({ title: titleFromFilename(v.name) }),
      () => undefined,
    ),
  );
  for (const photo of files(folder, 'photo')) {
    out.push({
      file: photo,
      kind: 'photo',
      title: titleFromFilename(photo.name),
      subtitles: [],
      path,
    });
  }
  for (const sub of folder.folders) planMedia(sub, [...path, sub.name], out);
}

/**
 * A category folder's items (unsorted; a series' episodes in play order). Loose files in the
 * root are never passed here. `durationOf` helps tell a series from a film with extras.
 */
export function planCategory(
  folder: SourceFolder,
  kind: CategoryKind,
  durationOf: DurationOf = () => undefined,
): PlannedItem[] {
  const out: PlannedItem[] = [];
  if (kind === 'movies') planMovies(folder, [], out, durationOf);
  else planMedia(folder, [], out);
  return out;
}

/** Feature length: a video this long is a movie, wherever it is. */
const LONG_SEC = 40 * 60;
/** A video known to be shorter than this is a clip, even alone in a folder. */
const SHORT_SEC = 10 * 60;

/**
 * movies or media for a category without a `kind` override:
 * 1. The folder name, when it says ('Movies', 'Crtani', 'Shows' -> movies; 'Photos',
 *    'holiday pics', 'GoProVideos' -> media).
 * 2. Else the content: no videos -> media; more than 3 images per video (not counting
 *    movie-folder posters) -> media; else movies when at least half of the videos look like
 *    movies (the only video in its folder, or with subtitles, or 40+ minutes) and are not
 *    known to be under 10 minutes; else media (camera clips).
 */
export function detectKind(
  folder: SourceFolder,
  durationOf: (file: SourceFile) => number | undefined,
): CategoryKind {
  const byName = kindFromName(folder.name);
  if (byName) return byName;
  let videos = 0;
  let movieLike = 0;
  let images = 0;
  let posters = 0;
  const walk = (f: SourceFolder, depth: number) => {
    if (depth > 0 && looksLikeSeries(f)) {
      // Episodes are short and rarely subtitled, but a series is still a show.
      const all = allVideos(f);
      videos += all.length;
      movieLike += all.length;
      return;
    }
    const vids = files(f, 'video');
    const imgs = files(f, 'photo');
    const subs = subtitleFiles(f.files).map((s) => s.name);
    videos += vids.length;
    images += imgs.length;
    const alone = depth > 0 && vids.length === 1;
    if (alone && pickPoster(imgs, vids[0].name)) posters++;
    for (const v of vids) {
      const sec = durationOf(v);
      if (sec !== undefined && sec < SHORT_SEC) continue;
      const subtitled = subs.some((s) => findSidecars(v.name, [s]).length > 0);
      if (alone || subtitled || (sec !== undefined && sec >= LONG_SEC)) movieLike++;
    }
    for (const sub of f.folders) walk(sub, depth + 1);
  };
  walk(folder, 0);
  if (videos === 0) return 'media';
  if (images - posters > 3 * videos) return 'media';
  return movieLike * 2 >= videos ? 'movies' : 'media';
}

function allVideos(folder: SourceFolder): SourceFile[] {
  return [...files(folder, 'video'), ...folder.folders.flatMap(allVideos)];
}
