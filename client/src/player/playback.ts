import type { MediaItem } from '@orcflix/shared';
import type { OrcflixApi } from '../data/api';
import {
  browserCanPlay,
  directFailedBefore,
  playbackPlan,
  rememberDirectFailed,
  type CanPlayType,
  type PlaybackMode,
} from './capabilities';
import { countFrames, noFramesShown, type FrameCounts } from './frames';

export const SAVE_EVERY_MS = 10_000;
// Seeks are applied once the presses stop. File modes seek in place (fast); remux/transcode
// streams restart ffmpeg and re-init the TV's hardware video decoder, so they wait longer
// and enforce a cooldown + clean <video> teardown between reloads to avoid wedging LG NetCast.
export const SEEK_COMMIT_MS = 500;
export const STREAM_SEEK_COMMIT_MS = 1200;
export const STREAM_RELOAD_COOLDOWN_MS = 1500;
export const STREAM_TEARDOWN_MS = 150;
export const NO_VIDEO_FRAME_MS = 1500;
// A remux that has played this far (its own clock) with every frame counter still at 0 shows no
// picture: it falls back to a transcode (see watchVideoFrame).
export const NO_FRAMES_AFTER_SEC = 1.5;
// How long a remux waits for the server to say which keyframe it starts at (see snapRemux).
export const REMUX_START_TIMEOUT_MS = 7000;
// A session that never got this far does not create a Continue Watching entry.
const MIN_SAVE_SEC = 1;
// A source that shows no frame by then counts as failed and the next one in the plan is tried
// (an LG TV given a file it can't open often just sits there: no error event, no frame).
export const START_TIMEOUT_MS: Record<PlaybackMode, number> = {
  tv: 12_000,
  direct: 12_000,
  // ffmpeg may wait up to 5 s for a slot, then reads the start of the file from Drive.
  remux: 25_000,
  transcode: 30_000,
};
// A player that can't seek a direct stream (the LG TV's, when the response has no length)
// drops the seek and plays on where it was. Seen within this long after a seek, that counts as
// a refused seek, and playback moves to the next source in the plan (remux or transcode),
// starting at the target.
export const SEEK_CHECK_MS = 8000;

export type PlaybackApi = Pick<OrcflixApi, 'streamUrl' | 'transcodeUrl' | 'saveProgress'> &
  Partial<Pick<OrcflixApi, 'tvUrl' | 'remuxStart'>>;

// Sources that are files with a length: played from 0 and seeked with currentTime.
export const isFileMode = (mode: PlaybackMode) => mode === 'direct' || mode === 'tv';

export interface PlaybackSource {
  mode: PlaybackMode;
  url: string;
  // Real file position of the stream's time 0: the transcode `start` (whole seconds; a remux's
  // to the millisecond, the keyframe it starts at), 0 for direct play.
  offset: number;
}

// Direct play is the file with range requests and native seeking; a remux or transcode is a
// live stream that starts at `startSec` and seeks by loading a new one. Without a mode, the
// server's choice (`item.playback`).
export function playbackSource(
  item: MediaItem,
  startSec: number,
  api: PlaybackApi,
  mode: PlaybackMode = item.playback === 'transcode' ? 'transcode' : 'direct',
): PlaybackSource {
  if (mode === 'direct') return { mode, url: api.streamUrl(item), offset: 0 };
  if (mode === 'tv') return { mode, url: api.tvUrl?.(item) ?? item.tv?.url ?? '', offset: 0 };
  const start = Math.max(0, startSec);
  const offset = mode === 'remux' ? Math.round(start * 1000) / 1000 : Math.floor(start);
  return { mode, url: api.transcodeUrl(item, offset, mode === 'remux'), offset };
}

// What each way of playing is called on the error screen.
export const MODE_LABELS: Record<PlaybackMode, string> = {
  tv: 'TV version (1080p)',
  direct: 'Original file',
  remux: 'Original video, converted sound',
  transcode: 'Fully converted video',
};

export interface PlaybackFailure {
  mode: PlaybackMode;
  reason: string;
}

export interface PlayerState {
  // Absolute seconds in the file; while a seek is pending, its target.
  position: number;
  duration: number;
  paused: boolean;
  buffering: boolean;
  seeking: boolean;
  error: string | null;
  // File second at which the current stream starts (transcodes); 0 for direct play.
  offset: number;
  mode: PlaybackMode;
  // Sources that failed so far, in the order tried (the error screen lists them).
  failures: PlaybackFailure[];
}

const ERRORS: Record<number, string> = {
  1: 'Playback was stopped.',
  2: 'A network error stopped the video.',
  3: 'The video could not be decoded.',
  4: 'The video could not be loaded.',
};

interface Options {
  item: MediaItem;
  startSec: number;
  api: PlaybackApi;
  // This player's codec check (default: a <video>'s canPlayType).
  canPlay?: CanPlayType | null;
}

// play() rejections that are not about the media: blocked autoplay, a newer load or pause.
const HARMLESS_PLAY_ERRORS = new Set(['NotAllowedError', 'AbortError']);

// Drives one <video> for one item: picks the source, keeps the timeline in file seconds
// (transcodes restart at 0), batches seeks, and saves progress every 10 s, on pause and on close.
export class PlaybackController {
  private video: HTMLVideoElement | null = null;
  private source: PlaybackSource;
  private pendingStart: number;
  private seekTarget: number | null = null;
  private seekTimer: ReturnType<typeof setTimeout> | undefined;
  // The last direct seek, watched for a refusal (see SEEK_CHECK_MS).
  private seekCheck: { from: number; target: number; until: number } | null = null;
  private saveTimer: ReturnType<typeof setInterval> | undefined;
  private switching = false;
  private lastSaved: number | null = null;
  private closed = false;
  private ended = false;
  private listeners = new Set<() => void>();
  private state: PlayerState;
  private onEnded: (() => void) | null = null;
  // The modes to try, in order; `step` is the current one.
  private readonly plan: PlaybackMode[];
  private step = 0;
  // Fires when the current source showed no frame in time (see START_TIMEOUT_MS).
  private startTimer: ReturnType<typeof setTimeout> | undefined;
  // Brief pause after tearing down <video> before assigning a new stream src.
  private loadTimer: ReturnType<typeof setTimeout> | undefined;
  private videoFrameTimer: ReturnType<typeof setTimeout> | undefined;
  private frames: { read(): FrameCounts; stop(): void } | null = null;
  // Each load() takes a new number; a load still waiting (teardown, remux start) whose number
  // is no longer the latest gives up.
  private loadToken = 0;
  private lastStreamLoadAt = -Infinity;
  private started = false;
  // A playing file's connection dropped and it was loaded again (see fail): whatever fails
  // after that is the server or the network, not a file this device can't play.
  private reloadedAfterDrop = false;

  constructor(private options: Options) {
    const { item, startSec, api } = options;
    const canPlay = options.canPlay === undefined ? browserCanPlay() : options.canPlay;
    const plan: PlaybackMode[] = item.kind === 'video' ? playbackPlan(item, canPlay) : ['direct'];
    // This device couldn't play the file last time, but a fallback could: leave the file out.
    const skip = plan.length > 1 && plan.includes('direct') && directFailedBefore(item.id);
    this.plan = skip ? plan.filter((mode) => mode !== 'direct') : plan;
    this.source = playbackSource(item, startSec, api, this.plan[0]);
    this.pendingStart = isFileMode(this.source.mode) ? Math.max(0, startSec) : 0;
    this.state = {
      position: Math.max(0, startSec),
      duration: item.durationSec ?? 0,
      paused: true,
      buffering: true,
      seeking: false,
      error: null,
      offset: this.source.offset,
      mode: this.source.mode,
      failures: [],
    };
  }

  get mode(): PlaybackMode {
    return this.source.mode;
  }

  // The modes this player will try, in order (for tests and diagnostics).
  get modes(): readonly PlaybackMode[] {
    return this.plan;
  }

  get url(): string {
    return this.source.url;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = () => this.state;

  // Called when the video plays to its end (after the final save starts).
  whenEnded(handler: () => void): () => void {
    this.onEnded = handler;
    return () => {
      if (this.onEnded === handler) this.onEnded = null;
    };
  }

  attach(video: HTMLVideoElement): () => void {
    this.video = video;
    const frames = countFrames(video);
    this.frames = frames;
    const on = (type: string, handler: () => void) => {
      video.addEventListener(type, handler);
      return () => video.removeEventListener(type, handler);
    };
    const off = [
      on('loadedmetadata', () => {
        if (this.pendingStart > 0) video.currentTime = this.pendingStart;
        this.pendingStart = 0;
        this.watchVideoFrame(video);
        this.sync();
      }),
      on('durationchange', () => this.sync()),
      on('timeupdate', () => {
        this.checkSeek();
        this.watchVideoFrame(video);
        this.sync();
      }),
      on('play', () => this.sync({ paused: false })),
      // A frame is here: this source works (the start watchdog stops).
      on('loadeddata', () => {
        this.markStarted();
        this.watchVideoFrame(video);
      }),
      on('playing', () => {
        this.switching = false;
        this.markStarted();
        this.watchVideoFrame(video);
        this.sync({ paused: false, buffering: false });
      }),
      on('pause', () => {
        this.sync({ paused: true });
        if (!this.switching && !video.ended) void this.save();
      }),
      on('loadstart', () => this.sync({ buffering: true })),
      on('waiting', () => this.sync({ buffering: true })),
      on('seeking', () => this.sync({ buffering: true })),
      on('seeked', () => {
        this.checkSeek();
        this.sync({ buffering: false });
      }),
      on('canplay', () => this.sync({ buffering: false })),
      on('ended', () => {
        this.ended = true;
        void this.save(this.state.duration);
        this.onEnded?.();
      }),
      on('error', () => {
        if (this.closed || !video.getAttribute('src')) return;
        const code = video.error?.code ?? 0;
        this.fail(ERRORS[code] ?? 'The video could not be played.', code);
      }),
    ];
    this.load(video);
    this.saveTimer = setInterval(() => {
      if (!video.paused && !this.state.error) void this.save();
    }, SAVE_EVERY_MS);
    return () => {
      off.forEach((stop) => stop());
      clearInterval(this.saveTimer);
      clearTimeout(this.startTimer);
      clearTimeout(this.loadTimer);
      clearTimeout(this.videoFrameTimer);
      this.videoFrameTimer = undefined;
      frames.stop();
      if (this.frames === frames) this.frames = null;
      if (this.video === video) this.video = null;
    };
  }

  // Try again from the first source, where playback stopped (the error screen's Try again).
  retry() {
    const video = this.video;
    if (!video || this.closed) return;
    const at = this.state.position;
    this.step = 0;
    this.switchTo(this.plan[0], at, { error: null, failures: [] });
  }

  togglePlay() {
    if (!this.video || this.state.error) return;
    if (this.video.paused) this.playVideo();
    else this.video.pause();
  }

  play() {
    if (this.video?.paused && !this.state.error) this.playVideo();
  }

  pause() {
    if (this.video && !this.video.paused) this.video.pause();
  }

  pauseAndSave() {
    if (!this.video || this.closed || this.video.ended) return;
    this.pause();
    this.sync();
    // The app can be suspended before the queued media pause event runs.
    void this.save();
  }

  seekBy(deltaSec: number) {
    if (this.state.error) return;
    this.seekTo((this.seekTarget ?? this.position()) + deltaSec);
  }

  seekTo(sec: number) {
    if (!this.video || this.state.error) return;
    const max = this.state.duration > 0 ? Math.max(0, this.state.duration - 1) : Infinity;
    this.seekTarget = Math.min(Math.max(0, sec), max);
    this.seekCheck = null;
    clearTimeout(this.seekTimer);
    const delay = isFileMode(this.source.mode) ? SEEK_COMMIT_MS : STREAM_SEEK_COMMIT_MS;
    this.seekTimer = setTimeout(() => this.commitSeek(), delay);
    this.sync();
  }

  // Stops playback and saves where it stopped. The returned promise settles once saved.
  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    clearTimeout(this.seekTimer);
    clearInterval(this.saveTimer);
    clearTimeout(this.startTimer);
    clearTimeout(this.loadTimer);
    clearTimeout(this.videoFrameTimer);
    this.videoFrameTimer = undefined;
    const position = this.ended ? this.state.duration : (this.seekTarget ?? this.position());
    const saved = this.save(position);
    const video = this.video;
    if (video) {
      this.switching = true;
      video.pause();
      // Dropping the source ends the request, which also stops the server's ffmpeg.
      video.removeAttribute('src');
      video.load();
    }
    return saved;
  }

  private position(): number {
    const video = this.video;
    if (!video) return this.state.position;
    if (this.pendingStart > 0) return this.pendingStart;
    return this.source.offset + (video.currentTime || 0);
  }

  private commitSeek() {
    const video = this.video;
    const target = this.seekTarget;
    if (!video || target === null) return;
    this.seekTarget = null;
    if (isFileMode(this.source.mode)) {
      if (this.pendingStart > 0) this.pendingStart = target;
      else {
        const from = video.currentTime || 0;
        video.currentTime = target;
        this.seekCheck = { from, target, until: Date.now() + SEEK_CHECK_MS };
      }
      this.sync();
      return;
    }
    const elapsed = Date.now() - this.lastStreamLoadAt;
    if (elapsed < STREAM_RELOAD_COOLDOWN_MS) {
      this.seekTarget = target;
      clearTimeout(this.seekTimer);
      this.seekTimer = setTimeout(() => this.commitSeek(), STREAM_RELOAD_COOLDOWN_MS - elapsed);
      this.sync();
      return;
    }
    this.restartStream(target);
  }

  // After a direct seek, a position that only fits playing on from where it was (and not from
  // the target) means the player dropped the seek and snapped back: play the next source in
  // the plan (remux, else transcode) from the target instead. Not a failure of the file: the
  // next play starts direct again.
  private checkSeek() {
    const video = this.video;
    const check = this.seekCheck;
    if (!video || !check || video.seeking || !isFileMode(this.source.mode)) return;
    const now = Date.now();
    if (now > check.until) {
      this.seekCheck = null;
      return;
    }
    const played = (SEEK_CHECK_MS - (check.until - now)) / 1000;
    const t = video.currentTime;
    const after = (start: number) => t >= start - 1 && t <= start + played + 1;
    if (!after(check.from) || after(check.target)) return;
    this.seekCheck = null;
    const next = this.plan[this.step + 1];
    console.warn(
      `[orcflix] seek to ${Math.round(check.target)} s refused (at ${Math.round(t)} s): ${next ?? 'no other source'}`,
    );
    if (!next) return;
    this.step += 1;
    this.switchTo(next, check.target, {});
  }

  // Seeks a remux or transcode: a new stream from `target`. A remux starts at a keyframe;
  // seeking forward, one past where it plays now (or the seek would go nowhere).
  private restartStream(target: number) {
    const video = this.video;
    if (!video) return;
    const wasPlaying = !video.paused;
    const from = this.position();
    const minSec = target > from + 1 ? from + 1 : undefined;
    this.switching = true;
    this.source = playbackSource(this.options.item, target, this.options.api, this.source.mode);
    this.seekTarget = null;
    this.load(video, wasPlaying, minSec);
    this.sync({ buffering: true });
  }

  // Release any active media pipeline before loading a new stream so TV hardware decoders
  // (e.g. LG NetCast / webOS) do not leak or wedge across rapid seeks.
  private teardownVideo(video: HTMLVideoElement): boolean {
    if (!video.getAttribute('src')) return false;
    video.pause();
    video.removeAttribute('src');
    video.load();
    return true;
  }

  // Point the <video> at the current source and watch that it starts. A remux from a position
  // first learns the keyframe it starts at (snapRemux); `minSec` is passed on to it.
  private load(video: HTMLVideoElement, play = true, minSec?: number) {
    this.started = false;
    clearTimeout(this.startTimer);
    clearTimeout(this.loadTimer);
    clearTimeout(this.videoFrameTimer);
    this.videoFrameTimer = undefined;
    const token = ++this.loadToken;
    const current = () => !this.closed && this.video === video && this.loadToken === token;
    const breath = this.teardownVideo(video) && !isFileMode(this.source.mode);
    const assign = () => {
      if (!current()) return;
      const { mode, url } = this.source;
      if (!isFileMode(mode)) this.lastStreamLoadAt = Date.now();
      this.startTimer = setTimeout(() => this.startTimedOut(mode, url), START_TIMEOUT_MS[mode]);
      video.src = url;
      if (play) this.playVideo();
    };
    const snapped = this.snapRemux(minSec, current);
    if (!snapped) {
      if (breath) this.loadTimer = setTimeout(assign, STREAM_TEARDOWN_MS);
      else assign();
      return;
    }
    const pause =
      breath &&
      new Promise<void>((resolve) => {
        this.loadTimer = setTimeout(resolve, STREAM_TEARDOWN_MS);
      });
    void Promise.all([snapped, pause]).then(assign);
  }

  // A copied video can only start at a keyframe, up to a GOP (often ~10 s) before the position
  // asked for. The server says which one; the remux starts there and that becomes `offset`,
  // so the position and the subtitles (shifted by `offset`) match the picture. Unknown (an
  // older server, a timeout): the position asked for. null: nothing to ask.
  private snapRemux(minSec: number | undefined, current: () => boolean): Promise<void> | null {
    const { item, api } = this.options;
    const at = this.source.offset;
    if (this.source.mode !== 'remux' || !(at > 0) || !api.remuxStart) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), REMUX_START_TIMEOUT_MS);
    });
    return Promise.race([api.remuxStart(item, at, minSec), timeout])
      .then((found) => {
        const start = found?.startSec;
        if (!current() || start === undefined || !Number.isFinite(start) || start < 0) return;
        if (start !== at) this.source = playbackSource(item, start, api, 'remux');
        this.sync();
      })
      .catch((error: unknown) => console.warn('[orcflix] remux start unknown', error))
      .finally(() => clearTimeout(timer));
  }

  // A remux whose picture never decodes while its sound plays: fall back to a full transcode.
  // Two signs: videoWidth stays 0, or (LG NetCast, which reports the stream's size even with a
  // black picture, seen 2026-12-20) the clock runs on past NO_FRAMES_AFTER_SEC while every frame
  // counter the player has is still 0. A player without counters is only judged by videoWidth.
  private watchVideoFrame(video: HTMLVideoElement) {
    if (this.closed || this.source.mode !== 'remux') return;
    if (video.videoWidth > 0) {
      clearTimeout(this.videoFrameTimer);
      this.videoFrameTimer = undefined;
      if (this.playingWithoutFrames(video)) {
        this.fail('The video picture did not show: no frame was decoded.');
      }
      return;
    }
    const url = this.source.url;
    if (video.currentTime > 0.5) {
      clearTimeout(this.videoFrameTimer);
      this.videoFrameTimer = undefined;
      this.fail('The video picture could not be decoded.');
      return;
    }
    if (video.readyState >= 2 && !this.videoFrameTimer) {
      this.videoFrameTimer = setTimeout(() => {
        this.videoFrameTimer = undefined;
        if (
          this.closed ||
          this.video !== video ||
          this.source.url !== url ||
          this.source.mode !== 'remux'
        ) {
          return;
        }
        if (video.videoWidth === 0 && (video.readyState >= 2 || video.currentTime > 0)) {
          this.fail('The video picture could not be decoded.');
        }
      }, NO_VIDEO_FRAME_MS);
    }
  }

  // Playing (not paused, page visible) past NO_FRAMES_AFTER_SEC with no frame counted.
  private playingWithoutFrames(video: HTMLVideoElement): boolean {
    if (video.paused || video.currentTime <= NO_FRAMES_AFTER_SEC) return false;
    if (typeof document !== 'undefined' && document.hidden) return false;
    const counts = this.frames?.read();
    if (!counts || !noFramesShown(counts)) return false;
    console.warn('[orcflix] remux shows no frames', counts);
    return true;
  }

  private markStarted() {
    if (this.started) return;
    this.started = true;
    clearTimeout(this.startTimer);
    // Not after a dropped connection (a server restart, a Wi-Fi drop): the file played here.
    if (
      this.source.mode !== 'direct' &&
      !this.reloadedAfterDrop &&
      this.state.failures.some((f) => f.mode === 'direct')
    ) {
      rememberDirectFailed(this.options.item.id);
    }
  }

  private startTimedOut(mode: PlaybackMode, url: string) {
    if (this.closed || this.started || this.source.url !== url) return;
    const video = this.video;
    // Suspended (TV app in the background) or paused by the user: not the source's fault.
    const hidden = typeof document !== 'undefined' && document.hidden;
    if (!video || hidden || (video.paused && !this.state.buffering)) {
      this.startTimer = setTimeout(() => this.startTimedOut(mode, url), START_TIMEOUT_MS[mode]);
      return;
    }
    this.fail(`It did not start within ${Math.round(START_TIMEOUT_MS[mode] / 1000)} seconds.`);
  }

  // The current source failed: try the next one in the plan from the same spot, else show why.
  // A file (or TV version) that was playing and lost its connection (MEDIA_ERR_NETWORK) is
  // loaded again once from the same spot first: the server restarting is not the file's fault.
  private fail(reason: string, code = 0) {
    if (this.closed || this.state.error) return;
    clearTimeout(this.startTimer);
    clearTimeout(this.videoFrameTimer);
    this.videoFrameTimer = undefined;
    if (code === 2 && this.started && isFileMode(this.source.mode) && !this.reloadedAfterDrop) {
      this.reloadedAfterDrop = true;
      console.warn(
        `[orcflix] ${this.source.mode} playback of ${this.options.item.id} dropped: reloading`,
      );
      this.switchTo(this.source.mode, this.seekTarget ?? this.position(), {});
      return;
    }
    const failures = [...this.state.failures, { mode: this.source.mode, reason }];
    const next = this.plan[this.step + 1];
    console.warn(
      `[orcflix] ${this.source.mode} playback of ${this.options.item.id} failed: ${reason}`,
    );
    if (!next) {
      this.sync({ error: reason, failures, buffering: false });
      return;
    }
    this.step += 1;
    this.switchTo(next, this.seekTarget ?? this.position(), { failures });
  }

  private switchTo(mode: PlaybackMode, at: number, patch: Partial<PlayerState>) {
    const video = this.video;
    if (!video) return;
    clearTimeout(this.seekTimer);
    this.seekTarget = null;
    this.seekCheck = null;
    this.switching = true;
    this.source = playbackSource(this.options.item, at, this.options.api, mode);
    this.pendingStart = isFileMode(mode) ? Math.max(0, at) : 0;
    this.load(video);
    this.sync({ ...patch, buffering: true });
  }

  private playVideo() {
    const video = this.video;
    // No source yet (a load waiting for its remux start): it plays once it has one.
    if (!video || !video.getAttribute('src')) return;
    const url = this.source.url;
    // play() also rejects when a new source interrupts it or autoplay is blocked: the UI shows
    // paused. Any other rejection (NotSupportedError: no usable source) is this source failing.
    video.play()?.catch((error: unknown) => {
      const name = (error as { name?: string } | null)?.name ?? '';
      if (HARMLESS_PLAY_ERRORS.has(name) || this.source.url !== url) this.sync();
      else this.fail('The video format is not supported here.');
    });
  }

  private save(at?: number): Promise<void> {
    const duration = this.state.duration;
    const position = Math.round((at ?? this.position()) * 10) / 10;
    if (!(duration > 0) || this.state.error) return Promise.resolve();
    if (this.lastSaved === null && position < MIN_SAVE_SEC) return Promise.resolve();
    if (this.lastSaved === position) return Promise.resolve();
    this.lastSaved = position;
    return this.options.api
      .saveProgress(this.options.item.id, Math.min(position, duration), duration)
      .catch((error: unknown) => {
        console.warn('[orcflix] saving progress failed', error);
      });
  }

  private sync(patch: Partial<PlayerState> = {}) {
    const video = this.video;
    const known = this.options.item.durationSec;
    const fromVideo =
      isFileMode(this.source.mode) && video && Number.isFinite(video.duration) ? video.duration : 0;
    const next: PlayerState = {
      ...this.state,
      duration: known && known > 0 ? known : fromVideo || this.state.duration,
      paused: video ? video.paused : true,
      position: this.seekTarget ?? this.position(),
      seeking: this.seekTarget !== null,
      offset: this.source.offset,
      mode: this.source.mode,
      ...patch,
    };
    const changed = (Object.keys(next) as (keyof PlayerState)[]).some(
      (key) => next[key] !== this.state[key],
    );
    if (!changed) return;
    this.state = next;
    this.listeners.forEach((listener) => listener());
  }
}
