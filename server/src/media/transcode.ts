import { redact } from '../drive/redact.js';
import { pinProcessInputs } from './cache-budget.js';
import type { StreamContainer } from '@orcflix/shared';

/**
 * Live CPU transcode (no GPU assumed) for files the TV cannot play directly:
 * ffmpeg -> H.264 (veryfast) + AAC in fragmented MP4 on stdout -> HTTP response body.
 * A remux (video copied, audio to AAC) uses the same path for files whose video plays.
 * Seeking = a new request with ?start=<sec>; the old one is cancelled and its ffmpeg killed.
 */

/** Counting semaphore with a bounded wait; slots are released exactly once. */
export class Slots {
  private used = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(readonly max: number) {}

  get active(): number {
    return this.used;
  }

  /** A release function, or null if no slot frees up within `waitMs`. */
  async acquire(waitMs: number): Promise<(() => void) | null> {
    if (this.used >= this.max) {
      const granted = await new Promise<boolean>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          resolve(true);
        };
        const timer = setTimeout(() => {
          const i = this.waiters.indexOf(wake);
          if (i >= 0) this.waiters.splice(i, 1);
          resolve(false);
        }, waitMs);
        this.waiters.push(wake);
      });
      if (!granted) return null;
    } else {
      this.used++;
    }
    // A woken waiter inherits the releasing job's slot (used stays the same).
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) next();
      else this.used--;
    };
  }
}

export interface TranscodeOptions {
  ffmpegPath: string;
  /** Max concurrent transcodes (TRANSCODE_CONCURRENCY, default 2). */
  concurrency: number;
  /** How long a request waits for a free slot before 503 (covers a seek's restart). */
  queueWaitMs?: number;
}

export type TranscodeResult =
  { ok: true; body: ReadableStream<Uint8Array> } | { ok: false; status: 500 | 503; error: string };

/**
 * How the video stream is produced: `encode` = H.264 (libx264), `copy` = the file's own
 * H.264/HEVC stream as is (a remux: only the audio is converted, far less CPU).
 */
export type VideoMode = 'encode' | 'copy';

/** Content-Type of a stream in each container. */
export const CONTAINER_TYPES: Record<StreamContainer, string> = {
  mp4: 'video/mp4',
  ts: 'video/mp2t',
};

/** Video codecs (ffprobe names) that can be copied into the fragmented MP4 as they are. */
export const COPYABLE_VIDEO = new Set(['h264', 'hevc']);

/**
 * A remux seeks to `start + COPY_SEEK_NUDGE_SEC`. A copied video can only start at a keyframe,
 * and ffmpeg seeks 0.13 s before the asked time when the video has B-frames: asked for a
 * keyframe's exact time (what GET /items/:id/remux-start returns), it would land on the
 * keyframe before it, a whole GOP early. The nudge keeps it on the keyframe asked for.
 */
export const COPY_SEEK_NUDGE_SEC = 0.25;

/** The input-side seek: accurate for an encode, keyframe-aligned for a remux (see below). */
function seekArgs(startSec: number, copy: boolean): string[] {
  if (!(startSec > 0)) return [];
  if (!copy) return ['-ss', startSec.toFixed(3)];
  // A remux starts at the keyframe at or before the seek point, audio included
  // (-noaccurate_seek): both tracks begin together at the stream's time 0. Without it the
  // audio was cut at `start` while the video began up to a GOP (~10 s) earlier, and the MP4
  // muxer filled the gap by stretching the first AAC frame over it; LG TVs then played the
  // sound with a black picture.
  return ['-ss', (startSec + COPY_SEEK_NUDGE_SEC).toFixed(3), '-noaccurate_seek'];
}

/** What a stream holds: the video encoded or copied (its codec), in which container. */
export interface StreamOptions {
  mode: VideoMode;
  codec?: string;
  container?: StreamContainer;
}

/** The muxer arguments, last on the command line (output to stdout). */
function containerArgs(container: StreamContainer): string[] {
  if (container === 'ts') {
    // Timestamps from 0, like the MP4: the player adds the stream's start itself.
    return ['-muxdelay', '0', '-muxpreload', '0', '-f', 'mpegts', 'pipe:1'];
  }
  return [
    // Fragmented MP4 that can be played while it is written, from a pipe.
    '-movflags',
    'frag_keyframe+empty_moov+default_base_moof',
    // GoPro files carry a timecode the muxer would turn into a `tmcd` track (-dn misses it).
    '-write_tmcd',
    '0',
    '-f',
    'mp4',
    'pipe:1',
  ];
}

/** ffmpeg arguments for a stream (video encoded or copied, AAC audio) from `startSec`. */
export function transcodeArgs(
  input: string,
  startSec: number,
  video: StreamOptions = { mode: 'encode' },
): string[] {
  const copy = video.mode === 'copy';
  const container = video.container ?? 'mp4';
  const videoArgs = copy
    ? [
        '-c:v',
        'copy',
        // HEVC in MP4: the 'hvc1' tag is what Safari/webOS/Chromium accept ('hev1' is not).
        ...(video.codec === 'hevc' && container === 'mp4' ? ['-tag:v', 'hvc1'] : []),
        // A copy starts at the keyframe at or before `start`: make that time 0 of the stream.
        '-avoid_negative_ts',
        'make_zero',
      ]
    : [
        // Video: H.264 High@4.1 8-bit, at most 1080p, a keyframe (and so a fragment) every 2 s.
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '21',
        '-maxrate',
        '12M',
        '-bufsize',
        '24M',
        '-pix_fmt',
        'yuv420p',
        '-profile:v',
        'high',
        '-level:v',
        '4.1',
        '-vf',
        "scale=w='min(1920,iw)':h='min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
        '-force_key_frames',
        'expr:gte(t,n_forced*2)',
      ];
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    ...seekArgs(startSec, copy),
    // Remote input (Drive, through the loopback proxy): ride out dropped connections.
    ...(/^https?:\/\//.test(input)
      ? ['-reconnect', '1', '-reconnect_on_network_error', '1', '-reconnect_delay_max', '5']
      : []),
    '-i',
    input,
    '-map',
    '0:v:0',
    '-map',
    '0:a:0?',
    '-sn',
    '-dn',
    // Strip MKV chapters so the MP4 muxer does not emit a bin_data text track that can
    // confuse strict TV hardware decoders.
    '-map_chapters',
    '-1',
    ...videoArgs,
    // Audio: stereo AAC (also what a remux is for: AC3/EAC3/DTS/TrueHD/Vorbis the player lacks).
    '-c:a',
    'aac',
    '-b:a',
    '160k',
    '-ac',
    '2',
    ...containerArgs(container),
  ];
}

export class Transcoder {
  readonly slots: Slots;
  /** Live ffmpeg processes (for tests/diagnostics). */
  readonly running = new Set<Bun.Subprocess>();
  private readonly activeByKey = new Map<string, () => void>();
  private readonly queueWaitMs: number;

  constructor(private readonly opts: TranscodeOptions) {
    this.slots = new Slots(Math.max(1, opts.concurrency));
    this.queueWaitMs = opts.queueWaitMs ?? 5_000;
  }

  /**
   * Start ffmpeg and wait for its first bytes, so a broken input becomes a 500 instead of
   * an empty 200. The returned body kills ffmpeg when it is cancelled (client disconnect)
   * or when `signal` aborts; the slot is freed as soon as ffmpeg is told to stop.
   */
  async start(
    input: string,
    startSec: number,
    signal?: AbortSignal,
    video?: StreamOptions,
    key?: string,
  ): Promise<TranscodeResult> {
    const release = pinProcessInputs([input]);
    let launched = false;
    try {
      const result = await this.startPinned(input, startSec, signal, video, key, (proc) => {
        launched = true;
        void proc.exited.then(release, release);
      });
      return result;
    } finally {
      if (!launched) release();
    }
  }

  private async startPinned(
    input: string,
    startSec: number,
    signal?: AbortSignal,
    video?: StreamOptions,
    key?: string,
    launched?: (proc: Bun.Subprocess) => void,
  ): Promise<TranscodeResult> {
    if (signal?.aborted) return { ok: false, status: 503, error: 'request aborted' };
    // A seek from the same client on the same item supersedes its previous stream immediately,
    // freeing its slot and killing ffmpeg without waiting for the old TCP socket to tear down.
    if (key) this.activeByKey.get(key)?.();
    const release = await this.slots.acquire(this.queueWaitMs);
    if (!release) return { ok: false, status: 503, error: 'too many transcodes running' };

    const proc = Bun.spawn([this.opts.ffmpegPath, ...transcodeArgs(input, startSec, video)], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    this.running.add(proc);
    launched?.(proc);
    let stderr = '';
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of proc.stderr) stderr = (stderr + decoder.decode(chunk)).slice(-2000);
    })().catch(() => {});

    let stopped = false;
    let preempted = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (key && this.activeByKey.get(key) === preempt) this.activeByKey.delete(key);
      signal?.removeEventListener('abort', stop);
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
      release();
    };
    const preempt = () => {
      preempted = true;
      stop();
    };
    if (key) this.activeByKey.set(key, preempt);
    signal?.addEventListener('abort', stop, { once: true });
    void proc.exited.then(() => {
      this.running.delete(proc);
      stop();
    });

    const reader = proc.stdout.getReader();
    let first: Uint8Array | undefined;
    try {
      const r = await reader.read();
      first = r.done ? undefined : r.value;
    } catch {
      first = undefined;
    }
    if (!first) {
      const code = await proc.exited;
      stop();
      if (signal?.aborted || preempted) {
        return {
          ok: false,
          status: 503,
          error: preempted ? 'request superseded' : 'request aborted',
        };
      }
      return {
        ok: false,
        status: 500,
        error: `transcode failed (exit ${code}): ${redact(stderr.trim().slice(-300))}`,
      };
    }

    let pending: Uint8Array | undefined = first;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (pending) {
          controller.enqueue(pending);
          pending = undefined;
          return;
        }
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            stop();
          } else {
            controller.enqueue(value);
          }
        } catch (err) {
          stop();
          controller.error(err);
        }
      },
      cancel() {
        stop();
        reader.cancel().catch(() => {});
      },
    });
    return { ok: true, body };
  }

  /** Kill every running transcode (server shutdown, tests). */
  killAll(): void {
    this.activeByKey.clear();
    for (const proc of this.running) proc.kill('SIGKILL');
  }
}
