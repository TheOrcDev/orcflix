import { createHash } from 'node:crypto';
import { chmod, mkdir, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CacheBudget } from './cache-budget.js';
import type { ByteRange } from './range.js';
import type { RangeOpener } from './remote-range.js';

/** Bytes `start..end` (inclusive) of a remote file, held locally. */
export interface Segment {
  start: number;
  end: number;
  data: Blob;
}

/** A remote file as the stream route sees it: its ref, content version and size. */
export interface RemoteFile {
  ref: string;
  version: string;
  size: number;
  /** Known duration: sizes the cached head by bitrate. */
  durationSec?: number;
}

/** Opens a range of a remote file (DriveSource.openRange). */
export type RefOpener = (
  ref: string,
  range: ByteRange | null,
  signal: AbortSignal,
) => Promise<Response | null>;

/** How much of a file's end is fetched early: MP4s without faststart keep `moov` there. */
export const TAIL_BYTES = 1 << 20;
const PREFETCH_TTL_MS = 60_000;
const FETCH_TIMEOUT_MS = 30_000;

const keyOf = (f: RemoteFile) => `${f.ref}@${f.version}`;

/** Reads `range` of a remote file into memory, or null (any error, wrong answer). */
export async function fetchSegment(
  open: RangeOpener,
  range: ByteRange,
  signal: AbortSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS),
): Promise<Segment | null> {
  try {
    const res = await open(range, signal);
    if (!res) return null;
    const want = range.end - range.start + 1;
    const cr = res.headers.get('content-range') ?? '';
    if (res.status !== 206 || !cr.startsWith(`bytes ${range.start}-`)) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength !== want) return null;
    return { start: range.start, end: range.end, data: new Blob([bytes]) };
  } catch {
    return null;
  }
}

/**
 * Speculative tail reads. When a player opens a video at byte 0 it next asks for the end
 * (`moov` of a non-faststart MP4, or the demuxer's end-of-file check), one more Drive round
 * trip (~0.6 s). Starting that read together with the head request means the tail is here,
 * or on its way, when the player asks. Held in memory for a minute.
 */
export class TailPrefetch {
  private readonly entries = new Map<string, { expires: number; job: Promise<Segment | null> }>();

  constructor(
    private readonly open: RefOpener,
    private readonly opts: { tailBytes?: number; ttlMs?: number } = {},
  ) {}

  private get tailBytes() {
    return this.opts.tailBytes ?? TAIL_BYTES;
  }

  /** Start reading the file's last bytes (once per file per minute). Never throws. */
  prefetch(file: RemoteFile): void {
    const now = Date.now();
    for (const [k, e] of this.entries) if (e.expires <= now) this.entries.delete(k);
    // Small files: the head request reads (almost) everything anyway.
    if (file.size <= this.tailBytes * 2) return;
    const key = keyOf(file);
    if (this.entries.has(key)) return;
    const range = { start: file.size - this.tailBytes, end: file.size - 1 };
    const job = fetchSegment((r, signal) => this.open(file.ref, r, signal), range);
    const entry = { expires: now + (this.opts.ttlMs ?? PREFETCH_TTL_MS), job };
    this.entries.set(key, entry);
    void job.then((seg) => {
      if (!seg && this.entries.get(key) === entry) this.entries.delete(key);
    });
  }

  /** The prefetched tail (waiting for it if still in flight) when it covers `range`. */
  async lookup(file: RemoteFile, range: ByteRange): Promise<Segment | null> {
    const entry = this.entries.get(keyOf(file));
    if (!entry || entry.expires <= Date.now()) return null;
    if (range.start < file.size - this.tailBytes) return null;
    const seg = await entry.job;
    return seg && seg.start <= range.start && seg.end >= range.end ? seg : null;
  }
}

/**
 * First bytes of every video kept on disk (`ftyp`, a faststart `moov`, the first frames): at
 * least HEAD_BYTES, and at least HEAD_SECONDS of video at the file's average bitrate, so a
 * 60 Mbit/s GoPro clip does not run dry before Drive's read of the rest has ramped up
 * (measured: ~1.5 s), up to MAX_HEAD_BYTES.
 */
export const HEAD_BYTES = 8 << 20;
export const HEAD_SECONDS = 3;
/**
 * Clips of HIGH_BITRATE (48 Mbit/s) or more keep HIGH_HEAD_SECONDS: with 3 s, 4K60 GoPro
 * clips (60 Mbit/s) still paused about 3 s in, during Drive's slow spells (2 of 4 plays).
 */
export const HIGH_BITRATE = 6_000_000;
export const HIGH_HEAD_SECONDS = 5;
export const MAX_HEAD_BYTES = 40 << 20;
/** A non-faststart `moov` up to this size is cached whole as the tail; else TAIL_BYTES. */
export const MAX_TAIL_BYTES = 8 << 20;
const TAIL_ALIGN = 64 * 1024;
/** Background fills wait this long after a stream request, so they never slow a play's start. */
const QUIET_AFTER_STREAM_MS = 5_000;
const IDLE_POLL_MS = 1_000;
const FILL_TIMEOUT_MS = 120_000;

/**
 * Where the tail should start: just before the end of `mdat` when the head shows `ftyp` +
 * `mdat` with no `moov` yet (a GoPro clip: `moov` is everything after it), else the last
 * TAIL_BYTES.
 */
export function tailStartFor(head: Uint8Array, size: number, headEnd: number): number {
  const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  let p = 0;
  let start = size - TAIL_BYTES;
  while (p + 8 <= head.byteLength) {
    let box = dv.getUint32(p);
    const type = String.fromCharCode(...head.subarray(p + 4, p + 8));
    if (box === 1 && p + 16 <= head.byteLength) box = Number(dv.getBigUint64(p + 8));
    else if (box === 0) box = size - p; // runs to the end of the file
    if (type === 'moov' || box < 8) break;
    if (type === 'mdat') {
      const end = p + box;
      // Players ask for `moov` from a block boundary before it (Chromium: 16 KiB), so
      // the tail starts a little earlier, on a 64 KiB boundary at least 64 KiB before.
      const from = Math.floor(end / TAIL_ALIGN) * TAIL_ALIGN - TAIL_ALIGN;
      if (end < size && size - from <= MAX_TAIL_BYTES) start = from;
      break;
    }
    p += box;
  }
  return Math.max(start, headEnd + 1);
}

export interface StreamCacheOptions {
  /** DATA_DIR/stream-cache (created owner-only). */
  dir: string;
  /** Disk cap (STREAM_CACHE_MB); least recently used files go first. 0 = no disk cache. */
  maxBytes: number;
  open: RefOpener;
  /** Something else wants Drive and ffmpeg right now (posters, probes): fills wait. */
  isBusy?: () => boolean;
  warn?: (message: string) => void;
  /** Smallest head (default HEAD_BYTES). */
  headBytes?: number;
  /** Seconds of video in the head (default HEAD_SECONDS; 0 = always `headBytes`). */
  headSeconds?: number;
  tailBytes?: number;
  /** How long fills wait after a stream request (default 5 s). */
  quietMs?: number;
  /** Byte offset of the keyframe at or before `sec` (ffprobe), for resume segments. */
  keyframeOffset?: (ref: string, sec: number) => Promise<number | null>;
  /** A saved position is cached this long after the last save (default 30 s). */
  resumeDelayMs?: number;
  /** Shared disk cap across all video caches. */
  budget?: CacheBudget;
}

/** Bytes before the resume keyframe also kept (players may start a little earlier). */
const RESUME_LEAD_BYTES = 1 << 20;
/**
 * The segment starts at the keyframe this long before the saved position: a player may
 * start an earlier keyframe than the one at the position (measured: Chromium on a GoPro
 * clip, keyframes every 0.5 s, started at the one 0.9 s before).
 */
const RESUME_LEAD_SEC = 2;
const RESUME_DELAY_MS = 30_000;

interface CachedFile {
  size: number;
  usedAt: number;
}

/**
 * The first HEAD_BYTES and the last bytes (`moov` of a non-faststart MP4, else TAIL_BYTES)
 * of every video, on disk in DATA_DIR/stream-cache, so a player's start-up requests (the
 * head, the `moov` at the end, the first frames) are answered without a Drive round trip.
 * Files are `<sha256(ref)>-<sha256(version)>.head|.tail2` (0600, in a 0700 folder); a file
 * changed on Drive has a new version and so new cache files, and the old ones are dropped
 * by the next sync() (every scan). Filled in the background, one file at a time, only while
 * no play is starting and no poster/probe is running, and only while there is room: capped
 * at `maxBytes`, where only a video being played evicts others (least recently used first).
 * Also holds the in-memory tail prefetch for files not cached yet.
 *
 * Resume segments (`.resume2-<sec>-<offset>`): for a saved, unfinished position, the bytes
 * from just before the keyframe there, as many as a head, so Resume starts as fast as a
 * fresh play. One per video; dropped when the position changes or the video is finished.
 */
export class StreamCache {
  readonly tails: TailPrefetch;
  private readonly index = new Map<string, CachedFile>();
  private total = 0;
  private readonly ready: Promise<void>;
  private readonly queue: Array<{ file: RemoteFile; urgent: boolean; resumeSec?: number }> = [];
  /** Wanted resume position per ref, and the timers that delay filling it. */
  private readonly resumeWanted = new Map<string, number>();
  private readonly resumeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly queued = new Set<string>();
  private working: Promise<void> | null = null;
  private lastStreamAt = 0;
  /** Files written / fills failed (tests, diagnostics). */
  fills = 0;
  failures = 0;

  constructor(private readonly opts: StreamCacheOptions) {
    this.tails = new TailPrefetch(opts.open, { tailBytes: opts.tailBytes });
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

  /** How much of the start of `file` to keep. */
  headBytesFor(file: RemoteFile): number {
    const min = this.opts.headBytes ?? HEAD_BYTES;
    const d = file.durationSec ?? 0;
    const rate = d > 0 ? file.size / d : 0;
    const secs = this.opts.headSeconds ?? (rate >= HIGH_BITRATE ? HIGH_HEAD_SECONDS : HEAD_SECONDS);
    const byRate = d > 0 && secs > 0 ? Math.ceil(rate * secs) : 0;
    return Math.min(file.size, Math.max(min, Math.min(byRate, MAX_HEAD_BYTES)));
  }

  /** Bytes on disk now. */
  get usedBytes(): number {
    return this.total;
  }

  private warn(message: string) {
    (this.opts.warn ?? ((m: string) => console.warn(m)))(message);
  }

  private async load(): Promise<void> {
    try {
      await mkdir(this.opts.dir, { recursive: true, mode: 0o700 });
      await chmod(this.opts.dir, 0o700);
      for (const name of await readdir(this.opts.dir)) {
        const file = path.join(this.opts.dir, name);
        if (!/^[0-9a-f]{64}-[0-9a-f]{16}\.(head|tail2|resume2-\d+-\d+)$/.test(name)) {
          await rm(file, { force: true }); // leftovers of an interrupted write
          continue;
        }
        const st = await stat(file);
        this.index.set(name, { size: st.size, usedAt: st.mtimeMs });
        this.total += st.size;
      }
    } catch (err) {
      this.warn(`stream cache: cannot read ${this.opts.dir}: ${(err as Error).message}`);
    }
  }

  private names(file: RemoteFile) {
    const base = `${sha256(file.ref)}-${sha256(file.version).slice(0, 16)}`;
    return {
      base,
      head: `${base}.head`,
      tail: `${base}.tail2`,
      resume: `${base}.resume2-`,
      refPrefix: `${sha256(file.ref)}-`,
    };
  }

  private touch(name: string) {
    const entry = this.index.get(name);
    if (!entry) return;
    if (this.opts.budget) {
      entry.usedAt = Date.now();
      this.opts.budget.use(path.join(this.opts.dir, name));
      return;
    }
    entry.usedAt = Date.now();
    const at = new Date(entry.usedAt);
    utimes(path.join(this.opts.dir, name), at, at).catch(() => {});
  }

  /** Every GET of a video's stream: note the play, start the tail early on a read at 0. */
  onRequest(file: RemoteFile, range: ByteRange | null): void {
    this.lastStreamAt = Date.now();
    if (range && range.start !== 0) return;
    if (!this.index.has(this.names(file).tail)) this.tails.prefetch(file);
    this.enqueue(file, true);
  }

  /** Cached bytes containing `range.start` (disk head/tail, or the prefetched tail). */
  async lookup(file: RemoteFile, range: ByteRange): Promise<Segment | null> {
    await this.ready;
    const { head, tail } = this.names(file);
    if (this.opts.budget) {
      const { base } = this.names(file);
      for (const name of [...this.index.keys()]) {
        if (name.startsWith(base + '.') && !this.opts.budget.exists(path.join(this.opts.dir, name)))
          this.forget(name);
      }
    }
    const h = this.index.get(head);
    if (h && h.size > 0 && h.size <= file.size && range.start < h.size) {
      this.touch(head);
      return { start: 0, end: h.size - 1, data: Bun.file(path.join(this.opts.dir, head)) };
    }
    const { resume } = this.names(file);
    for (const [name, entry] of this.index) {
      if (!name.startsWith(resume)) continue;
      const start = Number(name.slice(resume.length).split('-')[1]);
      if (
        range.start >= start &&
        range.start < start + entry.size &&
        start + entry.size <= file.size
      ) {
        this.touch(name);
        const data = Bun.file(path.join(this.opts.dir, name));
        return { start, end: start + entry.size - 1, data };
      }
    }
    const t = this.index.get(tail);
    if (t && t.size > 0 && t.size <= file.size && range.start >= file.size - t.size) {
      this.touch(tail);
      const start = file.size - t.size;
      return { start, end: file.size - 1, data: Bun.file(path.join(this.opts.dir, tail)) };
    }
    return this.tails.lookup(file, range);
  }

  /**
   * After a scan: drop cache files of videos that are gone or changed (another version),
   * and queue the missing ones for a background fill.
   */
  sync(files: RemoteFile[]): Promise<void> {
    const job = this.syncing.then(() => this.doSync(files));
    this.syncing = job.catch(() => {});
    return job;
  }

  private syncing: Promise<void> = Promise.resolve();

  private async doSync(files: RemoteFile[]): Promise<void> {
    if (this.opts.maxBytes <= 0) return;
    await this.ready;
    // Everything of a video's current version stays (head, tail, resume segment).
    const keep = new Set(files.map((f) => this.names(f).base));
    for (const name of [...this.index.keys()]) {
      if (!keep.has(name.slice(0, name.indexOf('.')))) await this.remove(name);
    }
    for (const f of files) this.enqueue(f, false);
  }

  /**
   * A saved position for `file`: cache the bytes there `delayMs` after the last save (so a
   * play saving every 10 s does not refill it each time). null (finished, or too early to
   * show in Continue Watching) drops it. A different position drops the old segment at once.
   */
  setResume(
    file: RemoteFile,
    sec: number | null,
    delayMs = this.opts.resumeDelayMs ?? RESUME_DELAY_MS,
  ): void {
    if (this.opts.maxBytes <= 0) return;
    const wanted = sec === null ? null : Math.floor(sec);
    clearTimeout(this.resumeTimers.get(file.ref));
    this.resumeTimers.delete(file.ref);
    const { resume } = this.names(file);
    const current = [...this.index.keys()].filter((n) => n.startsWith(resume));
    if (
      wanted !== null &&
      current.some((n) => Number(n.slice(resume.length).split('-')[0]) === wanted)
    ) {
      this.resumeWanted.set(file.ref, wanted);
      return;
    }
    // Stale bytes for an old position go now (the files of other refs are untouched).
    void this.ready.then(async () => {
      for (const name of current) await this.remove(name);
    });
    if (wanted === null) {
      this.resumeWanted.delete(file.ref);
      return;
    }
    this.resumeWanted.set(file.ref, wanted);
    const go = () => {
      this.resumeTimers.delete(file.ref);
      this.enqueue(file, false, wanted);
    };
    if (delayMs > 0) {
      const timer = setTimeout(go, delayMs);
      timer.unref?.();
      this.resumeTimers.set(file.ref, timer);
    } else go();
  }

  /** Resolves when the fill queue is empty (tests, diagnostics). */
  async idle(): Promise<void> {
    await this.syncing;
    while (this.working) await this.working;
  }

  private enqueue(file: RemoteFile, urgent: boolean, resumeSec?: number): void {
    if (this.opts.maxBytes <= 0) return;
    const key = resumeSec === undefined ? keyOf(file) : `${keyOf(file)}#${resumeSec}`;
    if (this.queued.has(key)) {
      // A play makes a queued background fill urgent and moves it to the front.
      const i = urgent ? this.queue.findIndex((q) => keyOf(q.file) === key) : -1;
      if (i >= 0) {
        this.queue.splice(i, 1);
        this.queue.unshift({ file, urgent: true });
      }
      return;
    }
    this.queued.add(key);
    if (urgent) this.queue.unshift({ file, urgent, resumeSec });
    else this.queue.push({ file, urgent, resumeSec });
    this.working ??= this.work().finally(() => {
      this.working = null;
    });
  }

  private busy(): boolean {
    return (
      Date.now() - this.lastStreamAt < (this.opts.quietMs ?? QUIET_AFTER_STREAM_MS) ||
      (this.opts.isBusy?.() ?? false)
    );
  }

  private async work(): Promise<void> {
    await this.ready;
    for (let job = this.queue.shift(); job; job = this.queue.shift()) {
      const { file, urgent, resumeSec } = job;
      while (this.busy())
        await Bun.sleep(Math.min(IDLE_POLL_MS, this.opts.quietMs ?? IDLE_POLL_MS));
      try {
        if (resumeSec === undefined) await this.fill(file, urgent);
        else await this.fillResume(file, resumeSec);
      } catch (err) {
        this.failures++;
        this.warn(`stream cache: fill failed: ${(err as Error).message}`);
      } finally {
        this.queued.delete(resumeSec === undefined ? keyOf(file) : `${keyOf(file)}#${resumeSec}`);
      }
    }
  }

  private async fill(file: RemoteFile, urgent: boolean): Promise<void> {
    const names = this.names(file);
    const open: RangeOpener = (range, signal) => this.opts.open(file.ref, range, signal);
    const wanted = this.headBytesFor(file);
    const have = this.index.get(names.head)?.size ?? 0;
    const needHead = have < wanted;
    const needTail = wanted < file.size && !this.index.has(names.tail);
    if (!needHead && !needTail) return;
    // Background fills only use free room; a play may evict older files.
    const need = (needHead ? wanted - have : 0) + (needTail ? TAIL_BYTES : 0);
    if (!urgent && this.total + need > this.opts.maxBytes) return;
    if (!urgent && this.opts.budget) {
      const status = this.opts.budget.status();
      if (status.bytes + status.reserved + need > status.maxBytes) return;
    }
    const headEnd = wanted - 1;
    let head: Uint8Array | null = null;
    if (needHead) {
      const seg = await fetchSegment(
        open,
        { start: 0, end: headEnd },
        AbortSignal.timeout(FILL_TIMEOUT_MS),
      );
      if (!seg) throw new Error('could not read the head from the source');
      head = new Uint8Array(await seg.data.arrayBuffer());
      // Only one version of a file is kept.
      for (const name of [...this.index.keys()]) {
        if (name.startsWith(names.refPrefix) && name !== names.tail) await this.remove(name);
      }
      await this.write(names.head, head, urgent);
    }
    if (!needTail) return;
    head ??= new Uint8Array(
      await Bun.file(path.join(this.opts.dir, names.head)).slice(0, 65536).arrayBuffer(),
    );
    const start = tailStartFor(head, file.size, headEnd);
    if (start >= file.size) return;
    const seg = await fetchSegment(
      open,
      { start, end: file.size - 1 },
      AbortSignal.timeout(FILL_TIMEOUT_MS),
    );
    if (!seg) throw new Error('could not read the tail from the source');
    await this.write(names.tail, new Uint8Array(await seg.data.arrayBuffer()), urgent);
  }

  /**
   * The bytes at a saved position: from RESUME_LEAD_BYTES before the keyframe
   * RESUME_LEAD_SEC before it (64 KiB aligned), through as much as a head after it.
   * Skipped if the position changed meanwhile or
   * the head already covers it. May evict least recently used files: a resume is likely next.
   */
  private async fillResume(file: RemoteFile, sec: number): Promise<void> {
    if (this.resumeWanted.get(file.ref) !== sec) return;
    const names = this.names(file);
    const d = file.durationSec ?? 0;
    const from = Math.max(0, sec - RESUME_LEAD_SEC);
    let offset = (await this.opts.keyframeOffset?.(file.ref, from).catch(() => null)) ?? null;
    if (offset === null && d > 0) offset = Math.floor((from / d) * file.size);
    if (offset === null || offset >= file.size) return;
    const start = Math.max(0, Math.floor((offset - RESUME_LEAD_BYTES) / TAIL_ALIGN) * TAIL_ALIGN);
    // The lead (time and bytes) plus as much as a head after the position.
    const leadBytes = d > 0 ? Math.ceil((file.size / d) * (sec - from)) : 0;
    const length = this.headBytesFor(file) + leadBytes + RESUME_LEAD_BYTES;
    const end = Math.min(file.size - 1, start + length - 1);
    const head = this.index.get(names.head)?.size ?? 0;
    if (end < head) return;
    const seg = await fetchSegment(
      (range, signal) => this.opts.open(file.ref, range, signal),
      { start, end },
      AbortSignal.timeout(FILL_TIMEOUT_MS),
    );
    if (!seg) throw new Error('could not read the resume position from the source');
    if (this.resumeWanted.get(file.ref) !== sec) return; // moved on while reading
    for (const name of [...this.index.keys()]) {
      if (name.startsWith(names.resume)) await this.remove(name);
    }
    await this.write(
      `${names.resume}${sec}-${start}`,
      new Uint8Array(await seg.data.arrayBuffer()),
    );
  }

  private async write(name: string, bytes: Uint8Array, evict = true): Promise<void> {
    if (bytes.byteLength > this.opts.maxBytes) return;
    const file = path.join(this.opts.dir, name);
    const part = `${file}.${process.pid}.part`;
    const budget = this.opts.budget;
    const reservation = budget?.reserve([part], Math.ceil(bytes.byteLength / 4096) * 4096, {
      evict,
      protect: [file],
    });
    if (budget && !reservation) return;
    try {
      // Don't replace a segment that a response is still reading.
      if (budget?.inUse(file)) return;
      await writeFile(part, bytes, { mode: 0o600 });
      if (budget?.inUse(file)) return;
      await rename(part, file);
      this.forget(name);
      this.index.set(name, { size: bytes.byteLength, usedAt: Date.now() });
      this.total += bytes.byteLength;
      this.fills++;
      budget?.touch(file);
    } finally {
      if (budget) {
        await rm(part, { force: true });
        reservation?.release();
      }
    }
    await this.evict(name);
  }

  /** Least recently used first, never the file just written. */
  private async evict(keep: string): Promise<void> {
    if (this.total <= this.opts.maxBytes) return;
    const byAge = [...this.index.entries()]
      .filter(([name]) => name !== keep && !this.opts.budget?.inUse(path.join(this.opts.dir, name)))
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
    const file = path.join(this.opts.dir, name);
    if (this.opts.budget) this.opts.budget.discard(file);
    else await rm(file, { force: true });
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
