import type { ByteRange } from './range.js';
import type { RangeOpener } from './remote-range.js';

export interface ReadAheadOptions {
  /** Bytes per upstream request (default 16 MiB). */
  chunkBytes?: number;
  /** Bytes read ahead and held in memory per stream at most (default 48 MiB). */
  maxBufferedBytes?: number;
  /** A piece that sends nothing for this long is asked for again (default 8 s). */
  stallMs?: number;
  /**
   * The player has waited this long for the piece at the front (the only bytes it can take
   * next) while it trickles in: its rest is asked for again on a new connection (default 1.5 s).
   */
  slowMs?: number;
  /** Second connections open at once across all streams (default 4). */
  maxExtraConnections?: number;
  /** Something else needs Drive now (posters): no second connection meanwhile. */
  isBusy?: () => boolean;
}

// Measured against Drive (each request waits ~0.5 s for its first byte): 8 MiB pieces gave
// 11-13 MB/s on two connections, 16 MiB pieces 17.6-19 MB/s.
export const READAHEAD_CHUNK_BYTES = 16 << 20;
export const READAHEAD_MAX_BUFFERED = 48 << 20;
const STALL_MS = 8_000;
const SLOW_MS = 1_500;
/** Times a slow front piece is asked for again. */
const SLOW_RETRIES = 4;
/** Times a stalled piece is asked for again before the stream fails. */
const STALL_RETRIES = 2;
const MAX_EXTRA_CONNECTIONS = 4;

/** `p`, or 'stall' when it takes longer than `ms` or `kick` settles first. */
async function orStall<T>(
  p: Promise<T>,
  ms: number,
  kick?: Promise<'kick'>,
): Promise<T | 'stall' | 'kick'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'stall'>((r) => (timer = setTimeout(() => r('stall'), ms)));
  try {
    return await Promise.race(kick ? [p, timeout, kick] : [p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

interface Chunk {
  range: ByteRange;
  parts: Uint8Array[];
  done: boolean;
  error: unknown;
  /** Ask for the rest of this piece again now (it is too slow). */
  kick: () => void;
}

/**
 * Reads a high-bitrate video from Drive on two connections. One Drive connection sometimes
 * runs at under 5 MB/s for seconds (measured: 4.8 to 21 MB/s), less than a 60 Mbit/s GoPro
 * clip plays (7.5 MB/s). The range is read in `chunkBytes` pieces, the next piece on a
 * second connection while the current one streams, and sent in order. Bounded: at most two
 * upstream requests per stream, at most `maxBufferedBytes` held per stream (reading pauses
 * until the player takes more), at most `maxExtraConnections` second connections across all
 * streams and none while posters render; cancelling the stream (player gone or seeking)
 * aborts both requests. A Drive connection that stops sending without closing (seen: minutes)
 * would freeze the play: a piece that sends nothing for `stallMs` is asked for again from
 * its first missing byte, up to twice. Pieces arrive out of order on two connections, and
 * one connection can be much slower than the other: the front piece (the only bytes the
 * player can take next) is never held back by the memory cap, and when the player has
 * waited `slowMs` for it, its rest is asked for again on a new connection (up to 4 times).
 */
export class ReadAhead {
  private extra = 0;
  /** Second connections opened / stalled pieces asked for again (tests, diagnostics). */
  extraOpened = 0;
  stallRetries = 0;

  constructor(private readonly opts: ReadAheadOptions = {}) {}

  get chunkBytes(): number {
    return this.opts.chunkBytes ?? READAHEAD_CHUNK_BYTES;
  }

  /** Worth it for a range longer than one chunk. */
  applies(range: ByteRange): boolean {
    return range.end - range.start + 1 > this.chunkBytes;
  }

  /** The first request's range: one chunk. */
  firstRange(range: ByteRange): ByteRange {
    return { start: range.start, end: Math.min(range.end, range.start + this.chunkBytes - 1) };
  }

  /**
   * The first piece's response (the route needs its status), asked for again if Drive does
   * not answer within `stallMs`, up to twice. Aborting `ctrl` aborts it.
   */
  async openFirst(
    open: RangeOpener,
    range: ByteRange,
    ctrl: AbortController,
  ): Promise<Response | null> {
    const first = this.firstRange(range);
    for (let attempt = 0; ; attempt++) {
      const req = new AbortController();
      const onAbort = () => req.abort();
      ctrl.signal.addEventListener('abort', onAbort, { once: true });
      const pending = open(first, req.signal);
      const res = await orStall(pending, this.opts.stallMs ?? STALL_MS);
      if (res !== 'stall' && res !== 'kick') return res; // aborted with the stream from now on
      ctrl.signal.removeEventListener('abort', onAbort);
      req.abort();
      pending.catch(() => {});
      if (attempt >= STALL_RETRIES) throw new Error('Drive did not answer');
      this.stallRetries++;
    }
  }

  private tryExtra(): boolean {
    if (this.extra >= (this.opts.maxExtraConnections ?? MAX_EXTRA_CONNECTIONS)) return false;
    if (this.opts.isBusy?.()) return false;
    this.extra++;
    this.extraOpened++;
    return true;
  }

  /**
   * The bytes of `range`, `first` being the (already sent) request for firstRange(range).
   * `ctrl` aborts every upstream request; it is aborted when the stream is cancelled.
   */
  body(
    open: RangeOpener,
    range: ByteRange,
    first: Promise<Response | null>,
    ctrl: AbortController,
  ): ReadableStream<Uint8Array> {
    const chunkBytes = this.chunkBytes;
    const maxBuffered = this.opts.maxBufferedBytes ?? READAHEAD_MAX_BUFFERED;
    const chunks: Chunk[] = [];
    let next = range.start;
    let buffered = 0;
    let wake = () => {};
    let changed = new Promise<void>((r) => (wake = r));
    const notify = () => {
      wake();
      changed = new Promise<void>((r) => (wake = r));
    };
    ctrl.signal.addEventListener('abort', notify, { once: true });

    const stallMs = this.opts.stallMs ?? STALL_MS;
    const slowMs = this.opts.slowMs ?? SLOW_MS;
    const pump = async (c: Chunk, res: Promise<Response | null> | null, extra: boolean) => {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      // Per-request abort, so a stalled request can be dropped without ending the stream.
      let req = new AbortController();
      const onAbort = () => req.abort();
      ctrl.signal.addEventListener('abort', onAbort, { once: true });
      let got = 0;
      let retries = 0;
      let slowRetries = 0;
      // A kick (from the player waiting on this piece) ends the current wait like a stall.
      let kicked: () => void = () => {};
      let kick = new Promise<'kick'>((r) => (kicked = () => r('kick')));
      c.kick = () => {
        if (slowRetries >= SLOW_RETRIES) return;
        slowRetries++;
        kicked();
      };
      const again = (from: number) => {
        req.abort();
        req = new AbortController();
        kick = new Promise<'kick'>((r) => (kicked = () => r('kick')));
        return open({ start: from, end: c.range.end }, req.signal);
      };
      try {
        // Each piece's own request (so asking again can drop it); the first one comes opened.
        let pending: Promise<Response | null> = res ?? open(c.range, req.signal);
        for (;;) {
          const from = c.range.start + got;
          const answer = await orStall(pending, stallMs, kick);
          if (answer === 'stall' || answer === 'kick') {
            pending.catch(() => {});
            if (answer === 'stall' && ++retries > STALL_RETRIES) {
              throw new Error('read-ahead chunk stalled');
            }
            this.stallRetries++;
            pending = again(from);
            continue;
          }
          const up = answer;
          const cr = up?.headers.get('content-range') ?? '';
          if (!up?.body || up.status !== 206 || !cr.startsWith(`bytes ${from}-`)) {
            await up?.body?.cancel().catch(() => {});
            throw new Error(`upstream answered ${up?.status ?? 'nothing'} for a read-ahead chunk`);
          }
          reader = up.body.getReader();
          let stalled: false | 'stall' | 'kick' = false;
          for (;;) {
            // The front piece always reads: the player can take nothing else (at most one
            // piece over the cap); the others wait for room.
            while (buffered >= maxBuffered && chunks[0] !== c && !ctrl.signal.aborted) {
              await changed;
            }
            if (ctrl.signal.aborted) throw new Error('aborted');
            const read = await orStall(reader.read(), stallMs, kick);
            if (read === 'stall' || read === 'kick') {
              stalled = read;
              break;
            }
            if (read.done) break;
            c.parts.push(read.value);
            got += read.value.byteLength;
            buffered += read.value.byteLength;
            notify();
          }
          // All bytes are here and only the end of the response is missing: done.
          if (!stalled || got === c.range.end - c.range.start + 1) break;
          if (stalled === 'stall' && ++retries > STALL_RETRIES) {
            throw new Error('read-ahead chunk stalled');
          }
          // Drop the silent or slow request and ask for the rest of the piece again.
          reader.cancel().catch(() => {});
          this.stallRetries++;
          pending = again(c.range.start + got);
        }
        if (got !== c.range.end - c.range.start + 1) throw new Error('read-ahead chunk cut short');
        c.done = true;
      } catch (err) {
        c.error = err;
        req.abort();
        reader?.cancel().catch(() => {});
      } finally {
        ctrl.signal.removeEventListener('abort', onAbort);
        if (extra) this.extra--;
        notify();
        // Keep reading ahead without waiting for the player to ask (up to the cap).
        maybeStart();
      }
    };

    const start = (res: Promise<Response | null> | null, extra: boolean) => {
      const c: Chunk = {
        range: { start: next, end: Math.min(range.end, next + chunkBytes - 1) },
        parts: [],
        done: false,
        error: null,
        kick: () => {},
      };
      next = c.range.end + 1;
      chunks.push(c);
      void pump(c, res, extra);
    };

    // The next chunk starts when only one is reading and memory allows: alone on the
    // connection once the current one is finished, else as the second connection.
    const maybeStart = () => {
      if (ctrl.signal.aborted || next > range.end || buffered >= maxBuffered) return;
      const reading = chunks.filter((c) => !c.done && !c.error).length;
      if (reading === 0) start(null, false);
      else if (reading === 1 && this.tryExtra()) start(null, true);
    };

    // Both connections start at once: behind a cached head the player only pulls these bytes
    // once it has used the head up, which is too late to get ahead of a slow Drive spell.
    start(first, false);
    maybeStart();
    return new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          for (;;) {
            maybeStart();
            const c = chunks[0];
            if (!c) return controller.close();
            const part = c.parts.shift();
            if (part) {
              buffered -= part.byteLength;
              notify();
              return controller.enqueue(part);
            }
            if (c.error) {
              ctrl.abort();
              return controller.error(c.error);
            }
            if (c.done) {
              chunks.shift();
              continue;
            }
            // Waiting on the front piece: if nothing comes for slowMs, ask for its rest again.
            if ((await orStall(changed, slowMs)) === 'stall' && chunks[0] === c) {
              if (!c.parts.length && !c.done && !c.error) c.kick();
            }
          }
        },
        cancel() {
          ctrl.abort();
        },
      },
      { highWaterMark: 0 },
    );
  }
}
