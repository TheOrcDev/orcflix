import { isMediaFile } from '../media/kinds.js';
import type { ByteRange } from '../media/range.js';
import type { FileStat, MediaSource, SourceFile, SourceFolder } from '../media/source.js';
import { isSubtitleListing } from '../media/subtitles.js';
import { FOLDER_MIME, type DriveApi, type DriveFile } from './api.js';
import { LoopbackProxy } from './proxy.js';
import { redactedError } from './redact.js';

/** The root folder's name when neither DRIVE_ROOT_FOLDER_ID nor DRIVE_ROOT_FOLDER_NAME is set. */
export const DEFAULT_ROOT_FOLDER_NAME = 'My Videos';

/** Only the fields OrcFlix uses (smaller listings, fewer bytes from Drive). */
const FILE_FIELDS =
  'id,name,mimeType,size,createdTime,md5Checksum,version,videoMediaMetadata(durationMillis),' +
  'thumbnailLink';
const STAT_FIELDS = 'id,name,mimeType,size,createdTime,md5Checksum,version,trashed';

/** Drive ids are URL-safe base64-ish; anything else is not put into a query. */
const DRIVE_ID = /^[\w-]+$/;

export interface DriveSourceOptions {
  api: DriveApi;
  /** Root folder id (DRIVE_ROOT_FOLDER_ID); wins over the name. */
  rootFolderId?: string;
  /** Root folder name, looked up once (DRIVE_ROOT_FOLDER_NAME). */
  rootFolderName?: string;
  /** How long stat() trusts metadata from the last listing (default 10 min, the scan TTL). */
  metaTtlMs?: number;
  warn?: (message: string) => void;
}

interface Known {
  name: string;
  stat: FileStat;
  seenAt: number;
  /** Drive's thumbnailLink from the listing (short-lived: refreshed by every scan). */
  thumb?: string;
}

function quote(id: string): string {
  if (!DRIVE_ID.test(id)) throw new Error(`not a Drive id: ${JSON.stringify(id)}`);
  return `'${id}'`;
}

function versionOf(f: DriveFile): string {
  // md5 is content-based: a rename or a metadata edit does not redo probes and posters.
  if (f.md5Checksum) return `md5-${f.md5Checksum}`;
  return `v${f.version ?? 0}-${f.size ?? 0}`;
}

function toStat(f: DriveFile): FileStat | null {
  const size = Number(f.size);
  if (f.mimeType === FOLDER_MIME || f.trashed || !Number.isFinite(size)) return null;
  return {
    sizeBytes: size,
    addedAt: new Date(f.createdTime ?? 0),
    version: versionOf(f),
  };
}

/**
 * Media from Google Drive (read-only). Everything comes from one root folder
 * (DRIVE_ROOT_FOLDER_NAME, default `My Videos`, or DRIVE_ROOT_FOLDER_ID); its direct subfolders are
 * the categories. Finding the root by name is the only query not scoped to it: every other
 * listing is `'<id>' in parents` for the root or a folder found under it. `ref` = file id.
 *
 * Listing is recursive (files.list per folder, paged, only the needed fields), Google
 * Docs files and shortcuts are skipped (shortcuts could loop or duplicate items).
 * Metadata from the last listing answers stat() (refreshed in the background after
 * `metaTtlMs`), so streaming never costs a Drive call per range request. Bytes are streamed with ranged files.get?alt=media;
 * ffmpeg reads through a loopback-only proxy (see LoopbackProxy).
 */
export class DriveSource implements MediaSource {
  readonly kind = 'drive';
  private readonly api: DriveApi;
  private readonly metaTtlMs: number;
  private readonly warn: (message: string) => void;
  private rootId: Promise<string> | null = null;
  private readonly known = new Map<string, Known>();
  /** Direct subfolders of the root from the last listing: the only folders scanned. */
  private categoryFolders = new Set<string>();
  private readonly proxy: LoopbackProxy;

  constructor(private readonly opts: DriveSourceOptions) {
    this.api = opts.api;
    this.metaTtlMs = opts.metaTtlMs ?? 600_000;
    this.warn = opts.warn ?? ((m) => console.warn(m));
    this.proxy = new LoopbackProxy({
      stat: (ref) => this.stat(ref),
      nameOf: (ref) => this.known.get(ref)?.name,
      openRange: (ref, range, signal) => this.openRange(ref, range, signal),
    });
  }

  async listRootFolders(): Promise<Array<{ ref: string; name: string }>> {
    const rootId = await this.root();
    const folders = await this.api.listAll(
      `${quote(rootId)} in parents and mimeType = '${FOLDER_MIME}' and trashed = false`,
      'id,name',
    );
    const out = folders
      .filter((f) => !f.name.startsWith('.'))
      .map((f) => ({ ref: f.id, name: f.name }));
    this.categoryFolders = new Set(out.map((f) => f.ref));
    return out;
  }

  async scanFolder(ref: string, name: string): Promise<SourceFolder> {
    if (!this.categoryFolders.has(ref)) throw new Error('not a folder of the Drive root');
    return this.walk(ref, name, new Set());
  }

  private async walk(folderId: string, name: string, seen: Set<string>): Promise<SourceFolder> {
    const folder: SourceFolder = { ref: folderId, name, files: [], folders: [] };
    if (seen.has(folderId)) return folder;
    seen.add(folderId);
    const children = await this.api.listAll(
      `${quote(folderId)} in parents and trashed = false`,
      FILE_FIELDS,
    );
    const now = Date.now();
    const visible = children.filter((f) => !f.name.startsWith('.'));
    const subFolders = visible.filter((f) => f.mimeType === FOLDER_MIME);
    // Binary files only: Google Docs/Sheets and shortcuts (application/vnd.google-apps.*)
    // have no bytes to stream, and shortcuts could loop or duplicate items.
    const blobs = visible.filter((f) => !f.mimeType.startsWith('application/vnd.google-apps.'));
    for (const f of blobs) {
      if (!isMediaFile(f.name) && !isSubtitleListing(f.name)) continue;
      const st = toStat(f);
      if (!st) continue;
      this.known.set(f.id, {
        name: f.name,
        stat: st,
        seenAt: now,
        ...(f.thumbnailLink ? { thumb: f.thumbnailLink } : {}),
      });
      const file: SourceFile = { ref: f.id, name: f.name, ...st };
      const ms = Number(f.videoMediaMetadata?.durationMillis);
      if (Number.isFinite(ms) && ms > 0) file.durationSec = Math.round(ms / 100) / 10;
      if (f.md5Checksum) file.contentHash = f.md5Checksum;
      folder.files.push(file);
    }
    // Sub-folders in parallel; DriveApi caps the concurrent calls.
    folder.folders = await Promise.all(subFolders.map((f) => this.walk(f.id, f.name, seen)));
    return folder;
  }

  /** The root folder id (looked up by name once per process). */
  root(): Promise<string> {
    if (!this.rootId) {
      this.rootId = this.findRoot();
      this.rootId.catch(() => {
        this.rootId = null; // retry on the next scan
      });
    }
    return this.rootId;
  }

  private async findRoot(): Promise<string> {
    if (this.opts.rootFolderId) {
      const f = await this.api.getFile(this.opts.rootFolderId, 'id,mimeType,trashed');
      if (!f || f.mimeType !== FOLDER_MIME || f.trashed) {
        throw new Error('DRIVE_ROOT_FOLDER_ID is not a folder this account can read');
      }
      return f.id;
    }
    const name = this.opts.rootFolderName ?? DEFAULT_ROOT_FOLDER_NAME;
    const escaped = name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const found = await this.api.listAll(
      `name = '${escaped}' and mimeType = '${FOLDER_MIME}' and trashed = false`,
      'id,name,createdTime',
    );
    if (found.length === 0) {
      throw new Error(`Drive folder '${name}' not found (set DRIVE_ROOT_FOLDER_ID)`);
    }
    found.sort((a, b) => (a.createdTime ?? '').localeCompare(b.createdTime ?? ''));
    if (found.length > 1) {
      this.warn(
        `Drive: ${found.length} folders named '${name}'; using the oldest (${found[0].id}). ` +
          'Set DRIVE_ROOT_FOLDER_ID to pick one.',
      );
    }
    return found[0].id;
  }

  /**
   * Metadata for a file seen in a listing (others are refused: this is not a general
   * Drive reader). Always answered from what is known, so a stream's range requests never
   * wait for Drive metadata; once older than `metaTtlMs` it is refreshed with one files.get
   * in the background (a changed file gets a new version, so ETag/If-Range catch it; a
   * file gone from Drive is forgotten and 404s from the next request on).
   */
  async stat(ref: string): Promise<FileStat | null> {
    const k = this.known.get(ref);
    if (!k) return null;
    if (Date.now() - k.seenAt >= this.metaTtlMs) this.refresh(ref);
    return k.stat;
  }

  private readonly refreshing = new Set<string>();

  /** One background files.get per file at a time; errors keep the old metadata. */
  private refresh(ref: string): void {
    if (this.refreshing.has(ref)) return;
    this.refreshing.add(ref);
    void (async () => {
      try {
        const f = await this.api.getFile(ref, STAT_FIELDS);
        const st = f ? toStat(f) : null;
        const k = this.known.get(ref);
        if (!f || !st) this.known.delete(ref);
        else this.known.set(ref, { ...k, name: f.name, stat: st, seenAt: Date.now() });
      } catch (err) {
        this.warn(`Drive: metadata refresh failed: ${redactedError(err).message}`);
      } finally {
        this.refreshing.delete(ref);
      }
    })();
  }

  /** Drive files are never local: /stream proxies through openRange instead. */
  file(): Blob | null {
    return null;
  }

  async openRange(
    ref: string,
    range: ByteRange | null,
    signal: AbortSignal,
  ): Promise<Response | null> {
    if (!this.known.has(ref)) return null;
    return this.api.openMedia(ref, range, signal);
  }

  /**
   * Drive's own rendition of an image, about `size` px on its long side, or null (no
   * thumbnail, link expired, any error): the caller then reads the whole file instead.
   */
  async thumbnail(ref: string, size = 800): Promise<Uint8Array | null> {
    const link = this.known.get(ref)?.thumb;
    if (!link) return null;
    try {
      const sized = /=s\d+$/.test(link) ? link.replace(/=s\d+$/, `=s${size}`) : link;
      const res = await this.api.openThumbnail(sized, AbortSignal.timeout(30_000));
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      return new Uint8Array(await res.arrayBuffer());
    } catch {
      return null;
    }
  }

  async ffmpegInput(ref: string): Promise<string | null> {
    return this.known.has(ref) ? this.proxy.urlFor(ref) : null;
  }

  /** Stop the loopback proxy (tests, shutdown). */
  close(): void {
    this.proxy.close();
  }
}
