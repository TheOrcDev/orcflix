import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { isMediaFile } from './kinds.js';
import { isSubtitleListing } from './subtitles.js';
import type { FileStat, MediaSource, SourceFolder } from './source.js';

/**
 * Media from a folder on this machine (MEDIA_ROOT). Its direct subfolders are the
 * categories. Symlinks are never followed and refs never leave the root.
 */
export class LocalFolderSource implements MediaSource {
  readonly kind = 'local';
  private readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  /** Resolve a ref to an absolute path, refusing anything outside the root. */
  resolve(ref: string): string {
    const abs = path.resolve(this.root, ref);
    if (abs !== this.root && !abs.startsWith(this.root + path.sep)) {
      throw new Error('path escapes media root');
    }
    return abs;
  }

  private toRef(abs: string): string {
    return path.relative(this.root, abs).split(path.sep).join('/');
  }

  async listRootFolders(): Promise<Array<{ ref: string; name: string }>> {
    let entries;
    try {
      entries = await readdir(this.root, { withFileTypes: true });
    } catch {
      return []; // no MEDIA_ROOT yet
    }
    return entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.')) // symlinks are not dirs here
      .map((e) => ({ ref: e.name, name: e.name }));
  }

  async scanFolder(ref: string): Promise<SourceFolder> {
    // Only a direct subfolder of the root: one plain name, nothing else.
    if (!ref || ref !== path.basename(ref) || ref.startsWith('.') || ref.includes('\\')) {
      throw new Error(`not a category folder: ${JSON.stringify(ref)}`);
    }
    return this.walk(this.resolve(ref), ref);
  }

  private async walk(dir: string, name: string): Promise<SourceFolder> {
    const folder: SourceFolder = { ref: this.toRef(dir), name, files: [], folders: [] };
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return folder; // missing or unreadable folder
    }
    // Dirents describe the entry itself: a symlink is neither a file nor a directory here,
    // so links (to files or folders, inside or outside the root) are skipped.
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        folder.folders.push(await this.walk(abs, entry.name));
      } else if (entry.isFile() && (isMediaFile(entry.name) || isSubtitleListing(entry.name))) {
        const st = await this.statAbs(abs);
        if (st) folder.files.push({ ref: this.toRef(abs), name: entry.name, ...st });
      }
    }
    return folder;
  }

  private async statAbs(abs: string): Promise<FileStat | null> {
    try {
      // lstat: a file replaced by a symlink since the scan is not followed.
      const st = await lstat(abs);
      if (!st.isFile()) return null;
      return {
        sizeBytes: st.size,
        addedAt: st.mtime,
        version: `${Math.floor(st.mtimeMs)}-${st.size}`,
      };
    } catch {
      return null;
    }
  }

  async stat(ref: string): Promise<FileStat | null> {
    try {
      return await this.statAbs(this.resolve(ref));
    } catch {
      return null;
    }
  }

  /** Bun.file() for the resolved path (lazy: nothing is read until it is sent or sliced). */
  file(ref: string): Blob | null {
    try {
      return Bun.file(this.resolve(ref));
    } catch {
      return null;
    }
  }

  async ffmpegInput(ref: string): Promise<string | null> {
    try {
      return this.resolve(ref);
    } catch {
      return null;
    }
  }
}
