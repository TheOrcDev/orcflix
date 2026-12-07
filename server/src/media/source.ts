import type { ByteRange } from './range.js';

/** A file as a media source sees it. `ref` is the source's own stable key. */
export interface SourceFile {
  /**
   * Stable, source-specific key for this file. Local: path relative to MEDIA_ROOT
   * (posix separators). Drive: the Drive file id. Used as the item id seed.
   */
  ref: string;
  /** File name with extension, e.g. 'The.Movie.2024.mkv'. */
  name: string;
  sizeBytes: number;
  /** Local: mtime. Drive: createdTime. */
  addedAt: Date;
  /** Changes whenever the content changes (local: mtime+size, Drive: md5/version). */
  version: string;
  /** Videos: duration the source already knows (Drive's videoMediaMetadata), if any. */
  durationSec?: number;
  /** A hash of the content when the source has one (Drive's md5Checksum): equal = same bytes. */
  contentHash?: string;
}

/**
 * A folder and everything under it: only media (video/photo) and subtitle files, no hidden
 * (`.`) entries, no symlinks (local) and no shortcuts or Google Docs (Drive).
 */
export interface SourceFolder {
  /** Local: path relative to MEDIA_ROOT ('' for the root). Drive: the folder id. */
  ref: string;
  name: string;
  files: SourceFile[];
  folders: SourceFolder[];
}

export interface FileStat {
  sizeBytes: number;
  addedAt: Date;
  version: string;
}

/**
 * Where media comes from: LocalFolderSource (MEDIA_SOURCE=local) or DriveSource (drive).
 * Everything above this (catalog, posters, streaming) only talks to this interface.
 */
export interface MediaSource {
  readonly kind: string;
  /**
   * The direct subfolders of the library root (MEDIA_ROOT, or the Drive root folder): the
   * candidate categories. Loose files in the root are not listed. A missing local root has
   * none; Drive errors (not signed in, ...) reject.
   */
  listRootFolders(): Promise<Array<{ ref: string; name: string }>>;
  /**
   * One of those folders with everything under it. Refs not returned by the last
   * listRootFolders() are refused, so nothing outside the root is ever read.
   */
  scanFolder(ref: string, name: string): Promise<SourceFolder>;
  /**
   * Metadata for one file, or null if it is gone. Remote sources may answer from their last
   * listing and refresh it in the background.
   */
  stat(ref: string): Promise<FileStat | null>;
  /**
   * The file's bytes as a Blob, for streaming: local sources return `Bun.file(path)`, which
   * `new Response(blob.slice(start, end + 1), { status: 206 })` sends with sendfile.
   * null if the source cannot serve the file directly (a remote source proxies instead).
   * Typed as Blob (a BunFile is one) so these declarations stay free of Bun's types.
   */
  file(ref: string): Blob | null;
  /**
   * Something ffmpeg/ffprobe can open directly: a local path, or (Drive) an HTTP URL
   * the backend can authorize. null if the source cannot provide one.
   */
  ffmpegInput(ref: string): Promise<string | null>;
  /**
   * Remote sources (file() is null): open the bytes of `range` (null = whole file) as the
   * upstream's streaming Response (200/206/416/...), or null if the file is unknown.
   * Aborting `signal` stops the download.
   */
  /**
   * Optional: a small rendition of an image made by the source itself (Drive thumbnails),
   * cheaper than reading the whole photo for a poster. null = not available.
   */
  thumbnail?(ref: string): Promise<Uint8Array | null>;
  openRange?(ref: string, range: ByteRange | null, signal: AbortSignal): Promise<Response | null>;
}
