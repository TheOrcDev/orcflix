import { baseName, kindOf } from './kinds.js';
import type { SourceFile, SourceFolder } from './source.js';
import { cleanTitle, isMarker, isReleaseWord } from './title.js';

/**
 * TV series in movie categories.
 *
 * A folder below the category folder is a series when:
 * 1. it has a season folder ('Season 1', 'Sezona 2', 'S3', 'Volume 1') with videos in it; or
 * 2. a video in it is named like an episode with a season ('S01E02', '1x02') or with a leading
 *    number and an episode word ('001 - Epizoda 1 - ...'; one is enough, so a series whose
 *    upload has only just started is one already), or two or more are numbered as episodes or
 *    volumes ('Episode 3', 'Epizoda 3', 'E03', 'Vol 2'); or
 * 3. it holds three or more videos side by side that are not one movie with extras or parts:
 *    a. leading numbers in sequence ('001 - Epizoda 1 - ...', '02. Title'), or
 *    b. none named as an extra (trailer, sample, featurette, making of, ...), not every one a
 *       part (CD1, Part 2, Disc 1, 1of2), not every one known to be feature length (70+ min,
 *       a film collection), and not one long video with short ones (a film and its extras).
 * Two plain videos (a film and its trailer, a film in two parts) stay separate items, and a
 * folder named like extras ('Extras', 'Featurettes') is never a series by rule 3.
 */

/** A season-like folder: 'Season 1', 'Sezona 02', 'S3', 'Season 1 (2001)', 'Vol. 2'. */
const SEASON_DIR =
  /^(season|sezona|serija|staffel|saison|temporada|s|vol(?:ume)?)[\s._-]*0*(\d{1,3})(?![\p{L}\p{N}])/iu;
const EXTRAS_DIR =
  /^(extras?|bonus(es)?|featurettes?|behind the scenes|deleted scenes|trailers?|samples?|specials?|making of)$/i;

const SXXEXX = /(?<![\p{L}\p{N}])s(\d{1,2})[\s._-]?e(\d{1,3})(?:-?e\d{1,3})*(?!\d)/iu;
const NXNN = /(?<![\p{L}\p{N}])(\d{1,2})x(\d{2,3})(?![\p{L}\p{N}])/iu;
const EPISODE_WORD =
  /(?<![\p{L}\p{N}])(?:(?:episode|epizoda|epizode|ep\.?)[\s._-]*|e)0*(\d{1,4})(?!\d)/iu;
const VOLUME = /(?<![\p{L}\p{N}])vol(?:ume)?\.?[\s._-]*0*(\d{1,3})(?!\d)/iu;
/** '001 - Title', '02. Title', '3 Title', '12': at most 3 digits after leading zeros (no years). */
const LEADING = /^\s*0*(\d{1,3})(?:\s*[-–._)\]]+\s*|\s+|$)/u;
const PART =
  /(?<![\p{L}\p{N}])(?:cd|dis[ck]|dvd|part|pt|deo|dio)[\s._-]*0*\d{1,2}(?!\d)|(?<!\d)\d\s*of\s*\d(?!\d)/iu;
const EXTRA =
  /(?<![\p{L}])(?:trailer|teaser|sample|featurette|behind[\s._-]the[\s._-]scenes|deleted[\s._-]scenes?|making[\s._-]of|interview|bonus|extras?)(?![\p{L}])/iu;

/** Feature films run this long; a folder of only such videos is a film collection. */
const FEATURE_SEC = 70 * 60;

export interface SeasonDir {
  number: number;
  label: string;
}

/** 'Season 1' -> { 1, 'Season 1' }; 'Sezona 02' -> { 2, 'Season 2' }; 'Vol 3' -> 'Volume 3'. */
export function seasonDir(name: string): SeasonDir | null {
  const m = SEASON_DIR.exec(name.trim());
  if (!m) return null;
  const number = Number(m[2]);
  return { number, label: `${/^vol/i.test(m[1]) ? 'Volume' : 'Season'} ${number}` };
}

export const isExtrasDir = (name: string) => EXTRAS_DIR.test(name.trim());

const videosOf = (folder: SourceFolder) => folder.files.filter((f) => kindOf(f.name) === 'video');

function hasVideos(folder: SourceFolder): boolean {
  return videosOf(folder).length > 0 || folder.folders.some(hasVideos);
}

const stem = (name: string) => (kindOf(name) ? baseName(name) : name);

/** 'S01E02', '1x02', or '001 - Epizoda 1': an episode on its own, never a film's name. */
function namedEpisode(name: string): boolean {
  if (SXXEXX.test(name) || NXNN.test(name)) return true;
  const leading = LEADING.exec(name);
  return (
    !!leading && /^(?:episode|epizoda|epizode|ep\.?)[\s._-]*\d/i.test(name.slice(leading[0].length))
  );
}

/**
 * Whether a folder (never the category folder itself) is a series; see the rules above.
 * `durationOf` gives a video's length when known (Drive metadata or ffprobe).
 */
export function isSeries(
  folder: SourceFolder,
  durationOf: (file: SourceFile) => number | undefined = () => undefined,
): boolean {
  if (folder.folders.some((f) => seasonDir(f.name) && hasVideos(f))) return true;
  const videos = videosOf(folder);
  const names = videos.map((v) => stem(v.name));
  if (names.some(namedEpisode)) return true;
  if (names.filter((n) => EPISODE_WORD.test(n) || VOLUME.test(n)).length >= 2) return true;
  if (videos.length < 3) return false;
  const numbers = names.map((n) => LEADING.exec(n)?.[1]).filter((n) => n !== undefined);
  if (numbers.length >= 3 && numbers.length * 3 >= names.length * 2) {
    const nums = numbers.map(Number);
    if (new Set(nums).size === nums.length) {
      const span = Math.max(...nums) - Math.min(...nums);
      if (span <= nums.length * 3 + 10) return true;
    }
  }
  if (isExtrasDir(folder.name) || names.some((n) => EXTRA.test(n))) return false;
  if (names.every((n) => PART.test(n)) && names.length <= 4) return false;
  const secs = videos.map(durationOf);
  if (secs.every((s) => s !== undefined)) {
    const [longest, ...others] = (secs as number[]).sort((a, b) => b - a);
    if (others.every((s) => s >= FEATURE_SEC) && longest >= FEATURE_SEC) return false;
    if (longest >= 40 * 60 && others.every((s) => s * 3 <= longest)) return false;
  }
  return true;
}

/** Strong series signals only (season folders, episode names): for category kind detection. */
export function looksLikeSeries(folder: SourceFolder): boolean {
  if (folder.folders.some((f) => seasonDir(f.name) && hasVideos(f))) return true;
  const names = videosOf(folder).map((v) => stem(v.name));
  return names.some(namedEpisode) || names.filter((n) => EPISODE_WORD.test(n)).length >= 2;
}

export interface ParsedEpisode {
  season?: number;
  episode?: number;
  /** Numbered as a volume ('Vol 3'): labelled 'Volume 3'. */
  volume?: boolean;
  /** The episode's own title, without the series name, numbers or release junk. */
  title?: string;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SEP = '[\\s._\\-–—:,&+]';

/** The series' name at the start of `text` ('Moss.Knight.' / 'Pip & Pog -'), dropped. */
function dropSeriesName(text: string, series: string): string {
  const words = series
    .toLowerCase()
    .split(/[\s._\-–—:,&+]+/)
    .filter(Boolean)
    .map((w) => (w === 'and' ? '(?:and|&|i)' : escape(w)));
  if (!words.length) return text;
  const re = new RegExp(`^${SEP}*${words.join(`${SEP}+`)}(?=${SEP}|$)`, 'iu');
  return text.replace(re, '');
}

const trimSeps = (s: string) => s.replace(/^[\s._\-–—:,)\]]+|[\s._\-–—:,([]+$/g, '');

/** Whatever is left as the episode's title: no series name, no 'Epizoda 1', no junk. */
function titleOf(text: string, series: string): string | undefined {
  let rest = trimSeps(dropSeriesName(trimSeps(text), series));
  rest = trimSeps(rest.replace(/^(?:episode|epizoda|epizode|ep\.?)[\s._-]*\d+/i, ''));
  rest = trimSeps(dropSeriesName(rest, series));
  if (!/\p{L}/u.test(rest)) return undefined;
  // 'S04E03.REPACK.1080p': release words right after the number are not a title.
  const words = rest.split(/[\s._]+/);
  while (words.length > 1 && isReleaseWord(words[0])) words.shift();
  rest = words.join(' ');
  // 'S01E01.720p.HDTV': release junk right after the number, no title.
  const first = words[0];
  if (isMarker(first) || /^\d{4}$/.test(first)) return undefined;
  const { title } = cleanTitle(rest);
  return /\p{L}/u.test(title) ? title : undefined;
}

/**
 * Season, episode number and title from an episode's file name:
 * 'Moss.Knight.S01E02.The.Princess.720p.mkv' -> { 1, 2, 'The Princess' };
 * 'Show 1x02 - Title.avi' -> { 1, 2, 'Title' }; '001 - Epizoda 1 - Mila.mkv' -> { -, 1, 'Mila' };
 * 'Pip and Pog Vol 3.avi' -> { -, 3, volume }; 'Pip and Pog 07.mp4' -> { -, 7 }.
 */
export function parseEpisode(name: string, series: string): ParsedEpisode {
  const base = stem(name);
  const marked = SXXEXX.exec(base) ?? NXNN.exec(base);
  if (marked) {
    const title = titleOf(base.slice(marked.index + marked[0].length), series);
    return { season: Number(marked[1]), episode: Number(marked[2]), ...(title && { title }) };
  }
  const leading = LEADING.exec(base);
  if (leading) {
    const title = titleOf(base.slice(leading[0].length), series);
    return { episode: Number(leading[1]), ...(title && { title }) };
  }
  const afterName = trimSeps(dropSeriesName(base, series));
  const word = EPISODE_WORD.exec(afterName) ?? EPISODE_WORD.exec(base);
  if (word) {
    const title = titleOf(afterName.slice(afterName.indexOf(word[0]) + word[0].length), series);
    return { episode: Number(word[1]), ...(title && { title }) };
  }
  const vol = VOLUME.exec(afterName);
  if (vol) {
    const title = titleOf(afterName.slice(vol.index + vol[0].length), series);
    return { episode: Number(vol[1]), volume: true, ...(title && { title }) };
  }
  const trailing = /^(.*?)[\s._-]+0*(\d{1,3})$/.exec(afterName) ?? /^0*(\d{1,3})$/.exec(afterName);
  if (trailing) {
    const num = trailing.length === 3 ? trailing[2] : trailing[1];
    const title = trailing.length === 3 ? titleOf(trailing[1], series) : undefined;
    return { episode: Number(num), ...(title && { title }) };
  }
  const title = titleOf(base, series) ?? cleanTitle(name).title;
  return { title };
}

/**
 * 'S1 E2 · The Princess', 'S1 E2' (series with seasons); 'E1 · Mila', 'Episode 1' (without);
 * 'Volume 3'; else the title.
 */
export function episodeLabel(ep: ParsedEpisode, seasoned: boolean, season?: number): string {
  const tail = ep.title ? ` · ${ep.title}` : '';
  if (ep.episode === undefined) return ep.title ?? '';
  if (ep.volume) return `Volume ${ep.episode}${tail}`;
  if (seasoned && season !== undefined && season > 0) return `S${season} E${ep.episode}${tail}`;
  return ep.title ? `E${ep.episode}${tail}` : `Episode ${ep.episode}`;
}
