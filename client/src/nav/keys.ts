// LG webOS remotes send keyCode 461 for Back; desktop browsers use Escape or Backspace.
export const WEBOS_BACK = 461;

export function isBackKey(event: Pick<KeyboardEvent, 'key' | 'keyCode'>): boolean {
  return (
    event.keyCode === WEBOS_BACK ||
    event.key === 'Escape' ||
    event.key === 'Backspace' ||
    event.key === 'GoBack' ||
    event.key === 'BrowserBack'
  );
}

export function hasModifier(event: Pick<KeyboardEvent, 'altKey' | 'ctrlKey' | 'metaKey'>): boolean {
  return event.altKey || event.ctrlKey || event.metaKey;
}

export type MediaKey = 'play' | 'pause' | 'playpause' | 'stop' | 'rewind' | 'fastforward';

// webOS remotes send these keyCodes; desktop keyboards send the Media* key names.
const MEDIA_KEY_CODES: Record<number, MediaKey> = {
  415: 'play',
  19: 'pause',
  413: 'stop',
  412: 'rewind',
  417: 'fastforward',
};

const MEDIA_KEY_NAMES: Record<string, MediaKey> = {
  MediaPlay: 'play',
  MediaPause: 'pause',
  MediaPlayPause: 'playpause',
  MediaStop: 'stop',
  MediaRewind: 'rewind',
  MediaFastForward: 'fastforward',
};

export function mediaKey(event: Pick<KeyboardEvent, 'key' | 'keyCode'>): MediaKey | null {
  return MEDIA_KEY_NAMES[event.key] ?? MEDIA_KEY_CODES[event.keyCode] ?? null;
}
