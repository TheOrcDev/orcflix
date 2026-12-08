import type { MediaKind } from '@orcflix/shared';

/**
 * Every video format the scan picks up (local and Drive), with the Content-Type /stream
 * serves it as. Whether a file plays as is or goes through ffmpeg is decided from its probe
 * (playbackFor in probe.ts), not here: 3GP (H.263/AMR phone clips) and MPEG program
 * streams (.mpg/.mpeg: MPEG-1/2 video with MP2 audio) always transcode.
 */
export const VIDEO_TYPES: Readonly<Record<string, string>> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  webm: 'video/webm',
  avi: 'video/x-msvideo',
  '3gp': 'video/3gpp',
  '3g2': 'video/3gpp2',
  mpg: 'video/mpeg',
  mpeg: 'video/mpeg',
};

/** heic/heif: ffmpeg's mov demuxer reads HEIF stills; if a file fails, its poster 500s. */
export const PHOTO_TYPES: Readonly<Record<string, string>> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
};

export const VIDEO_EXTENSIONS: ReadonlySet<string> = new Set(Object.keys(VIDEO_TYPES));
export const PHOTO_EXTENSIONS: ReadonlySet<string> = new Set(Object.keys(PHOTO_TYPES));

export function extension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export function kindOf(name: string): MediaKind | null {
  const ext = extension(name);
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (PHOTO_EXTENSIONS.has(ext)) return 'photo';
  return null;
}

/** The name without its extension: 'Pirate Cove.en.srt' -> 'Pirate Cove.en'. */
export function baseName(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

export function isMediaFile(name: string): boolean {
  return kindOf(name) !== null;
}

/** 'The.Big_Orc  Adventure.2024.mkv' -> 'The Big Orc Adventure 2024' */
export function titleFromFilename(name: string): string {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const cleaned = base.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || name;
}
