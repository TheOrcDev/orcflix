import type { MediaItem } from '@orcflix/shared';

// How a video reaches the <video>:
// - tv: the server's TV version (item.tv: a plain MP4 with H.264 + AAC, /tv with HTTP ranges
//   and native seeking): of a high-bitrate video, 1080p at most 10 Mbit/s, which a TV's Wi-Fi
//   can carry; of a file that is not an MP4 the TV plays (MKV with DTS, AVI...), its H.264
//   copied or encoded, so the TV gets a file instead of a live stream (black on an LG TV);
// - direct: the file itself (/stream, HTTP ranges, native seeking);
// - remux: /transcode?video=copy, the file's H.264/HEVC copied into fragmented MP4 and only the
//   audio converted to AAC (cheap; for AC3/EAC3/DTS/TrueHD/Vorbis the player lacks, and for
//   files it can't open, like an MP4 with its index at the end served without a length);
// - transcode: /transcode, everything converted to H.264 + AAC.
export type PlaybackMode = 'tv' | 'direct' | 'remux' | 'transcode';

// HTMLMediaElement.canPlayType: '' (no), 'maybe' or 'probably'.
export type CanPlayType = (type: string) => string;

// The server copies these video codecs as they are (COPYABLE_VIDEO in server/src/media/transcode.ts).
const COPYABLE_VIDEO = new Set(['h264', 'hevc']);

// H.264 profile_idc (hex) by ffprobe profile name; the level is not probed, so 4.0 (1080p) is
// assumed. High 10/4:2:2/4:4:4 are listed so that a player without them says no.
const AVC_PROFILES: Record<string, string> = {
  Baseline: '42E0',
  'Constrained Baseline': '42E0',
  Main: '4D40',
  Extended: '5800',
  High: '6400',
  'High 10': '6E00',
  'High 10 Intra': '6E00',
  'High 4:2:2': '7A00',
  'High 4:2:2 Intra': '7A00',
  'High 4:4:4 Predictive': 'F400',
  'High 4:4:4 Intra': 'F400',
};

// RFC 6381 codec string of the item's video stream, or undefined if unknown.
export function videoCodecString(item: MediaItem): string | undefined {
  const profile = item.videoProfile;
  if (item.videoCodec === 'h264') {
    const tenBit = item.pixFmt?.includes('10');
    const idc = profile ? AVC_PROFILES[profile] : tenBit ? '6E00' : '6400';
    return idc ? `avc1.${idc}28` : undefined;
  }
  if (item.videoCodec === 'hevc') {
    const main10 = profile === 'Main 10' || item.pixFmt?.includes('10');
    return main10 ? 'hvc1.2.4.L120.B0' : 'hvc1.1.6.L120.B0';
  }
  return undefined;
}

// MIME type (with codecs) that asks for the item's audio stream, or undefined if unknown.
export function audioType(item: MediaItem): string | undefined {
  switch (item.audioCodec) {
    case 'aac':
      return 'audio/mp4; codecs="mp4a.40.2"';
    case 'ac3':
      return 'audio/mp4; codecs="ac-3"';
    case 'eac3':
      return 'audio/mp4; codecs="ec-3"';
    case 'mp3':
      return 'audio/mpeg';
    default:
      return undefined;
  }
}

// What this player says about the item's codecs: true/false, or undefined when it can't tell.
export function codecSupport(
  item: MediaItem,
  canPlay: CanPlayType | null,
): { video: boolean | undefined; audio: boolean | undefined } {
  const ask = (type: string | undefined) => {
    if (!type || !canPlay) return undefined;
    try {
      return canPlay(type) !== '';
    } catch {
      return undefined;
    }
  };
  const video = videoCodecString(item);
  const audioCodec = item.audioCodec;
  return {
    video: ask(video && `video/mp4; codecs="${video}"`),
    // DTS, TrueHD, Vorbis, Opus...: never in our MP4 checks, and the TV has none of them.
    audio: audioCodec && !audioType(item) ? false : ask(audioType(item)),
  };
}

// The order to try: the first that the player can't open (error, stall) falls back to the next.
// The server's `playback` is a guess for an LG TV; this player's own canPlayType answers for its
// real codecs come first. Unknown codecs (no probe yet) try the file first.
export function playbackPlan(item: MediaItem, canPlay: CanPlayType | null): PlaybackMode[] {
  const plan = filePlan(item, canPlay);
  return item.tv && tvPlayable(canPlay) ? ['tv', ...plan] : plan;
}

// The TV version is H.264 High (1080p, up to level 4.2) with AAC: anything that plays video.
function tvPlayable(canPlay: CanPlayType | null): boolean {
  if (!canPlay) return true;
  try {
    return canPlay('video/mp4; codecs="avc1.64002A, mp4a.40.2"') !== '';
  } catch {
    return true;
  }
}

function filePlan(item: MediaItem, canPlay: CanPlayType | null): PlaybackMode[] {
  const copyable = !!item.videoCodec && COPYABLE_VIDEO.has(item.videoCodec);
  const { video, audio } = codecSupport(item, canPlay);
  const remux: PlaybackMode[] = copyable && video !== false ? ['remux'] : [];
  if (item.playback === 'transcode') {
    // Only a remux when the player says it decodes the video (the server said the TV doesn't).
    return video === true ? ['remux', 'transcode'] : ['transcode'];
  }
  if (video === false) return ['transcode'];
  if (audio === false) return [...remux, 'transcode'];
  return ['direct', ...remux, 'transcode'];
}

// canPlayType of a fresh <video>, or null where there is none (tests without a DOM).
export function browserCanPlay(): CanPlayType | null {
  if (typeof document === 'undefined') return null;
  const video = document.createElement('video');
  return typeof video.canPlayType === 'function' ? (type) => video.canPlayType(type) : null;
}

// Items whose file this device could not play while a fallback could (newest last), so the
// next play starts with the fallback instead of waiting for the file to fail again.
// v2: the first list also took in files that only lost their connection mid-play (a server
// restart), which then never played direct again; it is dropped, and a file that really
// fails here costs one start timeout to be learned again.
export const NO_DIRECT_KEY = 'orcflix:no-direct:v2';
export const MAX_NO_DIRECT_ITEMS = 500;

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;

const defaultStorage = (): Storage | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

function noDirectList(storage: Storage | null): string[] {
  try {
    const list: unknown = JSON.parse(storage?.getItem(NO_DIRECT_KEY) ?? '[]');
    return Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export function directFailedBefore(itemId: string, storage = defaultStorage()): boolean {
  return noDirectList(storage).includes(itemId);
}

export function rememberDirectFailed(itemId: string, storage = defaultStorage()): void {
  const list = noDirectList(storage).filter((id) => id !== itemId);
  list.push(itemId);
  try {
    storage?.setItem(NO_DIRECT_KEY, JSON.stringify(list.slice(-MAX_NO_DIRECT_ITEMS)));
  } catch {
    // Storage full or blocked: it only costs a wait next time.
  }
}
