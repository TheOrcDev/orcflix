import { createHash } from 'node:crypto';
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { PosterShape } from '@orcflix/shared';
import { withCachedInputs } from './cache-budget.js';
import type { CatalogEntry } from './catalog.js';
import { GRAB_AT, Limiter, isBlankImage, renderPoster, type FfmpegTools } from './ffmpeg.js';
import type { MediaSource } from './source.js';

/**
 * Bump to re-render every poster (and change every poster URL) after a renderer change.
 * It is the constant part of the URL's `v` (`v=<format>.<source hash>`).
 */
export const POSTER_FORMAT = 3;

/** Photo posters rendered at once (on their own queue, see photoTools). */
const PHOTO_RENDERS = 2;
/** A failed or provisional poster is rendered again after this long (or after a rescan). */
const RETRY_MS = 10 * 60_000;

/**
 * The poster's version: the format plus a hash of what the poster is made from. A folder
 * image: its ref (Drive file id / local path) and version (Drive md5 or version+size,
 * local mtime+size), and the fit. Else a frame grab: the video's ref and version plus the
 * grab settings. Photos: the photo's ref and version. Anything else (renames, other files,
 * restarts) keeps it, so the browser can cache the poster for good under that URL.
 */
export function posterVersion(entry: CatalogEntry, shape: PosterShape): string {
  const hash = createHash('sha1').update(`${POSTER_FORMAT}|${shape}|`);
  if (entry.poster) {
    hash.update(`image|${entry.poster.ref}@${entry.poster.version}|`);
    hash.update(shape === 'tall' ? 'cover' : 'fit');
  } else if (entry.item.kind === 'photo') {
    hash.update(`photo|${entry.ref}@${entry.version}`);
  } else {
    hash.update(`grab|${entry.ref}@${entry.version}|thumbnail=24|at=${GRAB_AT.join(',')}`);
  }
  return `${POSTER_FORMAT}.${hash.digest('hex').slice(0, 12)}`;
}

/** The item's poster URL, with the shape and the source version as the cache key. */
export function posterUrlFor(entry: CatalogEntry, shape: PosterShape): string {
  return `/api/items/${entry.item.id}/poster?shape=${shape}&v=${posterVersion(entry, shape)}`;
}

/** A poster ready to send. */
export interface Poster {
  file: string;
  /** Its version (posterVersion at the time it was asked for). */
  version: string;
  /**
   * A stand-in, not the real poster: a frame grab because the folder image could not be
   * read, a grab before the duration was known, or a black/flat grab. Not kept in the
   * disk cache, rendered again after RETRY_MS; never cache it in the browser.
   */
  provisional: boolean;
}

/**
 * Posters cached on disk at DATA_DIR/posters/<itemId>-<shape>-<version>.jpg (the version
 * in the poster URL, see posterVersion). Generated on first request, concurrency-limited
 * by the shared ffmpeg Limiter, deduped while in flight. A new version (a poster image
 * added or replaced, the video changed, the format bumped) gets a new file, and the
 * item's older files for that shape are deleted when it is written. An item with a poster
 * image (a movie folder's poster.jpg) is made from that image, read through the source
 * like any file (Drive: a read-only ranged download). Only good posters are kept: failures
 * and stand-ins (see Poster.provisional) are retried after RETRY_MS or a rescan.
 */
export class PosterService {
  private readonly dir: string;
  private readonly inFlight = new Map<string, Promise<Poster>>();
  /** Failed renders by file (epoch ms), so a broken file is not retried on every request. */
  private readonly failed = new Map<string, number>();
  /** Stand-ins by file: served until `at` + retryMs, never kept as the poster. */
  private readonly provisional = new Map<string, { file: string; at: number }>();
  /** How long a failure or a stand-in is kept before trying again (tests set 0). */
  retryMs = RETRY_MS;
  /** Number of ffmpeg renders run (for tests/diagnostics). */
  generated = 0;
  /** Photo posters made from the source's thumbnail (tests/diagnostics). */
  thumbnailsUsed = 0;
  /**
   * Photo items render on their own small queue, so a big album being scrolled never holds
   * up movie posters (or probes) on the shared ffmpeg limiter.
   */
  private readonly photoTools: FfmpegTools;

  constructor(
    dataDir: string,
    private readonly source: MediaSource | null,
    private readonly tools: FfmpegTools,
  ) {
    this.dir = path.join(dataDir, 'posters');
    this.photoTools = { ...tools, limiter: new Limiter(PHOTO_RENDERS) };
  }

  /** A poster is being rendered (background work yields to it). */
  get busy(): boolean {
    return this.inFlight.size > 0;
  }

  fileFor(entry: CatalogEntry, shape: PosterShape): string {
    return path.join(this.dir, `${entry.item.id}-${shape}-${posterVersion(entry, shape)}.jpg`);
  }

  /** A ready poster; renders it first if needed. Throws if it cannot. */
  async get(entry: CatalogEntry, shape: PosterShape): Promise<Poster> {
    const version = posterVersion(entry, shape);
    const file = this.fileFor(entry, shape);
    if (await exists(file)) return { file, version, provisional: false };
    const now = Date.now();
    const failedAt = this.failed.get(file);
    if (failedAt !== undefined && now - failedAt < this.retryMs) {
      throw new Error('poster generation failed earlier');
    }
    const stand = this.provisional.get(file);
    if (stand && now - stand.at < this.retryMs && (await exists(stand.file))) {
      return { file: stand.file, version, provisional: true };
    }
    let job = this.inFlight.get(file);
    if (!job) {
      job = this.render(entry, shape, file, version).finally(() => this.inFlight.delete(file));
      this.inFlight.set(file, job);
    }
    return job;
  }

  private async render(
    entry: CatalogEntry,
    shape: PosterShape,
    file: string,
    version: string,
  ): Promise<Poster> {
    await mkdir(this.dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp.jpg`;
    this.generated++;
    try {
      let good = true;
      let rendered = false;
      if (entry.poster) {
        try {
          await this.renderFrom(entry.poster.ref, tmp, {
            kind: 'photo',
            shape,
            fit: shape === 'tall' ? 'cover' : 'fit',
          });
          rendered = true;
        } catch (err) {
          console.warn(`poster image ${entry.poster.name} unreadable, using a frame:`, err);
          good = false;
        }
      }
      if (!rendered && entry.item.kind === 'photo') {
        await this.renderPhoto(entry, tmp, shape);
      } else if (!rendered) {
        // Before the probe has the duration, the grab is from the start (often black).
        if (!(entry.item.durationSec! > 0)) good = false;
        if (!(await this.renderGrab(entry, tmp, shape))) good = false;
      }
      this.failed.delete(file);
      if (!good) return await this.keepProvisional(file, tmp, version);
      this.provisional.delete(file);
      await rename(tmp, file);
      await this.dropOlder(entry, shape, file);
      return { file, version, provisional: false };
    } catch (err) {
      this.failed.set(file, Date.now());
      await rm(tmp, { force: true });
      throw err;
    }
  }

  /** A video frame, trying later positions while it comes out blank; false if all were. */
  private async renderGrab(entry: CatalogEntry, out: string, shape: PosterShape) {
    const durationSec = entry.item.durationSec;
    const tries = durationSec ? GRAB_AT : GRAB_AT.slice(0, 1);
    for (const at of tries) {
      await this.renderFrom(entry.ref, out, { kind: 'video', shape, durationSec, at });
      if (!(await isBlankImage(this.tools, out).catch(() => false))) return true;
    }
    return false;
  }

  /** Keep a stand-in apart from the cache (one per poster file), for retryMs at most. */
  private async keepProvisional(file: string, tmp: string, version: string): Promise<Poster> {
    const standIn = file.replace(/\.jpg$/, '.provisional.jpg');
    await rename(tmp, standIn);
    this.provisional.set(file, { file: standIn, at: Date.now() });
    return { file: standIn, version, provisional: true };
  }

  /** Delete the item's other poster files for this shape (older versions, stand-ins). */
  private async dropOlder(entry: CatalogEntry, shape: PosterShape, keep: string): Promise<void> {
    const prefix = `${entry.item.id}-${shape}-`;
    const names = await readdir(this.dir).catch(() => [] as string[]);
    await Promise.all(
      names
        .filter(
          (n) => n.startsWith(prefix) && !n.includes('.tmp.') && path.join(this.dir, n) !== keep,
        )
        .map((n) => rm(path.join(this.dir, n), { force: true })),
    );
  }

  /** A photo item: from the source's own thumbnail when it has one, else the whole file. */
  private async renderPhoto(entry: CatalogEntry, outFile: string, shape: PosterShape) {
    const thumb = await this.source?.thumbnail?.(entry.ref);
    if (thumb) {
      const src = `${outFile}.src`;
      try {
        await Bun.write(src, thumb);
        this.thumbnailsUsed++;
        await renderPoster(this.photoTools, { input: src, outFile, kind: 'photo', shape });
        return;
      } catch {
        // an odd thumbnail: read the photo itself
      } finally {
        await rm(src, { force: true });
      }
    }
    await this.renderFrom(entry.ref, outFile, { kind: 'photo', shape }, this.photoTools);
  }

  private async renderFrom(
    ref: string,
    outFile: string,
    opts: Omit<Parameters<typeof renderPoster>[1], 'input' | 'outFile'>,
    tools: FfmpegTools = this.tools,
  ): Promise<void> {
    await withCachedInputs(async () => {
      const input = this.source ? await this.source.ffmpegInput(ref) : null;
      if (!input) throw new Error('no ffmpeg input for item');
      await renderPoster(tools, { ...opts, input, outFile });
    });
  }

  /** Forget failures and stand-ins, e.g. after a rescan: the next request renders again. */
  clearFailures(): void {
    this.failed.clear();
    this.provisional.clear();
  }
}

async function exists(file: string): Promise<boolean> {
  const f = Bun.file(file);
  return (await f.exists()) && f.size > 0;
}
