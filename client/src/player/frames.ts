// Not on every player (and not typed by lib.dom for the webkit ones).
type FrameApi = {
  webkitDecodedFrameCount?: number;
  requestVideoFrameCallback?: (callback: () => void) => number;
};

// How many frames a <video> decoded and showed for its current source; null where the player
// has no such counter.
export interface FrameCounts {
  // Frames the compositor presented (requestVideoFrameCallback, Chrome 83+).
  presented: number | null;
  // getVideoPlaybackQuality().totalVideoFrames.
  total: number | null;
  // webkitDecodedFrameCount (Chromium).
  decoded: number | null;
}

// Counts the frames a <video> presents, from 0 again at each new source (loadstart). One
// requestVideoFrameCallback chain for the element: it survives new sources.
export function countFrames(video: HTMLVideoElement): { read(): FrameCounts; stop(): void } {
  const api = video as unknown as FrameApi;
  let presented = 0;
  let stopped = false;
  const onFrame = () => {
    if (stopped) return;
    presented++;
    api.requestVideoFrameCallback?.call(video, onFrame);
  };
  const onLoadStart = () => {
    presented = 0;
  };
  api.requestVideoFrameCallback?.call(video, onFrame);
  video.addEventListener('loadstart', onLoadStart);
  return {
    read: () => ({
      presented: api.requestVideoFrameCallback ? presented : null,
      total: video.getVideoPlaybackQuality?.()?.totalVideoFrames ?? null,
      decoded: api.webkitDecodedFrameCount ?? null,
    }),
    stop: () => {
      stopped = true;
      video.removeEventListener('loadstart', onLoadStart);
    },
  };
}

// True when the player has at least one frame counter and every one it has says 0: playing on
// with no picture. False when it can't tell (no counters) or any counter moved.
export function noFramesShown(counts: FrameCounts): boolean {
  const known = [counts.presented, counts.total, counts.decoded].filter(
    (count): count is number => typeof count === 'number',
  );
  return known.length > 0 && known.every((count) => count === 0);
}
