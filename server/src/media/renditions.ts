import { createHash } from 'node:crypto';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { MediaItem, TvRendition } from '@orcflix/shared';
import { run } from './ffmpeg.js';

/**
 * TV versions of high-bitrate videos (DATA_DIR/renditions). A 60 Mbit/s GoPro clip (4K60 HEVC
 * or 2.7K60 H.264) can't cross the TV's Wi-Fi, however the server caches it: the player runs dry
 * every few seconds. Every video at or above `minBytesPerSec` gets a 1080p H.264 + stereo AAC
 * copy at most 10 Mbit/s (x264 `fast`, CRF 21, a keyframe every 2 s, moov at the front), made
 * in the background at the lowest CPU priority from the file's local copy (the media cache),
 * never from Drive. A finished one shows on the item as `tv` and plays from `/api/items/:id/tv`.
 */

/** Bump to make every rendition again after a change of the encoder settings. */
export const RENDITION_FORMAT = 1;
export const MAX_RATE = '10M';

export interface RenditionTarget {
  item: MediaItem;
  ref: string;
  version: string;
  size: number;
  durationSec?: number;
}

export interface RenditionOptions {
  dir: string;
  ffmpegPath: string;
  ffprobePath: string;
  /** RENDITION_MIN_MBIT in bytes/s; 0 or less = off. */
  minBytesPerSec: number;
  /** A local path of the file (the media cache's copy), or null while there is none. */
  localInput: (ref: string) => Promise<string | null>;
  /** Encodes wait while this is true (default: never). */
  isBusy?: () => boolean;
  pollMs?: number;
  /** x264 threads (default 12), run under `nice -n 19`. */
  threads?: number;
  nice?: boolean;
  /** Extra encoder arguments (tests: a faster preset). */
  preset?: string;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}

interface Done extends Omit<TvRendition, 'url'> {
  name: string;
}

const NAME = /^[\w-]+-[0-9a-f]{16}-f\d+(\.part)?\.(mp4|json)$/;
const sha16 = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

export class RenditionService {
  private readonly done = new Map<string, Done>();
  private readonly ready: Promise<void>;
  private targets = new Map<string, RenditionTarget>();
  private queue: string[] = [];
  private working: Promise<void> | null = null;
  private current: string | null = null;
  /** Renditions made / failed (tests, diagnostics). */
  made = 0;
  failures = 0;

  constructor(private readonly opts: RenditionOptions) {
    this.ready = opts.minBytesPerSec > 0 ? this.load() : Promise.resolve();
  }

  private log(m: string) {
    (this.opts.log ?? ((x: string) => console.log(x)))(m);
  }

  private warn(m: string) {
    (this.opts.warn ?? ((x: string) => console.warn(x)))(m);
  }

  private base(t: Pick<RenditionTarget, 'item' | 'version'>): string {
    return `${t.item.id}-${sha16(t.version)}-f${RENDITION_FORMAT}`;
  }

  private full(name: string) {
    return path.join(this.opts.dir, name);
  }

  private async load(): Promise<void> {
    try {
      await mkdir(this.opts.dir, { recursive: true });
      for (const name of await readdir(this.opts.dir)) {
        if (!name.endsWith('.json') || name.includes('.part')) continue;
        try {
          const meta = (await Bun.file(this.full(name)).json()) as Omit<Done, 'name'>;
          const base = name.slice(0, -'.json'.length);
          if (await Bun.file(this.full(`${base}.mp4`)).exists()) {
            this.done.set(base, { ...meta, name: `${base}.mp4` });
          }
        } catch {
          // A broken sidecar: the rendition is made again.
        }
      }
    } catch (err) {
      this.warn(`renditions: cannot read ${this.opts.dir}: ${(err as Error).message}`);
    }
  }

  /** Whether `t` should have a TV version (known duration, high bitrate). */
  wants(t: Pick<RenditionTarget, 'item' | 'size' | 'durationSec'>): boolean {
    const d = t.durationSec ?? t.item.durationSec ?? 0;
    return this.opts.minBytesPerSec > 0 && t.item.kind === 'video' && d > 0
      ? t.size / d >= this.opts.minBytesPerSec
      : false;
  }

  private tvOf(t: RenditionTarget, done: Done): TvRendition {
    return {
      url: `/api/items/${encodeURIComponent(t.item.id)}/tv?v=${sha16(t.version)}`,
      width: done.width,
      height: done.height,
      bitrateKbps: done.bitrateKbps,
    };
  }

  /** The finished rendition's file for an item at `version`, or null. */
  file(item: Pick<MediaItem, 'id'>, version: string): { path: string; name: string } | null {
    const done = this.done.get(`${item.id}-${sha16(version)}-f${RENDITION_FORMAT}`);
    return done ? { path: this.full(done.name), name: done.name } : null;
  }

  /**
   * After a scan: the library's videos. Sets `item.tv` where a rendition is ready, queues the
   * missing ones and deletes renditions of videos gone, changed or below the bitrate.
   */
  async sync(videos: RenditionTarget[]): Promise<void> {
    if (this.opts.minBytesPerSec <= 0) return;
    await this.ready;
    this.targets = new Map();
    for (const v of videos) if (this.wants(v)) this.targets.set(v.ref, v);
    const keep = new Set<string>();
    for (const t of this.targets.values()) {
      const base = this.base(t);
      keep.add(base);
      const done = this.done.get(base);
      if (done) t.item.tv = this.tvOf(t, done);
      else if (!this.queue.includes(t.ref) && this.current !== t.ref) this.queue.push(t.ref);
    }
    const current = this.current ? this.targets.get(this.current) : undefined;
    const making = current ? this.base(current) : null;
    for (const name of await readdir(this.opts.dir).catch(() => [] as string[])) {
      if (!NAME.test(name)) continue;
      const base = name.replace(/(\.part)?\.(mp4|json)$/, '');
      const part = name.includes('.part');
      if (keep.has(base) && (!part || base === making)) continue;
      if (!part) this.done.delete(base);
      await rm(this.full(name), { force: true });
    }
    this.queue = this.queue.filter((ref) => this.targets.has(ref));
    this.kick();
  }

  /** A local copy of `ref` is ready (the media cache): make its rendition next. */
  localReady(ref: string): void {
    const t = this.targets.get(ref);
    if (!t || this.done.has(this.base(t)) || this.current === ref) return;
    this.queue = [ref, ...this.queue.filter((r) => r !== ref)];
    this.kick();
  }

  async idle(): Promise<void> {
    await this.ready;
    while (this.working) await this.working;
  }

  private kick() {
    this.working ??= this.work().finally(() => {
      this.working = null;
    });
  }

  private async work(): Promise<void> {
    await this.ready;
    for (let ref = this.queue.shift(); ref; ref = this.queue.shift()) {
      const t = this.targets.get(ref);
      if (!t || this.done.has(this.base(t))) continue;
      // Only from a local copy: never a 60 Mbit/s read from Drive for this.
      const input = await this.opts.localInput(ref);
      if (!input || /^https?:/.test(input)) continue;
      while (this.opts.isBusy?.()) await Bun.sleep(this.opts.pollMs ?? 5_000);
      this.current = ref;
      try {
        await this.encode(t, input);
      } catch (err) {
        this.failures++;
        this.warn(`renditions: ${t.item.title}: ${(err as Error).message}`);
      } finally {
        this.current = null;
      }
    }
  }

  private async encode(t: RenditionTarget, input: string): Promise<void> {
    const base = this.base(t);
    const part = this.full(`${base}.part.mp4`);
    const out = this.full(`${base}.mp4`);
    const d = t.durationSec ?? t.item.durationSec ?? 0;
    const started = Date.now();
    this.log(`renditions: making the TV version of ${t.item.title} (${Math.round(d)} s)`);
    const ffmpeg = [
      this.opts.ffmpegPath,
      ...['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', input],
      ...['-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn', '-map_metadata', '-1'],
      // Within 1920x1080, aspect kept (4:3 GoPro footage: 1440x1080), even sizes.
      '-vf',
      'scale=w=min(1920\\,iw):h=min(1080\\,ih):force_original_aspect_ratio=decrease:' +
        'force_divisible_by=2:flags=bicubic,format=yuv420p',
      ...['-c:v', 'libx264', '-preset', this.opts.preset ?? 'fast', '-profile:v', 'high'],
      ...['-crf', '21', '-maxrate', MAX_RATE, '-bufsize', '20M'],
      ...['-force_key_frames', 'expr:gte(t,n_forced*2)'],
      ...['-c:a', 'aac', '-b:a', '160k', '-ac', '2'],
      ...['-movflags', '+faststart', '-threads', String(this.opts.threads ?? 12), '-f', 'mp4'],
      part,
    ];
    const cmd = this.opts.nice === false ? ffmpeg : ['nice', '-n', '19', ...ffmpeg];
    try {
      await run(cmd[0], cmd.slice(1), Math.max(600_000, d * 6_000));
      const probe = JSON.parse(
        await run(this.opts.ffprobePath, [
          ...['-v', 'error', '-select_streams', 'v:0'],
          ...['-show_entries', 'stream=width,height:format=bit_rate,duration', '-of', 'json'],
          part,
        ]),
      ) as { streams?: Array<{ width?: number; height?: number }>; format?: { bit_rate?: string } };
      const meta: Omit<Done, 'name'> = {
        width: probe.streams?.[0]?.width ?? 0,
        height: probe.streams?.[0]?.height ?? 0,
        bitrateKbps: Math.round(Number(probe.format?.bit_rate ?? 0) / 1000),
      };
      if (!meta.width || !meta.height) throw new Error('the rendition has no video');
      // Still wanted (not changed or removed while encoding)?
      if (this.targets.get(t.ref)?.version !== t.version) throw new Error('changed meanwhile');
      await rename(part, out);
      await writeFile(this.full(`${base}.json`), JSON.stringify(meta));
      const done = { ...meta, name: `${base}.mp4` };
      this.done.set(base, done);
      this.targets.get(t.ref)!.item.tv = this.tvOf(t, done);
      this.made++;
      const secs = (Date.now() - started) / 1000;
      this.log(
        `renditions: ${t.item.title}: ${meta.width}x${meta.height}, ${meta.bitrateKbps} kbit/s, ` +
          `made in ${secs.toFixed(0)} s (${d > 0 ? (d / secs).toFixed(1) : '?'}x realtime)`,
      );
    } catch (err) {
      await rm(part, { force: true });
      throw err;
    }
  }
}
