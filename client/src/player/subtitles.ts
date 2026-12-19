import type { SubtitleTrack } from '@orcflix/shared';

export type { SubtitleTrack };

export const OFF = 'off';
const STORAGE_KEY = 'orcflix:subtitles';
const OFF_KEY = 'orcflix:subtitles-off';
// Videos turned Off that are remembered (oldest are forgotten first).
export const MAX_OFF_ITEMS = 500;

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;

const defaultStorage = (): Storage | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

// The language last picked in any video ('en', 'sr', 'und'), or null if none was picked.
// ('off' from older versions, when Off was one choice for every video, counts as none.)
export function loadSubtitleChoice(storage = defaultStorage()): string | null {
  try {
    const choice = storage?.getItem(STORAGE_KEY) ?? null;
    return choice === OFF ? null : choice;
  } catch {
    return null;
  }
}

export function saveSubtitleChoice(lang: string, storage = defaultStorage()): void {
  try {
    storage?.setItem(STORAGE_KEY, lang);
  } catch {
    // Storage full or blocked: the choice just isn't remembered.
  }
}

function loadOffItems(storage: Storage | null): string[] {
  try {
    const list: unknown = JSON.parse(storage?.getItem(OFF_KEY) ?? '[]');
    return Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

// Whether the viewer turned subtitles Off in this video (and didn't turn them on again since).
export function isSubtitlesOff(itemId: string, storage = defaultStorage()): boolean {
  return loadOffItems(storage).includes(itemId);
}

export function setSubtitlesOff(itemId: string, off: boolean, storage = defaultStorage()): void {
  const list = loadOffItems(storage).filter((id) => id !== itemId);
  if (off) list.push(itemId);
  try {
    storage?.setItem(OFF_KEY, JSON.stringify(list.slice(-MAX_OFF_ITEMS)));
  } catch {
    // Storage full or blocked: the choice just isn't remembered.
  }
}

const isForced = (track: SubtitleTrack) => /forced/i.test(`${track.id} ${track.label}`);
const preferFull = (tracks: SubtitleTrack[]) =>
  tracks.find((track) => !isForced(track)) ?? tracks[0] ?? null;

// The track to show when a video opens: none if the viewer turned this video Off; else one in
// the language last picked (full rather than forced); else the video's first full track (the
// server lists known languages first), so a video with subtitles starts with them on.
export function defaultTrack(
  tracks: SubtitleTrack[],
  choice: string | null,
  off = false,
): SubtitleTrack | null {
  if (off) return null;
  const inLanguage = choice ? preferFull(tracks.filter((track) => track.lang === choice)) : null;
  return inLanguage ?? preferFull(tracks);
}

// srclang must be a valid BCP 47 tag; 'und' (unknown) is left out.
export function srcLang(track: SubtitleTrack): string | undefined {
  return track.lang && track.lang !== 'und' ? track.lang : undefined;
}

const TRACK_LOADED = 2;

// Chromium and webOS draw cues in ::-webkit-media-text-track-container, which the stylesheet
// moves up over the controls. Other engines (Firefox) need the cues' own line moved instead.
export function liftsCuesWithCss(): boolean {
  try {
    return globalThis.CSS?.supports?.('selector(::-webkit-media-text-track-container)') ?? false;
  } catch {
    return false;
  }
}

// Lines up from the bottom a lifted cue's last line sits: clear of the controls at 52 px text.
export const LIFTED_LINE = -6;

// Move every cue of a loaded track above the controls (or back to its default place).
export function liftCues(element: HTMLTrackElement, lifted: boolean): void {
  const cues = element.readyState === TRACK_LOADED ? element.track?.cues : null;
  if (!cues) return;
  for (const cue of Array.from(cues)) {
    if (!('line' in cue)) continue;
    (cue as VTTCue).line = lifted ? LIFTED_LINE : 'auto';
  }
}
const applied = new WeakMap<TextTrack, number>();
const fileTimes = new WeakMap<TextTrackCue, { start: number; end: number }>();

// A transcode's own clock starts at 0 at file second `offset`, so cues (in file seconds) move
// back by the offset; call again whenever the offset changes.
const VTT_TIMING = /^((?:\d+:)?\d{2}:\d{2}\.\d{3})\s+-->\s+((?:\d+:)?\d{2}:\d{2}\.\d{3})(.*)$/;

function parseVttTime(stamp: string): number {
  const parts = stamp.split(':');
  const sec = Number(parts.pop());
  const min = Number(parts.pop());
  const hr = parts.length > 0 ? Number(parts.pop()) : 0;
  return hr * 3600 + min * 60 + sec;
}

function formatVttTime(sec: number): string {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const pad3 = (n: number) => String(n).padStart(3, '0');
  return `${pad2(h)}:${pad2(m)}:${pad2(s)}.${pad3(ms)}`;
}

/**
 * Shift a WebVTT file onto a stream whose time 0 is file second `offsetSec`.
 * Cues that ended at or before `offsetSec` are omitted completely, and a cue straddling
 * `offsetSec` starts at 00:00:00.000. Pre-shifting the VTT avoids mutating live VTTCues in
 * place (which leaves stuck duplicate cues on screen in Chromium / LG NetCast).
 */
export function shiftWebVtt(vtt: string, offsetSec: number): string {
  if (!(offsetSec > 0)) return vtt;
  const normalized = vtt.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const out: string[] = [];
  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    const lines = block.split('\n');
    const timingIndex = lines.findIndex((line) => VTT_TIMING.test(line.trim()));
    if (timingIndex < 0) {
      out.push(block);
      continue;
    }
    const match = VTT_TIMING.exec(lines[timingIndex].trim())!;
    const start = parseVttTime(match[1]);
    const end = parseVttTime(match[2]);
    const settings = match[3];
    const newStartMs = Math.max(0, Math.round((start - offsetSec) * 1000));
    const newEndMs = Math.round((end - offsetSec) * 1000);
    if (newEndMs <= newStartMs) continue;
    lines[timingIndex] =
      `${formatVttTime(newStartMs / 1000)} --> ${formatVttTime(newEndMs / 1000)}${settings}`;
    out.push(lines.join('\n'));
  }
  return `${out.join('\n\n')}\n`;
}

// A transcode's own clock starts at 0 at file second `offset`, so cues (in file seconds) move
// back by the offset; call again whenever the offset changes.
export function alignCues(element: HTMLTrackElement, offset: number): void {
  const track = element.track;
  if (element.readyState !== TRACK_LOADED || !track?.cues) return;
  if ((applied.get(track) ?? 0) === offset) return;
  // Temporarily hide while mutating so Blink does not activate cues whose startTime crosses 0.
  const prevMode = track.mode;
  if (prevMode === 'showing') track.mode = 'disabled';
  for (const cue of Array.from(track.cues)) {
    let file = fileTimes.get(cue);
    if (!file) {
      file = { start: cue.startTime, end: cue.endTime };
      fileTimes.set(cue, file);
    }
    // Chromium keeps a cue ending exactly at the stream's 0 on screen, so cues that are over
    // before the stream starts park at -1.
    const over = file.end - offset <= 0;
    const start = over ? -1 : file.start - offset;
    const end = over ? -1 : file.end - offset;
    // Never let start pass end mid-update.
    if (start > cue.endTime) {
      cue.endTime = end;
      cue.startTime = start;
    } else {
      cue.startTime = start;
      cue.endTime = end;
    }
  }
  applied.set(track, offset);
  if (prevMode === 'showing') track.mode = prevMode;
}
