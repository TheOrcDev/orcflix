import { client } from '../api/client';
import { countFrames } from '../player/frames';
import { WEBOS_MODE } from './api-base';
import { computeStageFit } from './stage';

// The TV build reports what its browser does (viewport, page focus, the first keys) to the
// server log (POST /api/client-log), since nobody can open devtools on the TV's Web Browser.

type Value = string | number | boolean | null;
export type DiagnosticsSend = (event: string, data: Record<string, Value>) => void;

const KEYS_REPORTED = 12;
const EVENTS_REPORTED = 5;

export function describeElement(el: Element | null | undefined): string {
  if (!el) return 'none';
  const tag = el.tagName.toLowerCase();
  if (el === el.ownerDocument.body || el === el.ownerDocument.documentElement) return tag;
  const cls = typeof el.className === 'string' ? el.className.split(' ')[0] : '';
  const label = el.getAttribute('aria-label') ?? el.textContent?.trim() ?? '';
  return `${tag}${cls ? `.${cls}` : ''}${label ? ` "${label.slice(0, 30)}"` : ''}`;
}

export const defaultSend: DiagnosticsSend = (event, data) => {
  void client.api['client-log'].$post({ json: { event, data } }).catch(() => {});
};

// What the player says it plays: which stream containers could carry a picture on this TV.
const FORMATS: Record<string, string> = {
  mp4: 'video/mp4; codecs="avc1.640029, mp4a.40.2"',
  ts: 'video/mp2t; codecs="avc1.640029, mp4a.40.2"',
  hls: 'application/vnd.apple.mpegurl',
  mkv: 'video/x-matroska',
  dts: 'audio/mp4; codecs="dtsc"',
};

export function playableFormats(doc: Document): Record<string, Value> {
  const out: Record<string, Value> = {};
  let video: HTMLVideoElement | null = null;
  try {
    video = doc.createElement('video');
  } catch {
    // No <video> (tests without a DOM).
  }
  for (const [name, type] of Object.entries(FORMATS)) {
    out[`can_${name}`] = video?.canPlayType?.(type) ?? null;
  }
  const mse = (doc.defaultView as (Window & { MediaSource?: typeof MediaSource }) | null)
    ?.MediaSource;
  out.mse_mp4 = mse?.isTypeSupported?.(FORMATS.mp4) ?? null;
  return out;
}

// Seconds after `playing` at which the TV build reports what the <video> shows.
export const FRAME_REPORTS_SEC = [3, 10];
const PLAYBACK_EVENTS_PER_SOURCE = 8;

// Not on every player (and not typed by lib.dom for the webkit ones).
type FrameCounters = {
  webkitDecodedFrameCount?: number;
  webkitDroppedFrameCount?: number;
};

// What a <video> says about its picture and subtitles. The frame counters tell a black picture
// from a playing one where videoWidth can't: LG NetCast reports the stream's size either way.
export function describeVideo(video: HTMLVideoElement): Record<string, Value> {
  const counters = video as unknown as FrameCounters;
  const quality = video.getVideoPlaybackQuality?.();
  const tracks = Array.from(video.textTracks ?? []);
  const shown = tracks.find((track) => track.mode === 'showing');
  const buffered = video.buffered?.length ? video.buffered.end(video.buffered.length - 1) : 0;
  return {
    t: Number((video.currentTime || 0).toFixed(2)),
    paused: video.paused,
    readyState: video.readyState,
    networkState: video.networkState,
    videoWidth: video.videoWidth,
    videoHeight: video.videoHeight,
    buffered: Number(buffered.toFixed(1)),
    totalFrames: quality?.totalVideoFrames ?? null,
    droppedFrames: quality?.droppedVideoFrames ?? null,
    decodedFrames: counters.webkitDecodedFrameCount ?? null,
    webkitDropped: counters.webkitDroppedFrameCount ?? null,
    textTracks: tracks.length,
    subtitleMode: shown?.mode ?? tracks[0]?.mode ?? null,
    cues: shown?.cues?.length ?? null,
    activeCues: shown?.activeCues?.length ?? null,
  };
}

// The TV build: reports each source's start, errors and, a few seconds into playing, its
// picture (see describeVideo) to the server log. `context` adds the player's mode and offset.
export function watchPlayback(
  video: HTMLVideoElement,
  context: () => Record<string, Value>,
  {
    send = defaultSend,
    enabled = import.meta.env.MODE === WEBOS_MODE,
  }: { send?: DiagnosticsSend; enabled?: boolean } = {},
): () => void {
  if (!enabled) return () => {};
  const frames = countFrames(video);
  let sent = 0;
  let timers: ReturnType<typeof setTimeout>[] = [];
  const report = (event: string, extra: Record<string, Value> = {}) => {
    if (sent++ >= PLAYBACK_EVENTS_PER_SOURCE) return;
    const src = video.getAttribute('src') ?? '';
    send(event, {
      ...context(),
      src: src.replace(/^[a-z]+:\/\/[^/]+/i, '').slice(0, 120),
      ...describeVideo(video),
      presented: frames.read().presented,
      ...extra,
    });
  };
  // `presented`: frames the compositor showed for this source (a hardware overlay may show
  // none, see countFrames).
  const onLoadStart = () => {
    timers.forEach(clearTimeout);
    timers = [];
    sent = 0;
  };
  const onMeta = () => report('video-meta');
  const onPlaying = () => {
    if (timers.length) return;
    timers = FRAME_REPORTS_SEC.map((sec) =>
      setTimeout(() => report('video-frames', { afterSec: sec }), sec * 1000),
    );
  };
  const onError = () => {
    if (!video.getAttribute('src')) return;
    report('video-error', { code: video.error?.code ?? null });
  };
  video.addEventListener('loadstart', onLoadStart);
  video.addEventListener('loadedmetadata', onMeta);
  video.addEventListener('playing', onPlaying);
  video.addEventListener('error', onError);
  return () => {
    timers.forEach(clearTimeout);
    frames.stop();
    video.removeEventListener('loadstart', onLoadStart);
    video.removeEventListener('loadedmetadata', onMeta);
    video.removeEventListener('playing', onPlaying);
    video.removeEventListener('error', onError);
  };
}

export function startDiagnostics({
  win = window,
  send = defaultSend,
  enabled = import.meta.env.MODE === WEBOS_MODE,
}: { win?: Window; send?: DiagnosticsSend; enabled?: boolean } = {}): () => void {
  if (!enabled) return () => {};
  const doc = win.document;
  const focusState = () => ({
    hasFocus: doc.hasFocus(),
    visibility: doc.visibilityState,
    active: describeElement(doc.activeElement),
    focusMatches: doc.activeElement?.matches(':focus') ?? false,
  });
  const fit = computeStageFit(win.innerWidth, win.innerHeight);
  send('boot', {
    innerWidth: win.innerWidth,
    innerHeight: win.innerHeight,
    outerWidth: win.outerWidth,
    outerHeight: win.outerHeight,
    screenWidth: win.screen?.width ?? null,
    screenHeight: win.screen?.height ?? null,
    availHeight: win.screen?.availHeight ?? null,
    dpr: win.devicePixelRatio,
    stageScaleX: Number(fit.scaleX.toFixed(4)),
    stageScaleY: Number(fit.scaleY.toFixed(4)),
    stageX: fit.x,
    stageY: fit.y,
    app: 'PalmSystem' in win,
    origin: win.location.origin,
    ua: win.navigator.userAgent,
    ...focusState(),
    ...playableFormats(doc),
  });

  const timers = [3_000, 10_000].map((ms) =>
    setTimeout(() => send('focus-check', { afterMs: ms, ...focusState() }), ms),
  );
  const counts = new Map<string, number>();
  const once = (event: string, limit: number) => {
    const n = counts.get(event) ?? 0;
    counts.set(event, n + 1);
    return n < limit;
  };
  const onKey = (event: KeyboardEvent) => {
    if (!once('key', KEYS_REPORTED)) return;
    const before = describeElement(doc.activeElement);
    // After the app's own handlers: where focus went and whether the app took the key.
    setTimeout(() =>
      send('key', {
        key: event.key ?? null,
        code: event.code ?? null,
        keyCode: event.keyCode,
        before,
        handled: event.defaultPrevented,
        ...focusState(),
      }),
    );
  };
  const onFocus = (event: FocusEvent) => {
    if (once(event.type, EVENTS_REPORTED)) send(`window-${event.type}`, focusState());
  };
  const onResize = () => {
    if (once('resize', 3)) {
      send('resize', { innerWidth: win.innerWidth, innerHeight: win.innerHeight });
    }
  };
  const onMouseDown = (event: MouseEvent) => {
    if (once('mousedown', 3)) {
      send('mousedown', { target: describeElement(event.target as Element), ...focusState() });
    }
  };
  win.addEventListener('keydown', onKey, true);
  win.addEventListener('focus', onFocus);
  win.addEventListener('blur', onFocus);
  win.addEventListener('resize', onResize);
  doc.addEventListener('mousedown', onMouseDown, true);
  return () => {
    timers.forEach(clearTimeout);
    win.removeEventListener('keydown', onKey, true);
    win.removeEventListener('focus', onFocus);
    win.removeEventListener('blur', onFocus);
    win.removeEventListener('resize', onResize);
    doc.removeEventListener('mousedown', onMouseDown, true);
  };
}
