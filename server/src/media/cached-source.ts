import type { ByteRange } from './range.js';
import type { FileStat, MediaSource, SourceFolder } from './source.js';
import type { MediaCache } from './media-cache.js';

/**
 * A remote source (Drive) whose videos are served from their local copy in the media cache
 * once it is complete: file() and ffmpegInput() answer with the copy, so the stream route
 * sends it like a local file (sendfile, a real Content-Length, ranges from disk) and ffmpeg
 * reads it from disk. Everything else (listing, metadata, subtitles, photos, the stream cache's
 * ranged reads) goes to the source as before.
 */
export class CachedSource implements MediaSource {
  readonly kind: string;
  /** The version each file had at its last stat() (the stream route stats before file()). */
  private readonly versions = new Map<string, string>();

  constructor(
    private readonly inner: MediaSource,
    private readonly cache: MediaCache,
  ) {
    this.kind = inner.kind;
  }

  listRootFolders(): Promise<Array<{ ref: string; name: string }>> {
    return this.inner.listRootFolders();
  }

  scanFolder(ref: string, name: string): Promise<SourceFolder> {
    return this.inner.scanFolder(ref, name);
  }

  async stat(ref: string): Promise<FileStat | null> {
    const st = await this.inner.stat(ref);
    if (st) this.versions.set(ref, st.version);
    else this.versions.delete(ref);
    return st;
  }

  file(ref: string): Blob | null {
    return this.inner.file(ref) ?? this.cache.blob(ref, this.versions.get(ref));
  }

  async ffmpegInput(ref: string): Promise<string | null> {
    return this.cache.pathFor(ref, this.versions.get(ref)) ?? this.inner.ffmpegInput(ref);
  }

  thumbnail(ref: string): Promise<Uint8Array | null> {
    return this.inner.thumbnail?.(ref) ?? Promise.resolve(null);
  }

  openRange(ref: string, range: ByteRange | null, signal: AbortSignal): Promise<Response | null> {
    return this.inner.openRange?.(ref, range, signal) ?? Promise.resolve(null);
  }

  /** The source's own shutdown (DriveSource's loopback proxy). */
  close(): void {
    (this.inner as { close?: () => void }).close?.();
  }
}
