import { createHash } from 'node:crypto';
import { chmod, mkdir, open, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import type { CacheBudget } from './cache-budget.js';
import type { RefOpener, RemoteFile } from './stream-cache.js';

/**
 * Whole copies of remote videos on the server's SSD (DATA_DIR/media-cache), so a play never
 * waits for Drive: no ~0.6 s first byte per request, no slow spells, instant seeks, a real
 * length (served like a local file, sendfile), and the server's Wi-Fi only carries the bytes to
 * the TV. Files are downloaded one at a time in the background, in the order sync() gets them,
 * and only while nothing plays (`isBusy`): a play starting stops the download at once and it
 * resumes from the same byte later (`.part` files survive restarts). A copy is checked against
 * Drive's MD5 before it is used. Background downloads only use free room under `maxBytes`; a
 * video someone played (prioritize) may evict the least recently used copies.
 */

/** A video to keep: the stream cache's RemoteFile plus its file name (for the extension). */
export interface CachedVideo extends RemoteFile {
  name: string;
}

export interface MediaCacheOptions {
  dir: string;
  /** MEDIA_CACHE_GB; 0 = off. */
  maxBytes: number;
  open: RefOpener;
  /** Something is playing: downloads wait (and a running one stops) until it is not. */
  isBusy?: () => boolean;
  /** How often a waiting download checks again (default 2 s). */
  pollMs?: number;
  /** Bytes per Drive request (default 512 MiB): a download is several ranged reads. */
  requestBytes?: number;
  warn?: (message: string) => void;
  log?: (message: string) => void;
  /** A copy is complete (the TV renditions start from it). */
  onCopied?: (ref: string) => void;
  /** Shared disk cap across all video caches. */
  budget?: CacheBudget;
  /** Only copy videos someone played; everything else streams from Drive. */
  onDemand?: boolean;
}

export interface MediaCacheStatus {
  files: number;
  bytes: number;
  wanted: number;
  queued: number;
  downloading: string | null;
}

const NAME = /^([0-9a-f]{64})-([0-9a-f]{16})(\.[a-z0-9]{1,5})?(\.part)?$/;
const REQUEST_BYTES = 512 << 20;
const REQUEST_TIMEOUT_MS = 60_000;
/** A read that sends nothing for this long is dropped and asked for again. */
const STALL_MS = 30_000;
const MAX_ATTEMPTS = 3;

interface Entry {
  size: number;
  usedAt: number;
  complete: boolean;
}

interface Job {
  file: CachedVideo;
  urgent: boolean;
  attempts: number;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

function extensionOf(name: string): string {
  const m = /\.([a-z0-9]{1,5})$/i.exec(name);
  return m ? `.${m[1].toLowerCase()}` : '';
}

class Stop extends Error {}
class NoRoom extends Error {}

export class MediaCache {
  private readonly index = new Map<string, Entry>();
  private total = 0;
  private readonly ready: Promise<void>;
  private wanted = new Map<string, CachedVideo>();
  private queue: Job[] = [];
  private working: Promise<void> | null = null;
  private current: { ref: string; version: string; abort: AbortController } | null = null;
  private skippedForRoom = new Set<string>();
  /** Copies finished / downloads failed (tests, diagnostics). */
  fills = 0;
  failures = 0;

  constructor(private readonly opts: MediaCacheOptions) {
    this.ready = opts.maxBytes > 0 ? this.load() : Promise.resolve();
    opts.budget?.onRemoved((file) => {
      if (path.dirname(file) === path.resolve(this.opts.dir)) this.forget(path.basename(file));
    });
  }

  private forget(name: string): void {
    const entry = this.index.get(name);
    if (!entry) return;
    this.index.delete(name);
    this.total -= entry.size;
  }

  private names(file: Pick<CachedVideo, 'ref' | 'version' | 'name'>) {
    const base = `${sha256(file.ref)}-${sha256(file.version).slice(0, 16)}${extensionOf(file.name)}`;
    return { base, part: `${base}.part`, refPrefix: `${sha256(file.ref)}-` };
  }

  private full(name: string) {
    return path.join(this.opts.dir, name);
  }

  private warn(message: string) {
    (this.opts.warn ?? ((m: string) => console.warn(m)))(message);
  }

  private log(message: string) {
    (this.opts.log ?? ((m: string) => console.log(m)))(message);
  }

  private async load(): Promise<void> {
    try {
      await mkdir(this.opts.dir, { recursive: true, mode: 0o700 });
      await chmod(this.opts.dir, 0o700);
      for (const name of await readdir(this.opts.dir)) {
        const m = NAME.exec(name);
        if (!m) continue;
        const st = await stat(this.full(name));
        this.index.set(name, { size: st.size, usedAt: st.mtimeMs, complete: !m[4] });
        this.total += st.size;
      }
    } catch (err) {
      this.warn(`media cache: cannot read ${this.opts.dir}: ${(err as Error).message}`);
    }
  }

  /** The complete copy of `ref` at `version` (default: the version of the last sync). */
  private completeName(ref: string, version?: string): string | null {
    const known = this.wanted.get(ref);
    if (!known) return null;
    const v = version ?? known.version;
    const { base } = this.names({ ref, version: v, name: known.name });
    const entry = this.index.get(base);
    if (entry && this.opts.budget && !this.opts.budget.exists(this.full(base))) {
      this.forget(base);
      return null;
    }
    return entry?.complete && entry.size === known.size ? base : null;
  }

  private touch(name: string) {
    const entry = this.index.get(name);
    if (!entry) return;
    if (this.opts.budget) {
      entry.usedAt = Date.now();
      this.opts.budget.use(this.full(name));
      return;
    }
    entry.usedAt = Date.now();
    const at = new Date(entry.usedAt);
    utimes(this.full(name), at, at).catch(() => {});
  }

  /** The local copy as a Blob (Bun.file: sendfile, ranges, a real length), or null. */
  blob(ref: string, version?: string): Blob | null {
    const name = this.completeName(ref, version);
    if (!name) return null;
    this.touch(name);
    return Bun.file(this.full(name));
  }

  /** The local copy's path (for ffmpeg), or null. */
  pathFor(ref: string, version?: string): string | null {
    const name = this.completeName(ref, version);
    if (!name) return null;
    if (this.opts.budget) this.touch(name);
    return this.full(name);
  }

  get usedBytes(): number {
    return this.total;
  }

  status(): MediaCacheStatus {
    let files = 0;
    for (const e of this.index.values()) if (e.complete) files++;
    return {
      files,
      bytes: this.total,
      wanted: this.wanted.size,
      queued: this.queue.length,
      downloading: this.current?.ref ?? null,
    };
  }

  /**
   * After a scan: the videos to keep, most wanted first. Copies of videos gone from the library
   * or changed (another version) are deleted; missing ones are queued in this order.
   */
  async sync(files: CachedVideo[]): Promise<void> {
    if (this.opts.maxBytes <= 0) return;
    await this.ready;
    this.wanted = new Map(files.map((f) => [f.ref, f]));
    const keep = new Set<string>();
    for (const f of files) {
      const { base, part } = this.names(f);
      keep.add(base);
      keep.add(part);
    }
    // A download of a version that is no longer wanted stops (its .part is deleted below).
    if (this.current && this.wanted.get(this.current.ref)?.version !== this.current.version) {
      this.current.abort.abort();
    }
    for (const name of [...this.index.keys()]) {
      if (!keep.has(name)) await this.remove(name);
    }
    const urgent = this.queue.filter((j) => j.urgent);
    this.queue = this.opts.onDemand
      ? urgent.filter((j) => this.wanted.get(j.file.ref)?.version === j.file.version)
      : [...urgent];
    if (!this.opts.onDemand) {
      for (const f of files) {
        if (this.completeName(f.ref) || urgent.some((j) => j.file.ref === f.ref)) continue;
        this.queue.push({ file: f, urgent: false, attempts: 0 });
      }
    }
    for (const ref of this.pending) this.enqueuePlayed(ref);
    this.pending.clear();
    this.kick();
  }

  /** Someone played `ref`: download it next (after the play), evicting old copies if needed. */
  prioritize(ref: string): void {
    this.enqueuePlayed(ref);
    if (this.queue.length || this.working) this.kick();
  }

  private enqueuePlayed(ref: string): void {
    const file = this.wanted.get(ref);
    if (!file) {
      if (this.opts.onDemand && this.wanted.size === 0) this.pending.add(ref);
      return;
    }
    if (this.completeName(ref) || this.current?.ref === ref) return;
    this.queue = this.queue.filter((j) => j.file.ref !== ref);
    this.queue.unshift({ file, urgent: true, attempts: 0 });
  }

  /** Videos played before the cache learned the library at startup. */
  private readonly pending = new Set<string>();

  /** Resolves when nothing is queued or downloading (tests). */
  async idle(): Promise<void> {
    await this.ready;
    while (this.working) await this.working;
  }

  private kick() {
    this.working ??= this.work().finally(() => {
      this.working = null;
      if (this.queue.length) this.kick();
    });
  }

  private busy() {
    return this.opts.isBusy?.() ?? false;
  }

  private async waitUntilFree() {
    while (this.busy()) await Bun.sleep(this.opts.pollMs ?? 2_000);
  }

  private async work(): Promise<void> {
    await this.ready;
    for (let job = this.queue.shift(); job; job = this.queue.shift()) {
      const { file } = job;
      if (this.wanted.get(file.ref)?.version !== file.version || this.completeName(file.ref)) {
        continue;
      }
      await this.waitUntilFree();
      const partSize = this.index.get(this.names(file).part)?.size ?? 0;
      if (!job.urgent && this.total - partSize + file.size > this.opts.maxBytes) {
        if (!this.skippedForRoom.has(file.ref)) {
          this.skippedForRoom.add(file.ref);
          this.log(`media cache: no room for ${file.name} (${mb(file.size)}) under the cap`);
        }
        continue;
      }
      try {
        await this.download(file, job.urgent);
      } catch (err) {
        if (err instanceof NoRoom) {
          // Too big for the cap, or everything else is in use: keep streaming from Drive.
          await this.remove(this.names(file).part);
          this.log(`media cache: no room for ${file.name} (${mb(file.size)}); streaming it`);
          continue;
        }
        if (err instanceof Stop) {
          // A play started (or the file changed): it resumes from the same byte later.
          if (this.wanted.get(file.ref)?.version === file.version) this.queue.unshift(job);
          continue;
        }
        this.failures++;
        job.attempts++;
        this.warn(`media cache: ${file.name}: ${(err as Error).message}`);
        if (job.attempts < MAX_ATTEMPTS) this.queue.push(job);
        else if (this.opts.budget) await this.remove(this.names(file).part);
      }
    }
  }

  private async download(file: CachedVideo, urgent: boolean): Promise<void> {
    const budget = this.opts.budget;
    if (!budget) return this.downloadFile(file, urgent);
    const { base, part } = this.names(file);
    const partial = this.index.get(part);
    if (partial && !budget.exists(this.full(part))) this.forget(part);

    for (const name of [...this.index.keys()]) {
      if (name.startsWith(this.names(file).refPrefix) && name !== part) await this.remove(name);
    }
    if ((this.index.get(part)?.size ?? 0) > file.size) await this.remove(part);
    // Filesystems allocate whole blocks.
    const bytes = Math.ceil(file.size / 4096) * 4096;
    const reservation = budget.reserve([this.full(part), this.full(base)], bytes, {
      evict: urgent,
    });
    if (!reservation) throw new NoRoom();
    let completed = false;
    try {
      await this.downloadFile(file, urgent);
      completed = true;
    } finally {
      reservation.release();
      if (completed && budget.exists(this.full(base))) {
        budget.touch(this.full(base));
        this.opts.onCopied?.(file.ref);
      }
    }
  }

  private async downloadFile(file: CachedVideo, urgent: boolean): Promise<void> {
    const { base, part } = this.names(file);
    // Only one version of a file is kept.
    for (const name of [...this.index.keys()]) {
      if (name.startsWith(this.names(file).refPrefix) && name !== part) await this.remove(name);
    }
    let offset = this.index.get(part)?.size ?? 0;
    if (offset > file.size) {
      await this.remove(part);
      offset = 0;
    }
    const md5 = file.version.startsWith('md5-') ? file.version.slice(4).toLowerCase() : null;
    const hash = md5 ? createHash('md5') : null;
    if (hash && offset > 0) {
      for await (const chunk of Bun.file(this.full(part)).slice(0, offset).stream()) {
        hash.update(chunk);
      }
    }
    if (offset === 0) this.log(`media cache: downloading ${file.name} (${mb(file.size)})`);
    const fh = await open(this.full(part), 'a', 0o600);
    const abort = new AbortController();
    this.current = { ref: file.ref, version: file.version, abort };
    const entry = (): Entry => {
      let e = this.index.get(part);
      if (!e) {
        e = { size: 0, usedAt: Date.now(), complete: false };
        this.index.set(part, e);
      }
      return e;
    };
    entry();
    try {
      while (offset < file.size) {
        if (this.busy() || abort.signal.aborted) throw new Stop();
        const end = Math.min(file.size - 1, offset + (this.opts.requestBytes ?? REQUEST_BYTES) - 1);
        const ctrl = new AbortController();
        const onAbort = () => ctrl.abort();
        abort.signal.addEventListener('abort', onAbort, { once: true });
        let stall = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
        try {
          const res = await this.opts.open(file.ref, { start: offset, end }, ctrl.signal);
          const cr = res?.headers.get('content-range') ?? '';
          if (!res?.body || res.status !== 206 || !cr.startsWith(`bytes ${offset}-`)) {
            await res?.body?.cancel().catch(() => {});
            throw new Error(`source answered ${res?.status ?? 'nothing'} at byte ${offset}`);
          }
          for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
            clearTimeout(stall);
            stall = setTimeout(() => ctrl.abort(), STALL_MS);
            if (this.opts.budget && offset + chunk.byteLength > file.size) {
              throw new Error('source sent more bytes than the file size');
            }
            await fh.write(chunk);
            // sync() may have dropped this version (and its .part) during the write.
            if (abort.signal.aborted) throw new Stop();
            hash?.update(chunk);
            offset += chunk.byteLength;
            entry().size = offset;
            this.total += chunk.byteLength;
            if (this.busy()) {
              ctrl.abort();
              throw new Stop();
            }
          }
          if (offset !== end + 1) throw new Error(`short read: ${offset} of ${end + 1} bytes`);
        } catch (err) {
          if (err instanceof Stop || abort.signal.aborted) throw new Stop();
          throw err;
        } finally {
          clearTimeout(stall);
          abort.signal.removeEventListener('abort', onAbort);
        }
      }
    } finally {
      await fh.close().catch(() => {});
      this.current = null;
    }
    if (hash && hash.digest('hex') !== md5) {
      await this.remove(part);
      throw new Error('MD5 does not match Drive: downloaded again next time');
    }
    if (this.wanted.get(file.ref)?.version !== file.version) {
      await this.remove(part);
      throw new Stop();
    }
    await rename(this.full(part), this.full(base));
    const done = this.index.get(part)!;
    this.index.delete(part);
    this.index.set(base, { size: done.size, usedAt: Date.now(), complete: true });
    this.fills++;
    if (!this.opts.budget) this.opts.onCopied?.(file.ref);
    this.log(`media cache: ${file.name} is on disk (${mb(file.size)}, ${mb(this.total)} used)`);
    if (urgent) await this.evict(base);
  }

  /** Least recently used complete copies first, never `keep` or a download in progress. */
  private async evict(keep: string): Promise<void> {
    if (this.total <= this.opts.maxBytes) return;
    const byAge = [...this.index.entries()]
      .filter(
        ([name, e]) => name !== keep && e.complete && !this.opts.budget?.inUse(this.full(name)),
      )
      .sort((a, b) => a[1].usedAt - b[1].usedAt);
    for (const [name] of byAge) {
      if (this.total <= this.opts.maxBytes) break;
      await this.remove(name);
    }
  }

  private async remove(name: string): Promise<void> {
    const entry = this.index.get(name);
    if (!entry) return;
    this.forget(name);
    if (this.opts.budget) this.opts.budget.discard(this.full(name));
    else await rm(this.full(name), { force: true });
  }
}

function mb(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(1)} MB`;
}
