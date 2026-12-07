import type { MediaKind } from '@orcflix/shared';

export const VIDEO_EXTENSIONS = new Set(['mp4', 'mkv', 'mov', 'm4v', 'avi', 'webm']);
// heic/heif: ffmpeg's mov demuxer reads HEIF stills; if a file fails, its poster 500s.
export const PHOTO_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif']);

function extension(name: string): string {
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
