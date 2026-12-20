import { createHash } from 'node:crypto';
import type { SubtitleFormat } from '@orcflix/shared';

/**
 * Sidecar subtitle extensions (matched case-insensitively). '.sub' is MicroDVD text (VobSub
 * '.sub' files, binary with an '.idx' next to them, are left out by subtitleFiles).
 */
export const SUBTITLE_EXTENSIONS = new Set<SubtitleFormat>(['srt', 'vtt', 'sub']);

export function subtitleFormatOf(name: string): SubtitleFormat | null {
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  return SUBTITLE_EXTENSIONS.has(ext as SubtitleFormat) ? (ext as SubtitleFormat) : null;
}

export function isSubtitleFile(name: string): boolean {
  return subtitleFormatOf(name) !== null;
}

/** Subtitle files plus VobSub '.idx' indexes, which sources list so subtitleFiles can tell a VobSub '.sub'. */
export function isSubtitleListing(name: string): boolean {
  return isSubtitleFile(name) || /\.idx$/i.test(name);
}

/**
 * The subtitle files among a folder's files, without VobSub: a '.sub' next to an '.idx' of
 * the same base name is image-based (binary), not MicroDVD text.
 */
export function subtitleFiles<T extends { name: string }>(files: T[]): T[] {
  const idx = new Set(
    files.filter((f) => /\.idx$/i.test(f.name)).map((f) => baseName(f.name).toLowerCase()),
  );
  return files.filter(
    (f) =>
      isSubtitleFile(f.name) &&
      !(subtitleFormatOf(f.name) === 'sub' && idx.has(baseName(f.name).toLowerCase())),
  );
}

function baseName(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

// ---------------------------------------------------------------- languages

/** ISO 639-2 (B and T) and common names -> ISO 639-1. */
const LANG_ALIASES: Record<string, string> = {
  eng: 'en',
  english: 'en',
  srp: 'sr',
  scc: 'sr',
  serbian: 'sr',
  srpski: 'sr',
  hrv: 'hr',
  scr: 'hr',
  croatian: 'hr',
  hrvatski: 'hr',
  bos: 'bs',
  bosnian: 'bs',
  bosanski: 'bs',
  slv: 'sl',
  slovenian: 'sl',
  mkd: 'mk',
  mac: 'mk',
  macedonian: 'mk',
  ger: 'de',
  deu: 'de',
  german: 'de',
  fre: 'fr',
  fra: 'fr',
  french: 'fr',
  spa: 'es',
  spanish: 'es',
  ita: 'it',
  italian: 'it',
  por: 'pt',
  portuguese: 'pt',
  rus: 'ru',
  russian: 'ru',
  ukr: 'uk',
  pol: 'pl',
  polish: 'pl',
  cze: 'cs',
  ces: 'cs',
  slo: 'sk',
  slk: 'sk',
  hun: 'hu',
  hungarian: 'hu',
  rum: 'ro',
  ron: 'ro',
  bul: 'bg',
  gre: 'el',
  ell: 'el',
  tur: 'tr',
  dut: 'nl',
  nld: 'nl',
  dutch: 'nl',
  swe: 'sv',
  dan: 'da',
  nor: 'no',
  fin: 'fi',
  jpn: 'ja',
  japanese: 'ja',
  chi: 'zh',
  zho: 'zh',
  kor: 'ko',
  ara: 'ar',
  heb: 'he',
  alb: 'sq',
  sqi: 'sq',
};

/** Tags after the language that describe the track, shown in the label. */
const FLAGS: Record<string, string> = {
  forced: 'forced',
  sdh: 'SDH',
  hi: 'SDH',
  cc: 'CC',
  latin: 'Latin',
  lat: 'Latin',
  cyrillic: 'Cyrillic',
  cyr: 'Cyrillic',
};

const displayNames = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });

/** 'en' | 'eng' | 'English' | 'sr-Latn' -> { code, label }, or null if not a language. */
export function normalizeLanguage(tag: string): { code: string; label: string } | null {
  const raw = tag.trim();
  const lower = raw.toLowerCase().replace('_', '-');
  const [primary, ...rest] = lower.split('-');
  const code = LANG_ALIASES[primary] ?? (/^[a-z]{2}$/.test(primary) ? primary : null);
  if (!code) return null;
  const label = displayNames.of(code);
  if (!label || label === code) return null;
  const script = rest.find((r) => r === 'latn' || r === 'cyrl');
  const scriptLabel = script === 'latn' ? ' (Latin)' : script === 'cyrl' ? ' (Cyrillic)' : '';
  return { code, label: label + scriptLabel };
}

export interface SidecarMatch {
  /** The sidecar's file name. */
  name: string;
  format: SubtitleFormat;
  /** Short code ('en', 'sr'), the raw tag when unknown, or 'und' when there is none. */
  lang: string;
  /** 'English', 'Serbian (forced)', 'Default', or the raw tag when unknown. */
  label: string;
}

/**
 * Parse a sidecar's name against its video's: 'Movie.srt', 'Movie.en.srt',
 * 'Movie.sr.forced.srt', 'movie.ENG.SRT'. Null when it belongs to another video.
 */
export function matchSidecar(videoName: string, subName: string): SidecarMatch | null {
  const format = subtitleFormatOf(subName);
  if (!format) return null;
  const videoBase = baseName(videoName).toLowerCase();
  const subBase = baseName(subName);
  if (subBase.toLowerCase() === videoBase) {
    return { name: subName, format, lang: 'und', label: 'Default' };
  }
  if (!subBase.toLowerCase().startsWith(videoBase + '.')) return null;
  const tags = subBase
    .slice(videoBase.length + 1)
    .split('.')
    .filter(Boolean);
  let lang: { code: string; label: string } | null = null;
  const flags: string[] = [];
  const unknown: string[] = [];
  for (const t of tags) {
    const flag = FLAGS[t.toLowerCase()];
    if (flag) flags.push(flag);
    else if (!lang && (lang = normalizeLanguage(t))) continue;
    else unknown.push(t);
  }
  const suffix = flags.length ? ` (${flags.join(', ')})` : '';
  if (lang) return { name: subName, format, lang: lang.code, label: lang.label + suffix };
  if (unknown.length) {
    const tag = unknown.join('.');
    return { name: subName, format, lang: tag, label: tag + suffix };
  }
  return { name: subName, format, lang: 'und', label: 'Default' + suffix };
}

/**
 * All sidecars in `siblings` (names in the video's folder) for `videoName`, sorted by
 * label then name, with stable URL-safe ids (hash of the sidecar name).
 */
export function findSidecars(
  videoName: string,
  siblings: string[],
): Array<SidecarMatch & { id: string }> {
  const out: Array<SidecarMatch & { id: string }> = [];
  for (const name of siblings) {
    const m = matchSidecar(videoName, name);
    if (m) out.push({ ...m, id: subtitleId(name) });
  }
  return sortTracks(out);
}

function sortTracks<T extends SidecarMatch>(tracks: T[]): T[] {
  return tracks.sort(
    (a, b) =>
      Number(b.lang !== 'und') - Number(a.lang !== 'und') ||
      a.label.localeCompare(b.label) ||
      a.name.localeCompare(b.name),
  );
}

/**
 * A subtitle file read on its own, without a video name to match: the language and flags
 * come from trailing tags ('Pirate Cove.en.srt', 'Pirate Cove.sr.forced.srt') or from the whole
 * name ('English.srt', 'srpski.srt'); otherwise it is the default track.
 */
export function looseSidecar(subName: string): SidecarMatch | null {
  const format = subtitleFormatOf(subName);
  if (!format) return null;
  const parts = baseName(subName).split('.');
  let lang = parts.length === 1 ? normalizeLanguage(parts[0]) : null;
  const flags: string[] = [];
  for (let i = parts.length - 1; i >= 1; i--) {
    const flag = FLAGS[parts[i].toLowerCase()];
    if (flag) flags.unshift(flag);
    else if (!lang && (lang = normalizeLanguage(parts[i]))) continue;
    else break;
  }
  const suffix = flags.length ? ` (${flags.join(', ')})` : '';
  if (lang) return { name: subName, format, lang: lang.code, label: lang.label + suffix };
  return { name: subName, format, lang: 'und', label: 'Default' + suffix };
}

/**
 * A movie folder's subtitles: every subtitle file in the folder belongs to its one video.
 * Names that match the video's ('Movie.en.srt' for 'Movie.mkv') parse as sidecars, the
 * others ('Pirate Cove.en.srt' next to 'Pirate.Cove.1953.mkv') with looseSidecar.
 */
export function folderSubtitles(
  videoName: string,
  subtitles: string[],
): Array<SidecarMatch & { id: string }> {
  const out: Array<SidecarMatch & { id: string }> = [];
  for (const name of subtitles) {
    const m = matchSidecar(videoName, name) ?? looseSidecar(name);
    if (m) out.push({ ...m, id: subtitleId(name) });
  }
  return sortTracks(out);
}

/**
 * Give each subtitle file in a folder to the video whose base name matches it most
 * specifically: with 'Movie.mkv' and 'Movie.Part2.mkv', 'Movie.Part2.en.srt' goes to the
 * second only. Returns video name -> its subtitle names.
 */
export function assignSidecars(videos: string[], subtitles: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const sub of subtitles) {
    const subBase = baseName(sub).toLowerCase();
    let best: string | undefined;
    let bestLen = -1;
    for (const video of videos) {
      const base = baseName(video).toLowerCase();
      if ((subBase === base || subBase.startsWith(base + '.')) && base.length > bestLen) {
        best = video;
        bestLen = base.length;
      }
    }
    if (best) out.set(best, [...(out.get(best) ?? []), sub]);
  }
  return out;
}

/**
 * Tracks that still share a label (two different Serbian files) are numbered in track order:
 * 'Serbian', 'Serbian 2'. `base` is the label before numbering.
 */
export function numberLabels<T extends { label: string; base: string }>(tracks: T[]): T[] {
  const total = new Map<string, number>();
  for (const t of tracks) total.set(t.base, (total.get(t.base) ?? 0) + 1);
  const seen = new Map<string, number>();
  for (const t of tracks) {
    const n = (seen.get(t.base) ?? 0) + 1;
    seen.set(t.base, n);
    t.label = n > 1 && total.get(t.base)! > 1 ? `${t.base} ${n}` : t.base;
  }
  return tracks;
}

export function subtitleId(name: string): string {
  return createHash('sha256').update(name).digest('base64url').slice(0, 10);
}

// ---------------------------------------------------------------- decoding

/** Languages usually written in Windows-1250 (Central/South-East European, Latin). */
const CP1250_LANGS = new Set(['sr', 'hr', 'bs', 'sl', 'cs', 'sk', 'pl', 'hu', 'ro', 'sq', 'mk']);
/** Languages usually written in Windows-1252 (Western European). */
const CP1252_LANGS = new Set(['en', 'de', 'fr', 'es', 'it', 'pt', 'nl', 'sv', 'da', 'no', 'fi']);

/**
 * Bytes -> text. UTF-8 (BOM stripped) or UTF-16 with a BOM when valid; otherwise a legacy
 * code page: Windows-1250 for Central European languages (Serbian subtitles are often
 * cp1250), Windows-1252 for Western ones, and without a known language a guess from bytes
 * that mean ć/đ/Ć/Đ/š/ž/Š/Ž in cp1250 but are rare in Western text.
 */
export function decodeSubtitle(bytes: Uint8Array, lang?: string): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    // not UTF-8
  }
  return new TextDecoder(legacyEncoding(bytes, lang)).decode(bytes);
}

export function legacyEncoding(bytes: Uint8Array, lang?: string): 'windows-1250' | 'windows-1252' {
  const code = lang?.split('-')[0];
  if (code && CP1250_LANGS.has(code)) return 'windows-1250';
  if (code && CP1252_LANGS.has(code)) return 'windows-1252';
  let central = 0;
  for (const b of bytes) {
    // cp1250: ć đ Ć Đ š ž Š Ž (cp1252: æ ð Æ Ð š ž Š Ž)
    if (b === 0xe6 || b === 0xf0 || b === 0xc6 || b === 0xd0) central += 2;
    else if (b === 0x9a || b === 0x9e || b === 0x8a || b === 0x8e) central += 1;
  }
  return central >= 2 ? 'windows-1250' : 'windows-1252';
}

// ---------------------------------------------------------------- conversion

const TIMESTAMP = /(\d{1,2}:\d{2}:\d{2})[,.](\d{1,3})/g;

function vttTime(_m: string, hms: string, ms: string): string {
  const [h, m, s] = hms.split(':');
  return `${h.padStart(2, '0')}:${m}:${s}.${ms.padEnd(3, '0')}`;
}

/** SRT text -> WebVTT: header, '.' millis, LF line endings, no ASS/`<font>` tags. */
export function srtToVtt(srt: string): string {
  const text = srt.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n').map((line) => {
    if (line.includes('-->')) {
      // Keep only the two timestamps (drop SRT 'X1: Y1:' coordinates).
      const [from, to] = line.split('-->');
      const a = from.trim().replace(TIMESTAMP, vttTime);
      const b = (to.trim().split(/\s+/)[0] ?? '').replace(TIMESTAMP, vttTime);
      return `${a} --> ${b}`;
    }
    return line
      .replace(/\{\\[^}]*\}/g, '') // {\an8} and other ASS overrides
      .replace(/<\/?font[^>]*>/gi, '');
  });
  const body = lines
    .join('\n')
    .trim()
    .replace(/\n{3,}/g, '\n\n');
  return `WEBVTT\n\n${body}\n`;
}

// ---------------------------------------------------------------- MicroDVD

/** Frame rate for MicroDVD files when neither the video nor the file says (NTSC film). */
export const MICRODVD_DEFAULT_FPS = 23.976;

const MICRODVD_LINE = /^\{(\d+)\}\{(\d*)\}(.*)$/;

/**
 * Is this MicroDVD ('{1025}{1090}Text|second line'), whatever the file is called? True when
 * there is no SRT/VTT timing line and most non-empty lines of the first 200 are frame cues.
 */
export function isMicroDvd(text: string): boolean {
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r\n?|\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 200);
  if (lines.length === 0 || lines.some((l) => l.includes('-->'))) return false;
  const cues = lines.filter((l) => MICRODVD_LINE.test(l)).length;
  return cues > 0 && cues >= lines.length * 0.8;
}

/** Frame -> 'HH:MM:SS.mmm'. */
function frameTime(frame: number, fps: number): string {
  const ms = Math.max(0, Math.round((frame / fps) * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor(ms / 60_000) % 60;
  const s = Math.floor(ms / 1000) % 60;
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms % 1000, 3)}`;
}

const escapeCue = (t: string) =>
  t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** '{y:i}' / '{Y:b,i}' style flags -> WebVTT tags; every other '{x:...}' control code dropped. */
function styleFlags(code: string): string[] {
  const m = /^\{y:([^}]*)\}$/i.exec(code);
  if (!m) return [];
  return m[1]
    .toLowerCase()
    .split(',')
    .map((f) => f.trim())
    .filter((f) => f === 'i' || f === 'b' || f === 'u');
}

/**
 * One MicroDVD cue text -> WebVTT cue lines: '|' breaks lines, lower-case '{y:i}' styles its
 * line, upper-case '{Y:i}' every line, a leading '/' is italics, other control codes go.
 */
function microDvdText(raw: string): string {
  const all: string[] = [];
  const lines = raw.split('|').map((line) => {
    const own: string[] = [];
    let text = line.replace(/\{([a-zA-Z]):[^}]*\}/g, (code, kind: string) => {
      const flags = styleFlags(code);
      if (kind === 'Y') all.push(...flags);
      else own.push(...flags);
      return '';
    });
    text = text.trim();
    if (text.startsWith('/')) {
      own.push('i');
      text = text.slice(1).trimStart();
    }
    return { own, text: escapeCue(text) };
  });
  const wrap = (text: string, flags: string[]) =>
    [...new Set(flags)].reduceRight((t, f) => `<${f}>${t}</${f}>`, text);
  return lines
    .map(({ own, text }) => (text ? wrap(text, [...all, ...own]) : ''))
    .filter(Boolean)
    .join('\n');
}

/** The '{1}{1}23.976' header (also '{0}{0}25'): the file's frame rate, or undefined. */
function headerFps(start: string, end: string, text: string): number | undefined {
  if (start !== end || Number(start) > 1 || !/^\d+(\.\d+)?$/.test(text.trim())) return undefined;
  const fps = Number.parseFloat(text);
  return fps >= 10 && fps <= 120 ? fps : undefined;
}

export interface VttResult {
  vtt: string;
  /** Number of cues in `vtt` (0: an empty track, worth a warning). */
  cues: number;
  /** 'microdvd' when the text was MicroDVD, whatever the extension. */
  source: 'srt' | 'vtt' | 'microdvd' | 'binary';
  /** MicroDVD only: the frame rate used and where it came from. */
  fps?: { value: number; from: 'video' | 'header' | 'default' };
}

/**
 * MicroDVD text -> WebVTT. Time = frame / fps, with `videoFps` (the video's own rate) when
 * known, else the file's '{1}{1}<fps>' header, else 23.976. A cue with no end frame
 * ('{100}{}') lasts until the next one, at most 5 s.
 */
export function microDvdToVtt(text: string, videoFps?: number): VttResult {
  const raw: Array<{ start: number; end: number | null; text: string }> = [];
  let header: number | undefined;
  for (const line of text.replace(/^\uFEFF/, '').split(/\r\n?|\n/)) {
    const m = MICRODVD_LINE.exec(line.trim());
    if (!m) continue;
    const [, a, b, body] = m;
    if (raw.length === 0 && header === undefined) {
      header = headerFps(a, b, body);
      if (header !== undefined) continue;
    }
    raw.push({ start: Number(a), end: b === '' ? null : Number(b), text: body });
  }
  const fps =
    videoFps && videoFps > 0
      ? { value: videoFps, from: 'video' as const }
      : header
        ? { value: header, from: 'header' as const }
        : { value: MICRODVD_DEFAULT_FPS, from: 'default' as const };
  const blocks: string[] = [];
  raw.forEach((cue, i) => {
    const body = microDvdText(cue.text);
    if (!body) return;
    const maxEnd = cue.start + Math.round(5 * fps.value);
    const end = cue.end ?? Math.min(raw[i + 1]?.start ?? maxEnd, maxEnd);
    if (end <= cue.start) return;
    blocks.push(`${frameTime(cue.start, fps.value)} --> ${frameTime(end, fps.value)}\n${body}`);
  });
  const vtt = blocks.length ? `WEBVTT\n\n${blocks.join('\n\n')}\n` : 'WEBVTT\n';
  return { vtt, cues: blocks.length, source: 'microdvd', fps };
}

/** Cues in a WebVTT text (timing lines). */
export function countVttCues(vtt: string): number {
  return vtt.split('\n').filter((l) => l.includes('-->')).length;
}

/** VobSub/MPEG-PS ('\0\0\x01\xBA') or other binary data, not subtitle text. */
function isBinary(bytes: Uint8Array): boolean {
  if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0xba) return true;
  const head = bytes.subarray(0, 4096);
  if (head[0] === 0xff || head[0] === 0xfe) return false; // UTF-16 BOM: NULs are expected
  return head.includes(0);
}

/** WebVTT text, normalized (no BOM, LF endings, header guaranteed). */
export function normalizeVtt(vtt: string): string {
  const text = vtt.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  return /^WEBVTT/.test(text) ? text : `WEBVTT\n\n${text.trimStart()}`;
}

/**
 * Sidecar bytes in any supported format/encoding -> WebVTT and its cue count. MicroDVD is
 * told by content ('.srt' and '.sub' files often hold it); `videoFps` times it when given,
 * or a function asked only for MicroDVD files (the video's rate may need a probe).
 */
export async function convertSubtitle(
  bytes: Uint8Array,
  format: SubtitleFormat,
  opts: { lang?: string; videoFps?: number | (() => Promise<number | undefined>) } = {},
): Promise<VttResult> {
  if (isBinary(bytes)) return { vtt: 'WEBVTT\n', cues: 0, source: 'binary' };
  const text = decodeSubtitle(bytes, opts.lang);
  if (format !== 'vtt' && isMicroDvd(text)) {
    const fps = typeof opts.videoFps === 'function' ? await opts.videoFps() : opts.videoFps;
    return microDvdToVtt(text, fps);
  }
  const vtt = format === 'vtt' ? normalizeVtt(text) : srtToVtt(text);
  const cues = countVttCues(vtt);
  // No cues: an empty track, not stray text after the header.
  return { vtt: cues ? vtt : 'WEBVTT\n', cues, source: format === 'vtt' ? 'vtt' : 'srt' };
}

/** Sidecar bytes in any supported format/encoding -> WebVTT text. */
export function toWebVtt(
  bytes: Uint8Array,
  format: SubtitleFormat,
  lang?: string,
  videoFps?: number,
): string {
  if (isBinary(bytes)) return 'WEBVTT\n';
  const text = decodeSubtitle(bytes, lang);
  if (format !== 'vtt' && isMicroDvd(text)) return microDvdToVtt(text, videoFps).vtt;
  return format === 'vtt' ? normalizeVtt(text) : srtToVtt(text);
}

const VTT_CUE_TIMING =
  /^((?:\d+:)?\d{2}:\d{2}\.\d{3})\s+-->\s+((?:\d+:)?\d{2}:\d{2}\.\d{3})(.*)$/;

function parseVttSeconds(stamp: string): number {
  const parts = stamp.split(":");
  const sec = Number(parts.pop());
  const min = Number(parts.pop());
  const hr = parts.length > 0 ? Number(parts.pop()) : 0;
  return hr * 3600 + min * 60 + sec;
}

function formatVttSeconds(sec: number): string {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  const p2 = (n: number) => String(n).padStart(2, "0");
  const p3 = (n: number) => String(n).padStart(3, "0");
  return p2(h) + ":" + p2(m) + ":" + p2(s) + "." + p3(ms);
}

export function shiftWebVtt(vtt: string, offsetSec: number): string {
  if (!(offsetSec > 0)) return vtt;
  const normalized = vtt.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const blocks = normalized.split(/\n{2,}/);
  const out: string[] = [];
  for (const block of blocks) {
    if (!block.trim()) continue;
    const lines = block.split("\n");
    const timingIndex = lines.findIndex((line) => VTT_CUE_TIMING.test(line.trim()));
    if (timingIndex < 0) {
      out.push(block);
      continue;
    }
    const match = VTT_CUE_TIMING.exec(lines[timingIndex].trim())!;
    const start = parseVttSeconds(match[1]);
    const end = parseVttSeconds(match[2]);
    const settings = match[3];
    const newStartMs = Math.max(0, Math.round((start - offsetSec) * 1000));
    const newEndMs = Math.round((end - offsetSec) * 1000);
    if (newEndMs <= newStartMs) continue;
    lines[timingIndex] =
      formatVttSeconds(newStartMs / 1000) + " --> " + formatVttSeconds(newEndMs / 1000) + settings;
    out.push(lines.join("\n"));
  }
  return out.join("\n\n") + "\n";
}
