import { isMediaFile } from './kinds.js';
import { isSubtitleFile } from './subtitles.js';

/**
 * Display titles for movies: 'Grumble Brrip 2024' -> { title: 'Grumble', year: 2024 }.
 *
 * 1. A media/subtitle extension is dropped; '[...]' groups are always junk; '(...)' groups
 *    are junk when they hold a year or only release words ('(Director's Cut)' stays).
 * 2. Dots/underscores become spaces ('H.264', 'DD5.1' are kept whole first).
 * 3. The title is everything before the first release marker: a resolution, source, codec,
 *    audio, language or release tag, a junk group, or the LAST plausible year
 *    (1900..next year) that has a title in front of it ('1905 2019' -> '1905', 2019;
 *    '1999 (2009)' -> '1999'; 'Sky Hunter 2049' keeps 2049, it is no plausible year).
 * 4. After a cut, release words such as 'Extended' or 'Proper' are dropped from the title's end.
 * 5. All-lower names (and all-upper release names) get title case; mixed case stays.
 * Nothing left: the name with dots/underscores as spaces.
 */
export interface CleanTitle {
  title: string;
  year?: number;
}

/** Release markers: the title ends at the first one (never at the first word). */
const MARKERS = new Set(
  [
    // resolutions and video formats
    '4k',
    '8k',
    'uhd',
    'hdr',
    'hdr10',
    'hdr10+',
    'sdr',
    // sources
    'brrip',
    'bdrip',
    'bluray',
    'blu-ray',
    'bdremux',
    'remux',
    'web-dl',
    'webdl',
    'webrip',
    'web-rip',
    'hdrip',
    'dvdrip',
    'dvd-rip',
    'dvdscr',
    'dvd',
    'dvd5',
    'dvd9',
    'hdtv',
    'pdtv',
    'sdtv',
    'hdcam',
    'camrip',
    'hdts',
    'telesync',
    'r5',
    'vhsrip',
    'tvrip',
    'amzn',
    // codecs
    'x264',
    'x265',
    'h264',
    'h265',
    'hevc',
    'avc',
    'xvid',
    'divx',
    '10bit',
    '8bit',
    '10-bit',
    '8-bit',
    // audio
    'aac',
    'ac3',
    'eac3',
    'dts',
    'dts-hd',
    'dtshd',
    'truehd',
    'atmos',
    'mp3',
    'flac',
    '6ch',
    '2ch',
    'ddp',
    // language and subtitle tags
    'eng',
    'subs',
    'subbed',
    'multi',
    'multisub',
    'multisubs',
    'hc',
    'hardsub',
    'dublado',
    'srpski',
    'sinhronizovano',
    'sinhronizacija',
    'titlovi',
    'hrvatski',
    'nordic',
    'dubbed',
    // release groups and sites
    'yify',
    'yts',
    'yts.mx',
    'yts.am',
    'yts.lt',
    'yts.ag',
    'rarbg',
    'etrg',
    'evo',
    'fgt',
    'ettv',
    'eztv',
    'galaxyrg',
    'tgx',
    'ion10',
    'axxo',
  ].map((w) => w.toLowerCase()),
);

/** Release words dropped from the end of a title, never a marker themselves ('The Proper'). */
const TRAILING = new Set([
  'proper',
  'repack',
  'extended',
  'unrated',
  'remastered',
  'limited',
  'internal',
  'uncut',
  'dual',
  'sub',
  'rip',
]);

/** 'REPACK', 'PROPER', 'EXTENDED', ...: a release word, never a title on its own. */
export function isReleaseWord(word: string): boolean {
  return TRAILING.has(word.toLowerCase());
}

const RESOLUTION = /^\d{3,4}[pi]$/i;
const AUDIO = /^(dd|ddp|dd\+|aac|dts|ac3|eac3|truehd|atmos)[+]?\d\.\d$/i;
const CHANNELS = /^\d\.\d(ch)?$/i;
/** A group that is never part of a title (the brackets are kept as one token). */
const GROUP = '\uE000';

function isYear(word: string): number | undefined {
  if (!/^\d{4}$/.test(word)) return undefined;
  const year = Number(word);
  return year >= 1900 && year <= new Date().getFullYear() + 1 ? year : undefined;
}

export function isMarker(word: string): boolean {
  const w = word.toLowerCase();
  if (w === GROUP || MARKERS.has(w) || RESOLUTION.test(w) || AUDIO.test(w)) return true;
  // 'x264-GROUP', 'AAC-GROUP', '2019-EVO': a marker with the release group glued on
  const dash = w.indexOf('-');
  return (
    dash > 0 && dash < w.length - 1 && (isMarker(w.slice(0, dash)) || !!isYear(w.slice(0, dash)))
  );
}

/** Words of a '(...)' group are all release junk (or a year). */
function junkGroup(inner: string): boolean {
  const words = splitWords(inner);
  return (
    words.length > 0 &&
    words.every(
      (w) => isMarker(w) || isYear(w) || CHANNELS.test(w) || TRAILING.has(w.toLowerCase()),
    )
  );
}

function splitWords(text: string): string[] {
  return text
    .replace(/\b([hx])\.(26[45])\b/gi, '$1$2') // H.264 -> H264
    .replace(/(?<!\d)(\d)\.(\d)(?!\d)/g, '$1\uE001$2') // 5.1, DD5.1, 2.0 stay whole
    .replace(/_+|\.+(?!\s|$)/g, ' ') // 'Mr. Bog' keeps its dot
    .replace(/\uE001/g, '.')
    .split(/\s+/)
    .filter(Boolean);
}

const SMALL = new Set([
  'a',
  'an',
  'and',
  'as',
  'at',
  'but',
  'by',
  'for',
  'in',
  'of',
  'on',
  'or',
  'the',
  'to',
  'vs',
]);
const ROMAN = /^(i{1,3}|iv|vi{0,3}|ix|xi{0,3})$/i;

/**
 * 'pirate cove' -> 'Pirate Cove'; 'PIRATE.COVE.1953' -> 'Pirate Cove' (all caps only in a release
 * name, so a clean 'ROB·O' stays); 'The iPhone Movie' stays as it is.
 */
function fixCase(title: string, releaseName: boolean): string {
  const letters = title.replace(/[^\p{L}]/gu, '');
  const lower = letters === letters.toLowerCase();
  const upper = letters === letters.toUpperCase();
  if (!letters || !(lower || (upper && releaseName))) return title;
  return title
    .split(' ')
    .map((word, i) => {
      if (/\d/.test(word)) return word; // 'S01E01', '3D', 'R2D2'
      const w = word.toLowerCase();
      if (ROMAN.test(w) && i > 0) return w.toUpperCase();
      if (i > 0 && SMALL.has(w)) return w;
      return w.replace(/(^|[-/])(\p{L})/gu, (_, sep: string, c: string) => sep + c.toUpperCase());
    })
    .join(' ');
}

const tidy = (s: string) => s.replace(/\s+/g, ' ').replace(/^[\s\-–:,]+|[\s\-–:,]+$/g, '');

/** Clean a movie's folder or file name for display. See the comment above. */
export function cleanTitle(name: string): CleanTitle {
  const base =
    isMediaFile(name) || isSubtitleFile(name) ? name.slice(0, name.lastIndexOf('.')) : name;
  const fallback = tidy(base.replace(/[._]+/g, ' ')) || name;

  let year: number | undefined;
  let yearAt = -1;
  // Brackets first: a year inside is a candidate, the group itself is a cut point.
  const groups: Array<number | undefined> = [];
  const flat = base.replace(
    /\[([^\]]*)\]|\(([^)]*)\)/g,
    (whole, square?: string, round?: string) => {
      const inner = (square ?? round ?? '').trim();
      if (square === undefined && !junkGroup(inner)) return ` ${inner ? whole : ''} `;
      const y = splitWords(inner).map(isYear).filter(Boolean).at(-1);
      groups.push(y);
      return ` ${GROUP} `;
    },
  );

  const words = splitWords(flat);
  // Leading junk groups ('[GROUP] Movie') never end the title.
  while (words[0] === GROUP) {
    words.shift();
    groups.shift();
  }

  let group = 0;
  let cut = words.length;
  words.forEach((word, i) => {
    let y: number | undefined;
    if (word === GROUP) y = groups[group++];
    else if (i > 0) y = isYear(word);
    if (y !== undefined && i > 0) {
      year = y;
      yearAt = i;
    }
    if (i > 0 && cut === words.length && isMarker(word)) cut = i;
  });
  if (yearAt > 0) cut = Math.min(cut, yearAt);

  const kept = words.slice(0, cut).filter((w) => w !== GROUP);
  while (cut < words.length && kept.length > 1 && TRAILING.has(kept.at(-1)!.toLowerCase()))
    kept.pop();
  const raw = tidy(kept.join(' '));
  const title = fixCase(raw, raw !== tidy(base));
  if (!title || kept.every(isMarker)) return { title: fallback };
  return year === undefined ? { title } : { title, year };
}
