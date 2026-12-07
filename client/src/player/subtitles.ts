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
export function alignCues(element: HTMLTrackElement, offset: number): void {
  const track = element.track;
  if (element.readyState !== TRACK_LOADED || !track?.cues) return;
  if ((applied.get(track) ?? 0) === offset) return;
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
}
