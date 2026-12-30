import { AsyncLocalStorage } from 'node:async_hooks';
import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { utimes } from 'node:fs/promises';
import path from 'node:path';

/** All three video caches together. Decimal GB, so 100 GB never exceeds 100 GB. */
export const DEFAULT_CACHE_MAX_BYTES = 100_000_000_000;
export const CACHE_DIRS = ['media-cache', 'renditions', 'stream-cache'] as const;
export type CacheKind = (typeof CACHE_DIRS)[number];

const MEDIA = /^[0-9a-f]{64}-[0-9a-f]{16}(\.[a-z0-9]{1,5})?(\.part)?$/;
const RENDITION = /^([\w-]+-[0-9a-f]{16}-f\d+)(\.part)?\.(mp4|json)$/;
const STREAM = /^[0-9a-f]{64}-[0-9a-f]{16}\.(head|tail2|resume2-\d+-\d+)$/;
const STREAM_PART = /^[0-9a-f]{64}-[0-9a-f]{16}\.(head|tail2|resume2-\d+-\d+)\.\d+\.part$/;
const STALE_PARTIAL_MS = 24 * 60 * 60 * 1000;

export type Release = () => void;

export interface CacheReservation {
  /** Raise the reservation for a growing output (a rendition). */
  extend(bytes: number): boolean;
  release: Release;
}

interface Reservation {
  files: string[];
  bytes: number;
}

interface DiskFile {
  file: string;
  name: string;
  kind: CacheKind;
  size: number;
  mtime: number;
  managed: boolean;
  group: string;
  partial: boolean;
}

const budgets = new Set<CacheBudget>();

/** Files a request or a background job is reading; released together when it ends. */
export class CacheScope {
  private releases: Release[] = [];
  private closed = false;

  add(release: Release): void {
    if (this.closed) release();
    else this.releases.push(release);
  }

  get ended(): boolean {
    return this.closed;
  }

  get active(): boolean {
    return this.releases.length > 0;
  }

  transferTo(other: CacheScope): void {
    for (const release of this.releases) other.add(release);
    this.releases = [];
  }

  close(): void {
    this.closed = true;
    const releases = this.releases;
    this.releases = [];
    for (const release of releases) release();
  }
}

const scopes = new AsyncLocalStorage<CacheScope>();

export function newCacheScope<T>(scope: CacheScope, fn: () => T): T {
  return scopes.run(scope, fn);
}

/** Hold every cached input obtained inside fn until fn finishes. */
export async function withCachedInputs<T>(fn: () => Promise<T>): Promise<T> {
  const current = scopes.getStore();
  const scope = new CacheScope();
  try {
    return await scopes.run(scope, fn);
  } finally {
    // An outer request may still send what this call obtained.
    if (current && !current.ended) scope.transferTo(current);
    scope.close();
  }
}

/** Run independent background work outside the request that happened to start it. */
export function outsideCacheScope<T>(fn: () => T): T {
  return scopes.exit(fn);
}

/** Pin cache files named in a child process's arguments (ffmpeg, ffprobe). */
export function pinProcessInputs(args: readonly string[]): Release {
  const releases: Release[] = [];
  for (const budget of budgets) {
    for (const arg of args) {
      if (budget.manages(arg)) releases.push(budget.pin(arg));
    }
  }
  return once(() => {
    for (const release of releases) release();
  });
}

function once(fn: () => void): Release {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    fn();
  };
}

/** Keep a request's files until its response body ends, fails or is cancelled. */
export function releaseWithResponse(
  response: Response,
  scope: CacheScope,
  method: string,
  signal?: AbortSignal,
): Response {
  if (!scope.active) {
    scope.close();
    return response;
  }
  if (!response.body || method === 'HEAD') {
    scope.close();
    return response;
  }
  const reader = response.body.getReader();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    signal?.removeEventListener('abort', release);
    scope.close();
  };
  if (signal?.aborted) release();
  else signal?.addEventListener('abort', release, { once: true });
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            release();
            controller.close();
          } else controller.enqueue(value);
        } catch (err) {
          release();
          controller.error(err);
        }
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason);
        } finally {
          release();
        }
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export interface CacheBudgetOptions {
  dataDir: string;
  maxBytes: number;
  /** Periodic enforcement; 0 = off. Default 60 s. */
  intervalMs?: number;
  warn?: (message: string) => void;
  log?: (message: string) => void;
  now?: () => number;
}

/**
 * One disk budget for media-cache, renditions and stream-cache. Disk is read again on every
 * check, so files removed by hand or left by an earlier run are accounted for. Only the three
 * cache folders are managed; the media folder is never read or changed.
 */
export class CacheBudget {
  readonly maxBytes: number;
  private readonly dirs: Record<CacheKind, string>;
  private readonly pins = new Map<string, number>();
  private readonly used = new Map<string, number>();
  private readonly persisted = new Map<string, number>();
  private readonly reservations = new Set<Reservation>();
  private readonly obsolete = new Set<string>();
  private readonly listeners: Array<(file: string) => void> = [];
  private readonly known = new Set<string>();
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private clock = 0;

  constructor(private readonly opts: CacheBudgetOptions) {
    this.maxBytes = opts.maxBytes;
    this.now = opts.now ?? Date.now;
    this.dirs = {
      'media-cache': path.resolve(opts.dataDir, 'media-cache'),
      renditions: path.resolve(opts.dataDir, 'renditions'),
      'stream-cache': path.resolve(opts.dataDir, 'stream-cache'),
    };
    budgets.add(this);
    this.cleanup(true);
    this.enforce();
    const interval = opts.intervalMs ?? 60_000;
    if (interval > 0) {
      this.timer = setInterval(() => {
        try {
          this.cleanup(false);
          this.enforce();
        } catch (err) {
          this.warn((err as Error).message);
        }
      }, interval);
      this.timer.unref?.();
    }
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    budgets.delete(this);
  }

  /** Called when a cached file disappears, to keep each cache's index in step. */
  onRemoved(listener: (file: string) => void): void {
    this.listeners.push(listener);
  }

  private warn(message: string): void {
    (this.opts.warn ?? ((m: string) => console.warn(m)))(`cache budget: ${message}`);
  }

  private safeDir(kind: CacheKind): boolean {
    try {
      const st = lstatSync(this.dirs[kind]);
      return st.isDirectory() && !st.isSymbolicLink();
    } catch {
      return false;
    }
  }

  private kindOf(file: string): CacheKind | null {
    const dir = path.dirname(path.resolve(file));
    for (const kind of CACHE_DIRS) if (dir === this.dirs[kind]) return kind;
    return null;
  }

  manages(file: string): boolean {
    if (!file || !path.isAbsolute(file)) return false;
    const kind = this.kindOf(file);
    if (!kind) return false;
    return this.classify(kind, path.basename(file)).managed;
  }

  private classify(
    kind: CacheKind,
    name: string,
  ): { managed: boolean; partial: boolean; group: string } {
    if (kind === 'media-cache') {
      return {
        managed: MEDIA.test(name),
        partial: MEDIA.test(name) && name.endsWith('.part'),
        group: name,
      };
    }
    if (kind === 'renditions') {
      const m = RENDITION.exec(name);
      return { managed: !!m, partial: !!m?.[2], group: m ? m[1] : name };
    }
    return {
      managed: STREAM.test(name) || STREAM_PART.test(name),
      partial: STREAM_PART.test(name),
      group: name,
    };
  }

  private scan(): DiskFile[] {
    const files: DiskFile[] = [];
    for (const kind of CACHE_DIRS) {
      let names: string[];
      try {
        const st = lstatSync(this.dirs[kind]);
        if (!st.isDirectory() || st.isSymbolicLink()) {
          throw new Error(`${this.dirs[kind]} is not a plain directory; refusing to manage it`);
        }
        names = readdirSync(this.dirs[kind]);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw err;
      }
      for (const name of names) {
        const file = path.join(this.dirs[kind], name);
        try {
          const st = lstatSync(file);
          const c = this.classify(kind, name);
          files.push({
            file,
            name,
            kind,
            size: st.isFile() ? Math.max(st.size, st.blocks > 0 ? st.blocks * 512 : 0) : 0,
            mtime: st.mtimeMs,
            managed: c.managed && st.isFile(),
            group: path.join(this.dirs[kind], c.group),
            partial: c.partial,
          });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
      }
    }
    return files;
  }

  private groupOf(file: string): string {
    const abs = path.resolve(file);
    const kind = this.kindOf(abs);
    if (!kind) return abs;
    return path.join(this.dirs[kind], this.classify(kind, path.basename(abs)).group);
  }

  /** Protect a file (and its rendition's sidecar) until the returned function is called. */
  pin(file: string): Release {
    const group = this.groupOf(file);
    this.pins.set(group, (this.pins.get(group) ?? 0) + 1);
    return once(() => {
      const left = (this.pins.get(group) ?? 1) - 1;
      if (left > 0) this.pins.set(group, left);
      else {
        this.pins.delete(group);
        this.flushObsolete();
      }
    });
  }

  private flushObsolete(): void {
    for (const old of [...this.obsolete]) {
      if (!this.inUse(old)) {
        this.obsolete.delete(old);
        this.unlink(old);
      }
    }
  }

  /**
   * A reader obtained this file: record the access and hold it for the current request or
   * background job. False when the file is gone (evicted or removed by hand).
   */
  use(file: string): boolean {
    const abs = path.resolve(file);
    if (!this.exists(abs)) return false;
    this.touch(abs);
    const scope = scopes.getStore();
    if (scope && !scope.ended) scope.add(this.pin(abs));
    return true;
  }

  /** Record an explicit last use; persisted as mtime (never atime). */
  touch(file: string): void {
    const abs = path.resolve(file);
    const group = this.groupOf(abs);
    const now = this.now();
    this.clock = Math.max(now, this.clock + 0.001);
    this.used.set(group, this.clock);
    const last = this.persisted.get(abs) ?? 0;
    if (now - last >= 1000 || now < last) {
      this.persisted.set(abs, now);
      const at = new Date(now);
      utimes(abs, at, at).catch(() => {});
    }
  }

  private reserved(file: string): boolean {
    const abs = path.resolve(file);
    for (const r of this.reservations) if (r.files.includes(abs)) return true;
    return false;
  }

  inUse(file: string): boolean {
    return (this.pins.get(this.groupOf(file)) ?? 0) > 0 || this.reserved(file);
  }

  exists(file: string): boolean {
    const abs = path.resolve(file);
    if (this.obsolete.has(abs)) return false;
    try {
      return lstatSync(abs).isFile();
    } catch {
      return false;
    }
  }

  private totals(files: DiskFile[]): { bytes: number; reserved: number } {
    const sizes = new Map(files.map((f) => [f.file, f.size]));
    let bytes = 0;
    for (const f of files) bytes += f.size;
    let reserved = 0;
    for (const r of this.reservations) {
      let written = 0;
      for (const f of r.files) written += sizes.get(f) ?? 0;
      reserved += Math.max(0, r.bytes - written);
    }
    return { bytes, reserved };
  }

  status(): { bytes: number; reserved: number; maxBytes: number; files: number; pinned: number } {
    const files = this.scan();
    return {
      ...this.totals(files),
      maxBytes: this.maxBytes,
      files: files.length,
      pinned: this.pins.size,
    };
  }

  private unlink(file: string): boolean {
    const abs = path.resolve(file);
    const kind = this.kindOf(abs);
    if (!kind || !this.safeDir(kind) || !this.manages(abs)) return false;
    try {
      const st = lstatSync(abs);
      if (!st.isFile()) return false;
      unlinkSync(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.warn(`cannot remove ${path.basename(abs)}: ${(err as Error).message}`);
        return false;
      }
    }
    this.persisted.delete(abs);
    this.known.delete(abs);
    for (const listener of this.listeners) listener(abs);
    return true;
  }

  /**
   * Remove an obsolete cache file now, or as soon as its last reader or writer is done.
   * Returns false if removal was deferred.
   */
  discard(file: string): boolean {
    const abs = path.resolve(file);
    if (this.inUse(abs)) {
      this.obsolete.add(abs);
      for (const listener of this.listeners) listener(abs);
      return false;
    }
    this.obsolete.delete(abs);
    this.unlink(abs);
    return true;
  }

  /** Remove unused files, least recently used first, until the total fits. */
  enforce(): boolean {
    return this.makeRoom(0, { evict: true });
  }

  private makeRoom(needed: number, opts: { evict: boolean; keep?: readonly string[] }): boolean {
    const files = this.scan();
    const present = new Set(files.map((f) => f.file));
    // External deletion: forget index entries so playback falls back to Drive.
    for (const file of this.known) {
      if (!present.has(file)) {
        this.known.delete(file);
        if (!this.reserved(file)) for (const listener of this.listeners) listener(file);
      }
    }
    for (const f of files) if (f.managed) this.known.add(f.file);

    let { bytes, reserved } = this.totals(files);
    if (bytes + reserved + needed <= this.maxBytes) return true;
    if (!opts.evict) return false;

    const keep = new Set((opts.keep ?? []).map((f) => this.groupOf(f)));
    const groups = new Map<string, DiskFile[]>();
    for (const f of files) {
      const list = groups.get(f.group);
      if (list) list.push(f);
      else groups.set(f.group, [f]);
    }
    const candidates = [...groups.entries()]
      .filter(
        ([group, list]) => !keep.has(group) && list.every((f) => f.managed && !this.inUse(f.file)),
      )
      .map(([group, list]) => ({
        group,
        list,
        usedAt: this.used.get(group) ?? Math.max(...list.map((f) => f.mtime)),
        size: list.reduce((n, f) => n + f.size, 0),
      }))
      .sort((a, b) => a.usedAt - b.usedAt);

    let extra = 0;
    // Don't throw away useful files if even evicting everything can't make room.
    const available = candidates.reduce((n, c) => n + c.size, 0);
    const fits = bytes + reserved + needed - available <= this.maxBytes;
    if (!fits && needed > 0 && bytes + reserved <= this.maxBytes) return false;
    const target = fits ? this.maxBytes - needed : this.maxBytes;
    for (const c of candidates) {
      if (bytes + reserved - extra <= target) break;
      for (const f of c.list) {
        if (this.unlink(f.file)) extra += f.size;
      }
      this.used.delete(c.group);
    }
    if (extra > 0) {
      (this.opts.log ?? ((m: string) => console.log(m)))(
        `cache budget: evicted ${(extra / 1e6).toFixed(1)} MB least recently used ` +
          `(cap ${(this.maxBytes / 1e9).toFixed(2)} GB)`,
      );
    }
    ({ bytes, reserved } = this.totals(this.scan()));
    return bytes + reserved + needed <= this.maxBytes;
  }

  /**
   * Reserve room before writing. `bytes` is the total expected size of `files`; existing bytes
   * in those files count toward it. Null: caching this entry would exceed the cap or would
   * need files that are in use. Playback can still stream from Drive.
   */
  reserve(
    files: string[],
    bytes: number,
    opts: { evict?: boolean; protect?: string[] } = {},
  ): CacheReservation | null {
    const abs = [...new Set(files.map((f) => path.resolve(f)))];
    for (const f of abs) {
      if (!this.manages(f)) throw new Error(`not a cache file: ${path.basename(f)}`);
    }
    const size = Math.max(0, Math.ceil(bytes));
    if (size > this.maxBytes) return null;

    for (const f of abs) {
      if (this.obsolete.has(f)) {
        if (this.inUse(f)) return null;
        this.obsolete.delete(f);
        this.unlink(f);
      }
    }

    let existing = 0;
    for (const f of this.scan()) if (abs.includes(f.file)) existing += f.size;
    const needed = Math.max(0, size - existing);
    const keep = [...abs, ...(opts.protect ?? [])];
    if (!this.makeRoom(needed, { evict: opts.evict ?? true, keep })) return null;
    const r: Reservation = { files: abs, bytes: size };
    this.reservations.add(r);
    return {
      extend: (next: number): boolean => {
        if (!this.reservations.has(r)) return false;
        if (next <= r.bytes) return true;
        if (next > this.maxBytes) return false;
        let written = 0;
        for (const f of this.scan()) if (r.files.includes(f.file)) written += f.size;
        const before = Math.max(0, r.bytes - written);
        const after = Math.max(0, Math.ceil(next) - written);
        const ok = this.makeRoom(after - before, { evict: opts.evict ?? true, keep });
        if (ok) r.bytes = Math.ceil(next);
        return ok;
      },
      release: once(() => {
        this.reservations.delete(r);
        this.flushObsolete();
      }),
    };
  }

  /**
   * At startup: rendition and stream-cache partials cannot be resumed, and orphaned
   * rendition files or sidecars are unusable. Media partials can resume, so keep recent
   * ones and remove those untouched for a day.
   */
  cleanup(startup = false): void {
    const files = this.scan();
    const present = new Set(files.map((f) => f.file));
    for (const f of files) {
      if (!f.managed || this.inUse(f.file)) continue;
      let stale = this.obsolete.has(f.file);
      if (f.partial) {
        if (f.kind === 'media-cache') stale ||= this.now() - f.mtime > STALE_PARTIAL_MS;
        else if (startup || this.now() - f.mtime > STALE_PARTIAL_MS) stale = true;
      } else if (startup && f.kind === 'renditions') {
        const other = f.file.endsWith('.json')
          ? f.file.slice(0, -5) + '.mp4'
          : f.file.slice(0, -4) + '.json';
        stale ||= !present.has(other);
      }
      if (stale) {
        this.obsolete.delete(f.file);
        this.unlink(f.file);
      }
    }
    const remaining = new Set(this.scan().map((f) => f.group));
    for (const group of this.used.keys()) if (!remaining.has(group)) this.used.delete(group);
  }
}
