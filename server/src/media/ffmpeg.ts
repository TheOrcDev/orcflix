import type { PosterShape } from '@orcflix/shared';
import { redact } from '../drive/redact.js';
import { pinProcessInputs } from './cache-budget.js';

/**
 * Run a command with Bun.spawn and return its stdout. Rejects on a non-zero exit, a
 * missing binary or the timeout (the process is killed), with stderr in the message.
 * `timeoutMs` may be fractional; it is rounded up.
 */
export async function run(
  cmd: string,
  args: string[],
  timeoutMs = 60_000,
  signal?: AbortSignal,
): Promise<string> {
  const release = pinProcessInputs(args);
  try {
    return await runPinned(cmd, args, timeoutMs, signal);
  } finally {
    release();
  }
}

async function runPinned(
  cmd: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw new Error(`${cmd} aborted: cache size limit`);
  const proc = Bun.spawn([cmd, ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    // Bun.spawn wants whole milliseconds: a timeout from a fractional duration (a 128.4 s
    // clip's rendition gets 128.4 * 6000) threw before ffmpeg even started.
    timeout: Math.max(1, Math.ceil(timeoutMs)),
  });
  const abort = () => proc.kill('SIGKILL');
  signal?.addEventListener('abort', abort, { once: true });
  let stdout: string;
  let stderr: string;
  let code: number;
  try {
    [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
  } finally {
    signal?.removeEventListener('abort', abort);
  }
  if (code !== 0) {
    const why = proc.signalCode ? `killed by ${proc.signalCode}` : `exit ${code}`;
    // stderr can name the input URL (the loopback proxy's secret path): redact it.
    throw new Error(`${cmd} failed (${why}): ${redact(stderr.trim().slice(0, 500))}`);
  }
  return stdout;
}

/** Minimal promise concurrency limiter. */
export class Limiter {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly max: number) {}

  /** A job is running or waiting. */
  get busy(): boolean {
    return this.active > 0 || this.queue.length > 0;
  }

  async run<T>(job: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await job();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

export const POSTER_SIZES: Record<PosterShape, { width: number; height: number }> = {
  wide: { width: 640, height: 360 },
  tall: { width: 400, height: 600 },
};

export interface FfmpegTools {
  ffmpegPath: string;
  ffprobePath: string;
  limiter: Limiter;
}

/** Scale to cover the box, then center-crop to exactly WxH. */
function coverFilter(shape: PosterShape): string {
  const { width, height } = POSTER_SIZES[shape];
  return `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1`;
}

/**
 * Fit the whole image into the box over a blurred, darkened cover of itself: a tall movie
 * poster in a wide tile stays readable instead of losing its top and bottom.
 */
function fitFilter(shape: PosterShape): string {
  const { width: w, height: h } = POSTER_SIZES[shape];
  return (
    `split[a][b];` +
    `[a]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},` +
    `boxblur=20:2,eq=brightness=-0.12[bg];` +
    `[b]scale=${w}:${h}:force_original_aspect_ratio=decrease[fg];` +
    `[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1`
  );
}

async function ffmpeg(tools: FfmpegTools, args: string[]): Promise<void> {
  await run(tools.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', ...args], 60_000);
}

/**
 * Write a JPEG poster to `outFile`.
 * Video: seek to `at` (~10%) of the duration, then let the `thumbnail` filter pick the most
 * representative of the next ~24 frames (cheaply skips black/fade frames).
 * Photo: just scale and crop (or fit over a blurred fill, for poster images).
 */
export async function renderPoster(
  tools: FfmpegTools,
  opts: {
    input: string;
    outFile: string;
    kind: 'video' | 'photo';
    shape: PosterShape;
    durationSec?: number;
    /** Photos: 'cover' crops to the box (default), 'fit' keeps the whole image (posters). */
    fit?: 'cover' | 'fit';
    /** Video: where to grab, as a fraction of the duration (default GRAB_AT[0]). */
    at?: number;
  },
): Promise<void> {
  const vf = coverFilter(opts.shape);
  const out = ['-frames:v', '1', '-q:v', '3', '-f', 'image2', '-c:v', 'mjpeg', opts.outFile];
  await tools.limiter.run(async () => {
    if (opts.kind === 'photo') {
      const filter = opts.fit === 'fit' ? fitFilter(opts.shape) : vf;
      await ffmpeg(tools, ['-i', opts.input, '-vf', filter, ...out]);
      return;
    }
    const seek = opts.durationSec ? opts.durationSec * (opts.at ?? GRAB_AT[0]) : 0;
    try {
      await ffmpeg(tools, [
        '-ss',
        seek.toFixed(2),
        '-i',
        opts.input,
        '-an',
        '-sn',
        '-vf',
        `thumbnail=24,${vf}`,
        ...out,
      ]);
    } catch {
      // Very short or odd files: take the first frame instead.
      await ffmpeg(tools, ['-i', opts.input, '-an', '-sn', '-vf', vf, ...out]);
    }
  });
}

/**
 * Frame grab positions (fractions of the duration), tried in order while the grab comes
 * out blank. Part of the poster version (see posterVersion), so a change re-renders all.
 */
export const GRAB_AT = [0.1, 0.25, 0.5] as const;

/**
 * A JPEG that is (nearly) all black or one flat color: a fade, a black title card, a frame
 * the decoder could not fill. Judged on the 10th and 90th luma percentiles, so a few bright
 * pixels (a logo, subtitles) do not count.
 */
export async function isBlankImage(tools: FfmpegTools, file: string): Promise<boolean> {
  const out = await tools.limiter.run(() =>
    run(tools.ffmpegPath, [
      ...['-hide_banner', '-loglevel', 'error', '-i', file],
      ...['-vf', 'signalstats,metadata=print:file=-', '-f', 'null', '-'],
    ]),
  );
  const stat = (name: string) => Number(out.match(new RegExp(`signalstats\\.${name}=(\\d+)`))?.[1]);
  const low = stat('YLOW');
  const high = stat('YHIGH');
  if (!Number.isFinite(low) || !Number.isFinite(high)) return false;
  return high < 24 || high - low < 3;
}

/**
 * Byte offset of the last video keyframe at or before `sec` (where a player seeking there
 * starts reading), from ffprobe's packet list around it; null if none is found. ffprobe
 * reads only the index and the packets in the interval (through the loopback proxy on Drive).
 */
export async function keyframeOffset(
  ffprobePath: string,
  input: string,
  sec: number,
): Promise<number | null> {
  const from = Math.max(0, sec - 20);
  const out = await run(ffprobePath, [
    ...['-v', 'error', '-select_streams', 'v:0'],
    ...['-read_intervals', `${from.toFixed(3)}%${(sec + 0.5).toFixed(3)}`],
    ...['-show_entries', 'packet=pts_time,pos,flags', '-of', 'csv=p=0', input],
  ]);
  let best: number | null = null;
  for (const line of out.split('\n')) {
    const [pts, pos, flags] = line.trim().split(',');
    const t = Number(pts);
    const p = Number(pos);
    if (!flags?.includes('K') || !Number.isFinite(t) || !Number.isFinite(p) || p < 0) continue;
    if (t <= sec + 0.001) best = p;
  }
  return best;
}

/** How far past `sec` keyframeTime looks for one at or after `minSec`. */
export const KEYFRAME_SCAN_SEC = 30;

/**
 * Time of the video keyframe a remux asked to start at `sec` really starts at: the last one at
 * or before `sec`; with `minSec` (a forward seek must move forward), the first one at or after
 * `minSec` when that one is earlier. null if none is found in time. ffprobe seeks like ffmpeg
 * and is stopped as soon as the answer is known, so usually only one packet is read.
 */
export async function keyframeTime(
  ffprobePath: string,
  input: string,
  sec: number,
  minSec?: number,
  timeoutMs = 6_000,
): Promise<number | null> {
  const release = pinProcessInputs([input]);
  try {
    return await keyframeTimePinned(ffprobePath, input, sec, minSec, timeoutMs);
  } finally {
    release();
  }
}

async function keyframeTimePinned(
  ffprobePath: string,
  input: string,
  sec: number,
  minSec: number | undefined,
  timeoutMs: number,
): Promise<number | null> {
  if (!(sec > 0)) return 0;
  const min = minSec !== undefined && Number.isFinite(minSec) ? minSec : -Infinity;
  const proc = Bun.spawn(
    [
      ffprobePath,
      ...['-v', 'error', '-select_streams', 'v:0'],
      ...['-read_intervals', `${sec.toFixed(3)}%+${KEYFRAME_SCAN_SEC}`],
      ...['-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', input],
    ],
    { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' },
  );
  const timer = setTimeout(() => proc.kill('SIGKILL'), Math.max(1, Math.ceil(timeoutMs)));
  let found: number | null = null;
  try {
    const decoder = new TextDecoder();
    let rest = '';
    search: for await (const chunk of proc.stdout) {
      rest += decoder.decode(chunk, { stream: true });
      const lines = rest.split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) {
        const [pts, flags] = line.trim().split(',');
        const t = Number(pts);
        if (!flags?.includes('K') || pts === '' || !Number.isFinite(t)) continue;
        if (t >= min) {
          found = t;
          break search;
        }
      }
    }
  } catch {
    found = null;
  } finally {
    clearTimeout(timer);
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
  }
  return found;
}
