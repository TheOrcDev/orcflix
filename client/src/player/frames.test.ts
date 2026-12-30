import { describe, expect, it } from 'vitest';
import { countFrames, noFramesShown } from './frames';

describe('noFramesShown', () => {
  it('is true only when the player has counters and all of them are 0', () => {
    expect(noFramesShown({ presented: 0, total: 0, decoded: 0 })).toBe(true);
    expect(noFramesShown({ presented: null, total: 0, decoded: null })).toBe(true);
    expect(noFramesShown({ presented: 0, total: 12, decoded: 0 })).toBe(false);
    expect(noFramesShown({ presented: null, total: null, decoded: null })).toBe(false);
  });
});

describe('countFrames', () => {
  it('counts presented frames per source and reads the player counters', () => {
    const video = document.createElement('video');
    let next: (() => void) | null = null;
    Object.defineProperties(video, {
      requestVideoFrameCallback: {
        value: (callback: () => void) => {
          next = callback;
          return 1;
        },
      },
      webkitDecodedFrameCount: { value: 7 },
    });
    const frames = countFrames(video);
    next!();
    next!();
    expect(frames.read()).toEqual({ presented: 2, total: null, decoded: 7 });
    video.dispatchEvent(new Event('loadstart'));
    expect(frames.read().presented).toBe(0);
    frames.stop();
    next!();
    expect(frames.read().presented).toBe(0);
  });
});
