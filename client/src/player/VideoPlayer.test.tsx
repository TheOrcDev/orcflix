import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { MediaItem, SubtitleTrack } from '@orcflix/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrcflixApi } from '../data/api';
import { testApi } from '../test-api';
import {
  playbackSource,
  SAVE_EVERY_MS,
  SEEK_CHECK_MS,
  SEEK_COMMIT_MS,
  START_TIMEOUT_MS,
  STREAM_RELOAD_COOLDOWN_MS,
  STREAM_SEEK_COMMIT_MS,
  STREAM_TEARDOWN_MS,
} from './playback';
import { NO_DIRECT_KEY, type CanPlayType } from './capabilities';
import { SEEK_CHAIN_MS } from './seek';
import { CONTROLS_HIDE_MS, VideoPlayer } from './VideoPlayer';
import { LIFTED_LINE } from './subtitles';

const direct: MediaItem = {
  id: 'clip',
  categoryId: 'gopro',
  title: 'Ski run 001',
  kind: 'video',
  posterUrl: '/api/items/clip/poster',
  durationSec: 600,
  sizeBytes: 1,
  addedAt: '2026-11-30T00:00:00.000Z',
  playback: 'direct',
};
const transcode: MediaItem = { ...direct, id: 'old', title: 'Old AVI', playback: 'transcode' };

type Save = [id: string, positionSec: number, durationSec: number];

function setup(item: MediaItem, startSec = 0, overrides: Partial<OrcflixApi> = {}) {
  const saves: Save[] = [];
  const onClose = vi.fn<(saved: Promise<void>) => void>();
  const api = testApi({
    saveProgress: async (...args) => {
      saves.push(args);
    },
    ...overrides,
  });
  const { unmount } = render(
    <VideoPlayer item={item} startSec={startSec} api={api} onClose={onClose} />,
  );
  const video = document.querySelector('video')!;
  // Like a browser: Enter on a button whose keydown wasn't handled clicks it.
  const press = (key: string, init: Partial<KeyboardEventInit> & { keyCode?: number } = {}) =>
    act(() => {
      const target = document.activeElement!;
      const unhandled = fireEvent.keyDown(target, { key, ...init });
      if (unhandled && key === 'Enter' && target instanceof HTMLButtonElement) {
        fireEvent.click(target);
      }
    });
  const advance = (ms: number) =>
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  // Moves the stream's own clock, like the browser does while playing.
  const tick = (streamSec: number) =>
    act(() => {
      video.currentTime = streamSec;
      fireEvent(video, new Event('timeupdate'));
    });
  return { saves, onClose, video, press, advance, tick, unmount };
}

const position = () => screen.getByTestId('player-position').textContent;
const control = (name: string | RegExp) => screen.getByRole('button', { name });
const focused = () => document.activeElement;
const player = () => document.querySelector('.player')!;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('playbackSource', () => {
  const api = testApi();

  it('plays direct items from /stream, starting at 0 on the file timeline', () => {
    expect(playbackSource(direct, 125, api)).toEqual({
      mode: 'direct',
      url: '/api/items/clip/stream',
      offset: 0,
    });
  });

  it('plays everything else from /transcode at the start second', () => {
    expect(playbackSource(transcode, 125.7, api)).toEqual({
      mode: 'transcode',
      url: '/api/items/old/transcode?start=125',
      offset: 125,
    });
    expect(playbackSource({ ...direct, playback: undefined }, 0, api).mode).toBe('direct');
  });
});

describe('VideoPlayer', () => {
  it('starts playing the direct stream with Play/Pause focused', () => {
    const { video } = setup(direct);
    expect(video.getAttribute('src')).toBe('/api/items/clip/stream');
    expect(video.paused).toBe(false);
    expect(screen.getByRole('region', { name: 'Playing Ski run 001' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Ski run 001' })).toBeTruthy();
    expect(focused()).toBe(control('Pause'));
    expect(screen.getByTestId('player-duration').textContent).toBe('10:00');
  });

  it('toggles play and pause with Enter', () => {
    const { video, press } = setup(direct);
    press('Enter');
    expect(video.paused).toBe(true);
    expect(focused()).toBe(control('Play'));
    press('Enter');
    expect(video.paused).toBe(false);
  });

  it('resumes a direct item by seeking once the metadata is in', () => {
    const { video } = setup(direct, 125);
    expect(position()).toBe('2:05');
    act(() => {
      fireEvent(video, new Event('loadedmetadata'));
    });
    expect(video.currentTime).toBe(125);
  });

  it('resumes a transcode by starting the stream there', () => {
    const { video, tick } = setup(transcode, 125);
    expect(video.getAttribute('src')).toBe('/api/items/old/transcode?start=125');
    tick(5);
    expect(position()).toBe('2:10');
  });

  it('seeks a direct item 10 s with Left and Right once the presses stop', () => {
    const { video, press, advance, tick } = setup(direct);
    tick(60);
    press('ArrowRight');
    expect(position()).toBe('1:10');
    expect(video.currentTime).toBe(60);
    advance(SEEK_COMMIT_MS);
    expect(video.currentTime).toBe(70);
    advance(SEEK_CHAIN_MS);
    press('ArrowLeft');
    advance(SEEK_COMMIT_MS);
    expect(video.currentTime).toBe(60);
    press('ArrowLeft');
    advance(SEEK_COMMIT_MS);
    // Never before the start.
    advance(SEEK_CHAIN_MS);
    for (let i = 0; i < 6; i++) press('ArrowLeft');
    advance(SEEK_COMMIT_MS);
    expect(video.currentTime).toBe(0);
  });

  it('speeds up while Right is held', () => {
    const { video, press, advance } = setup(direct);
    press('ArrowRight');
    for (let i = 0; i < 5; i++) press('ArrowRight', { repeat: true });
    // 10 + 10 + 10 + 10 + 30 + 30
    expect(position()).toBe('1:40');
    advance(SEEK_COMMIT_MS);
    expect(video.currentTime).toBe(100);
  });

  it('keeps a direct seek that holds, also while playing on from the target', () => {
    const { video, press, advance, tick } = setup(direct);
    tick(60);
    press('ArrowLeft');
    advance(SEEK_COMMIT_MS);
    expect(video.currentTime).toBe(50);
    act(() => {
      fireEvent(video, new Event('seeked'));
    });
    // 8 s on from 50 is near the old 60 again, but fits playing on from the target.
    advance(7000);
    tick(57.5);
    expect(video.getAttribute('src')).toBe('/api/items/clip/stream');
    expect(position()).toBe('0:57');
  });

  // The LG TV's player drops a seek in a stream it thinks it can't seek and plays on where it
  // was: the bar jumped ahead and snapped back. Then the target plays from a transcode.
  it('moves to a transcode at the target when the player snaps a direct seek back', () => {
    const { video, press, advance, tick } = setup(direct);
    tick(60);
    for (let i = 0; i < 3; i++) press('ArrowRight');
    advance(SEEK_COMMIT_MS);
    expect(video.currentTime).toBe(90);
    advance(250);
    tick(60.5);
    // Clean <video> teardown before assigning the new stream URL.
    expect(video.hasAttribute('src')).toBe(false);
    advance(STREAM_TEARDOWN_MS);
    expect(video.getAttribute('src')).toBe('/api/items/clip/transcode?start=90');
    expect(video.paused).toBe(false);
    expect(player().getAttribute('data-mode')).toBe('transcode');
    tick(2);
    expect(position()).toBe('1:32');
    // Later seeks restart the transcode after the stream debounce + cooldown + teardown.
    advance(STREAM_RELOAD_COOLDOWN_MS);
    press('ArrowRight');
    advance(STREAM_SEEK_COMMIT_MS + STREAM_TEARDOWN_MS);
    expect(video.getAttribute('src')).toBe('/api/items/clip/transcode?start=102');
  });

  it('stops watching a direct seek after a while', () => {
    const { video, press, advance, tick } = setup(direct);
    tick(60);
    press('ArrowRight');
    advance(SEEK_COMMIT_MS);
    advance(SEEK_CHECK_MS + 100);
    tick(61);
    expect(video.getAttribute('src')).toBe('/api/items/clip/stream');
  });

  it('seeks a transcode by restarting the stream at the new position', () => {
    const { video, press, advance, tick } = setup(transcode, 100);
    advance(STREAM_RELOAD_COOLDOWN_MS);
    tick(20);
    expect(position()).toBe('2:00');
    press('ArrowRight');
    press('ArrowRight');
    advance(STREAM_SEEK_COMMIT_MS + STREAM_TEARDOWN_MS);
    expect(video.getAttribute('src')).toBe('/api/items/old/transcode?start=140');
    expect(video.paused).toBe(false);
    tick(3);
    expect(position()).toBe('2:23');
    advance(STREAM_RELOAD_COOLDOWN_MS);
    press('ArrowLeft');
    advance(STREAM_SEEK_COMMIT_MS + STREAM_TEARDOWN_MS);
    expect(video.getAttribute('src')).toBe('/api/items/old/transcode?start=133');
  });

  it('debounces rapid stream seeks, tears down <video> cleanly, and enforces reload cooldown', () => {
    const loadSpy = vi.spyOn(HTMLMediaElement.prototype, 'load');
    const { video, press, advance, tick } = setup(transcode, 100);
    const assigned: string[] = [];
    const origSetAttr = video.setAttribute.bind(video);
    const origDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
    // Track every transcode URL assigned to video.src.
    const spy = vi.spyOn(video, 'src', 'set').mockImplementation((val: string) => {
      assigned.push(val);
      origDesc?.set?.call(video, val);
    });
    void origSetAttr;
    advance(STREAM_RELOAD_COOLDOWN_MS);
    tick(0);

    // Rapid presses spaced 600 ms apart (> SEEK_COMMIT_MS, < STREAM_SEEK_COMMIT_MS) coalesce into one reload.
    press('ArrowRight');
    advance(600);
    press('ArrowRight');
    advance(600);
    press('ArrowRight');
    expect(assigned).toEqual([]);
    expect(video.getAttribute('src')).toBe('/api/items/old/transcode?start=100');

    // Once presses stop, <video> is paused, src removed, and load() called before assigning the new URL.
    advance(STREAM_SEEK_COMMIT_MS);
    expect(video.hasAttribute('src')).toBe(false);
    expect(loadSpy).toHaveBeenCalled();
    expect(assigned).toEqual([]);

    advance(STREAM_TEARDOWN_MS);
    expect(assigned).toHaveLength(1);
    expect(video.getAttribute('src')).toBe('/api/items/old/transcode?start=130');

    // Another seek immediately after reload waits out STREAM_RELOAD_COOLDOWN_MS before tearing down again.
    press('ArrowRight');
    advance(STREAM_SEEK_COMMIT_MS);
    expect(assigned).toHaveLength(1);
    advance(STREAM_RELOAD_COOLDOWN_MS + STREAM_TEARDOWN_MS);
    expect(assigned).toHaveLength(2);
    expect(video.getAttribute('src')).toBe('/api/items/old/transcode?start=140');
    spy.mockRestore();
  });

  it('hides the controls after a few seconds of playback and shows them on any key', () => {
    const { press, advance } = setup(direct);
    expect(player().hasAttribute('data-controls')).toBe(true);
    advance(CONTROLS_HIDE_MS);
    expect(player().hasAttribute('data-controls')).toBe(false);
    press('ArrowUp');
    expect(player().hasAttribute('data-controls')).toBe(true);
    // Up on hidden controls only shows them.
    expect(focused()).toBe(control('Pause'));
  });

  it('keeps the controls up while paused', () => {
    const { press, advance: wait } = setup(direct);
    press('Enter');
    wait(CONTROLS_HIDE_MS * 2);
    expect(player().hasAttribute('data-controls')).toBe(true);
  });

  it('pauses and saves immediately when hidden, then stays paused with controls on return', () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { saves, video, tick, advance } = setup(transcode, 100);
    tick(42.34);
    advance(CONTROLS_HIDE_MS);
    expect(player().hasAttribute('data-controls')).toBe(false);

    // The test stub fires pause synchronously, but browsers queue the media event.
    video.addEventListener('pause', (event) => event.stopImmediatePropagation(), {
      capture: true,
      once: true,
    });
    hidden.mockReturnValue(true);
    fireEvent(document, new Event('visibilitychange'));
    expect(video.paused).toBe(true);
    expect(saves).toEqual([['old', 142.3, 600]]);
    fireEvent(video, new Event('pause'));
    expect(saves).toHaveLength(1);

    hidden.mockReturnValue(false);
    fireEvent(document, new Event('visibilitychange'));
    expect(control('Play')).toBe(focused());
    advance(CONTROLS_HIDE_MS * 2);
    expect(video.paused).toBe(true);
    expect(player().hasAttribute('data-controls')).toBe(true);
  });

  it('shows controls on webOS relaunch without changing playback', () => {
    const { saves, video, advance } = setup(direct);
    advance(CONTROLS_HIDE_MS);
    expect(player().hasAttribute('data-controls')).toBe(false);

    fireEvent(document, new Event('webOSRelaunch'));
    expect(player().hasAttribute('data-controls')).toBe(true);
    expect(video.paused).toBe(false);
    expect(saves).toEqual([]);
  });

  it('removes its visibility and relaunch listeners when closed', () => {
    const add = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    const { press, onClose, unmount } = setup(direct);

    press('Escape');
    expect(onClose).toHaveBeenCalledOnce();
    unmount();

    for (const type of ['visibilitychange', 'webOSRelaunch']) {
      const registrations = add.mock.calls.filter(([event]) => event === type);
      expect(registrations).toHaveLength(1);
      expect(remove).toHaveBeenCalledWith(...registrations[0]);
    }
  });

  it('moves between the control buttons with Up and Down', () => {
    const { press, advance } = setup(direct);
    press('ArrowDown');
    expect(focused()).toBe(control('Back 10 seconds'));
    press('ArrowDown');
    press('ArrowDown');
    expect(focused()).toBe(control('Subtitles: Off'));
    press('ArrowUp');
    expect(focused()).toBe(control('Forward 10 seconds'));
    press('Enter');
    expect(position()).toBe('0:10');
    // Hiding puts focus back on Play/Pause, so Enter on a hidden overlay toggles playback.
    advance(CONTROLS_HIDE_MS);
    expect(focused()).toBe(control('Pause'));
  });

  it('says so when a video has no subtitles', () => {
    const { press } = setup(direct);
    control('Subtitles: Off').focus();
    press('Enter');
    expect(document.querySelector('.player-hint')?.textContent).toBe('No subtitles for this video');
  });

  it.each([
    ['webOS Back (461)', { key: 'GoBack', keyCode: 461 }],
    ['Escape', { key: 'Escape', keyCode: 27 }],
    ['Backspace', { key: 'Backspace', keyCode: 8 }],
  ])('closes on %s and saves where it stopped', async (_name, init) => {
    const { onClose, saves, video, tick, press } = setup(direct);
    tick(42);
    press(init.key, init);
    expect(onClose).toHaveBeenCalledTimes(1);
    await onClose.mock.calls[0][0];
    expect(saves).toEqual([['clip', 42, 600]]);
    expect(video.hasAttribute('src')).toBe(false);
  });

  it('handles the webOS media keys', () => {
    const { video, press, advance, onClose } = setup(direct);
    press('Pause', { keyCode: 19 });
    expect(video.paused).toBe(true);
    press('Play', { keyCode: 415 });
    expect(video.paused).toBe(false);
    press('MediaPlayPause');
    expect(video.paused).toBe(true);
    press('FastForward', { keyCode: 417 });
    advance(SEEK_COMMIT_MS);
    expect(video.currentTime).toBe(10);
    advance(SEEK_CHAIN_MS);
    press('Rewind', { keyCode: 412 });
    advance(SEEK_COMMIT_MS);
    expect(video.currentTime).toBe(0);
    press('Stop', { keyCode: 413 });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows the buffering spinner until the video can play', () => {
    const { video } = setup(direct);
    act(() => {
      fireEvent(video, new Event('waiting'));
    });
    expect(screen.getByRole('status', { name: 'Loading' })).toBeTruthy();
    act(() => {
      fireEvent(video, new Event('playing'));
    });
    expect(screen.queryByRole('status', { name: 'Loading' })).toBeNull();
  });

  it('explains a failed video and how to get back', () => {
    const { video, press, onClose } = setup(transcode);
    Object.defineProperty(video, 'error', { value: { code: 4 }, configurable: true });
    act(() => {
      fireEvent(video, new Event('error'));
    });
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Couldn’t play Old AVI');
    expect(alert.textContent).toContain('The video could not be loaded.');
    expect(alert.textContent).toContain('Press Back to return.');
    expect(screen.queryByRole('status', { name: 'Loading' })).toBeNull();
    press('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('fallback when the player cannot play the file', () => {
  // A typical movie, as probed: H.264 High + AAC 5.1 in an MP4 whose
  // index (moov) is at the end; the TV's browser opened it and showed nothing.
  const sampleMovie: MediaItem = {
    ...direct,
    id: 'sampleMovie',
    title: 'Sample Movie',
    durationSec: 4521,
    container: 'mp4',
    videoCodec: 'h264',
    videoProfile: 'High',
    pixFmt: 'yuv420p',
    audioCodec: 'aac',
  };
  // An older LG TV: H.264/AAC only.
  const oldTv: CanPlayType = (type) => (/avc1|mp4a\.40/.test(type) ? 'probably' : '');

  function play(
    item: MediaItem,
    startSec = 0,
    canPlay: CanPlayType | null = oldTv,
    overrides: Parameters<typeof testApi>[0] = {},
  ) {
    const onClose = vi.fn<(saved: Promise<void>) => void>();
    render(
      <VideoPlayer
        item={item}
        startSec={startSec}
        api={testApi(overrides)}
        onClose={onClose}
        canPlay={canPlay}
      />,
    );
    const video = document.querySelector('video')!;
    const fail = (code = 4) =>
      act(() => {
        Object.defineProperty(video, 'error', { value: { code }, configurable: true });
        fireEvent(video, new Event('error'));
        vi.advanceTimersByTime(STREAM_TEARDOWN_MS);
      });
    const press = (key: string) =>
      act(() => {
        const target = document.activeElement!;
        const unhandled = fireEvent.keyDown(target, { key });
        if (unhandled && key === 'Enter' && target instanceof HTMLButtonElement) {
          fireEvent.click(target);
        }
      });
    return { video, onClose, fail, press };
  }

  // A remux from a position first asks the server for its keyframe (an async answer).
  const settle = () =>
    act(async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });

  // A <video> that never gets a frame and never says why (what the TV did).
  const stall = () =>
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      this.dispatchEvent(new Event('play'));
      this.dispatchEvent(new Event('waiting'));
      return new Promise<void>(() => {});
    });

  it('falls back to a remux, then a transcode, when the file shows no frame', async () => {
    stall();
    const { video } = play(sampleMovie, 125);
    expect(video.getAttribute('src')).toBe('/api/items/sampleMovie/stream');
    act(() => {
      vi.advanceTimersByTime(START_TIMEOUT_MS.direct - 1);
    });
    expect(video.getAttribute('src')).toBe('/api/items/sampleMovie/stream');
    act(() => {
      vi.advanceTimersByTime(1 + STREAM_TEARDOWN_MS);
    });
    await settle();
    // Same spot: the resume position, video copied, audio converted.
    expect(video.getAttribute('src')).toBe('/api/items/sampleMovie/transcode?start=125&video=copy');
    expect(player().getAttribute('data-mode')).toBe('remux');
    expect(document.querySelector('.player-fallback')?.textContent).toContain(
      'trying again: original video, converted sound',
    );
    act(() => {
      vi.advanceTimersByTime(START_TIMEOUT_MS.remux + STREAM_TEARDOWN_MS);
    });
    expect(video.getAttribute('src')).toBe('/api/items/sampleMovie/transcode?start=125');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  // GX010324 as probed: 4K60 HEVC at 60 Mbit/s, with its 1080p TV version made.
  const gopro: MediaItem = {
    ...direct,
    id: 'gx324',
    title: 'GX010324',
    durationSec: 423.7,
    container: 'mp4',
    videoCodec: 'hevc',
    videoProfile: 'Main',
    pixFmt: 'yuvj420p',
    audioCodec: 'aac',
    tv: { url: '/api/items/gx324/tv?v=abc', width: 1920, height: 1080, bitrateKbps: 9800 },
  };
  const lgTv: CanPlayType = (type) => (/avc1|hvc1|mp4a\.40/.test(type) ? 'probably' : '');

  it('plays the TV version first, resumes and seeks it in place like the file', () => {
    const { video, press } = play(gopro, 125, lgTv);
    expect(video.getAttribute('src')).toBe('/api/items/gx324/tv?v=abc');
    expect(player().getAttribute('data-mode')).toBe('tv');
    act(() => {
      fireEvent(video, new Event('loadedmetadata'));
    });
    expect(video.currentTime).toBe(125);
    act(() => {
      fireEvent(video, new Event('playing'));
    });
    press('ArrowRight');
    act(() => {
      vi.advanceTimersByTime(SEEK_COMMIT_MS);
    });
    expect(video.currentTime).toBe(135);
    expect(video.getAttribute('src')).toBe('/api/items/gx324/tv?v=abc');
  });

  it('falls back from the TV version to the file, then remux and transcode', async () => {
    const { video, fail } = play(gopro, 30, lgTv);
    fail(4);
    expect(video.getAttribute('src')).toBe('/api/items/gx324/stream');
    expect(document.querySelector('.player-fallback')?.textContent).toContain('original file');
    fail(4);
    await settle();
    expect(video.getAttribute('src')).toBe('/api/items/gx324/transcode?start=30&video=copy');
  });

  // The Many Adventures of Winnie the Pooh as probed: H.264 High in MKV with DTS, keyframes
  // up to ~10 s apart. The LG TV gets a remux (it decodes the video, not the DTS).
  const bluray: MediaItem = {
    ...direct,
    id: 'pooh',
    title: 'Pooh',
    durationSec: 4439.3,
    container: 'mkv',
    videoCodec: 'h264',
    videoProfile: 'High',
    pixFmt: 'yuv420p',
    audioCodec: 'dts',
    playback: 'transcode',
    subtitles: [
      {
        id: 'sr1',
        lang: 'sr',
        label: 'Serbian',
        format: 'srt',
        url: '/api/items/pooh/subtitles/sr1.vtt',
      },
    ],
  };
  const keyframes = [56.3, 66.316, 76.4, 84.4, 90.1];

  it('starts a remux at the keyframe the server names, with subtitles shifted to match', async () => {
    const asked: Array<[number, number | undefined]> = [];
    const { video, press } = play(bluray, 75, lgTv, {
      source: 'http',
      remuxStart: async (_item, at, min) => {
        asked.push([at, min]);
        const startSec =
          min === undefined
            ? Math.max(...keyframes.filter((t) => t <= at))
            : Math.min(...keyframes.filter((t) => t >= min));
        return { startSec, exact: true };
      },
    });
    expect(player().getAttribute('data-mode')).toBe('remux');
    // Nothing loads until the server says where the remux starts.
    expect(video.getAttribute('src')).toBeNull();
    await settle();
    expect(asked).toEqual([[75, undefined]]);
    expect(video.getAttribute('src')).toBe('/api/items/pooh/transcode?start=66.316&video=copy');
    expect(document.querySelector('track')?.getAttribute('src')).toBe(
      '/api/items/pooh/subtitles/sr1.vtt?shift=66.316',
    );
    // 10 s in (76.316 s): a forward seek to 86.316 s must not land back before 77.316 s.
    act(() => {
      // A picture (jsdom's videoWidth is 0, which the no-frame guard takes for a black one).
      Object.defineProperty(video, 'videoWidth', { value: 1792, configurable: true });
      video.currentTime = 10;
      fireEvent(video, new Event('playing'));
      fireEvent(video, new Event('timeupdate'));
    });
    press('ArrowRight');
    act(() => {
      vi.advanceTimersByTime(STREAM_SEEK_COMMIT_MS + STREAM_RELOAD_COOLDOWN_MS);
    });
    await settle();
    act(() => {
      vi.advanceTimersByTime(STREAM_TEARDOWN_MS);
    });
    await settle();
    expect(asked[1]).toEqual([86.316, 77.316]);
    expect(video.getAttribute('src')).toBe('/api/items/pooh/transcode?start=84.4&video=copy');
    expect(document.querySelector('track')?.getAttribute('src')).toBe(
      '/api/items/pooh/subtitles/sr1.vtt?shift=84.4',
    );
  });

  it('starts a remux where it was asked when the server cannot say', async () => {
    const { video } = play(bluray, 75, lgTv, {
      remuxStart: async () => {
        throw new Error('offline');
      },
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await settle();
    expect(video.getAttribute('src')).toBe('/api/items/pooh/transcode?start=75&video=copy');
  });

  // What the LG TV logged on 2026-12-20: the stream's size, the clock running, sound, and every
  // frame counter at 0 (a black picture).
  const counters = (video: HTMLVideoElement, frames: number) => {
    Object.defineProperties(video, {
      videoWidth: { value: 1792, configurable: true },
      paused: { value: false, configurable: true },
      webkitDecodedFrameCount: { value: frames, configurable: true },
      getVideoPlaybackQuality: {
        value: () => ({ totalVideoFrames: frames, droppedVideoFrames: 0 }),
        configurable: true,
      },
    });
  };
  const playTo = (video: HTMLVideoElement, sec: number) =>
    act(() => {
      video.currentTime = sec;
      fireEvent(video, new Event('playing'));
      fireEvent(video, new Event('timeupdate'));
    });

  it('falls back to a transcode when a remux plays on without decoding a frame', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { video } = play(bluray, 0, lgTv);
    await settle();
    expect(video.getAttribute('src')).toBe('/api/items/pooh/transcode?start=0&video=copy');
    counters(video, 0);
    playTo(video, 1.2);
    expect(player().getAttribute('data-mode')).toBe('remux');
    playTo(video, 1.6);
    act(() => {
      vi.advanceTimersByTime(STREAM_TEARDOWN_MS);
    });
    await settle();
    expect(player().getAttribute('data-mode')).toBe('transcode');
    expect(video.getAttribute('src')).toBe('/api/items/pooh/transcode?start=1');
  });

  it('keeps a remux whose frames are counted, and one the player has no counters for', async () => {
    const { video } = play(bluray, 0, lgTv);
    await settle();
    counters(video, 40);
    playTo(video, 5);
    expect(player().getAttribute('data-mode')).toBe('remux');
    cleanup();
    const bare = play(bluray, 0, lgTv);
    await settle();
    Object.defineProperties(bare.video, {
      videoWidth: { value: 1792, configurable: true },
      paused: { value: false, configurable: true },
    });
    playTo(bare.video, 5);
    expect(player().getAttribute('data-mode')).toBe('remux');
  });

  it('leaves the file out, not the TV version, when the file failed here before', () => {
    localStorage.setItem(NO_DIRECT_KEY, JSON.stringify(['gx324']));
    const { video, fail } = play(gopro, 0, lgTv);
    expect(video.getAttribute('src')).toBe('/api/items/gx324/tv?v=abc');
    fail(4);
    expect(video.getAttribute('src')).toBe('/api/items/gx324/transcode?start=0&video=copy');
    localStorage.clear();
  });

  it('remembers a file that only played through the fallback and starts there next time', () => {
    localStorage.clear();
    stall();
    const { video, fail } = play(sampleMovie);
    fail(4);
    expect(video.getAttribute('src')).toBe('/api/items/sampleMovie/transcode?start=0&video=copy');
    // Not remembered until the fallback actually plays.
    expect(localStorage.getItem(NO_DIRECT_KEY)).toBeNull();
    act(() => {
      fireEvent(video, new Event('playing'));
    });
    expect(JSON.parse(localStorage.getItem(NO_DIRECT_KEY)!)).toEqual(['sampleMovie']);
    cleanup();
    const again = play(sampleMovie);
    expect(again.video.getAttribute('src')).toBe(
      '/api/items/sampleMovie/transcode?start=0&video=copy',
    );
    localStorage.clear();
  });

  it('reloads a playing file once after its connection drops, without remembering it', async () => {
    localStorage.clear();
    const { video, fail } = play(sampleMovie);
    act(() => {
      video.currentTime = 1999;
      fireEvent(video, new Event('playing'));
    });
    // The server restarted mid-play: the file again, from the same spot.
    fail(2);
    expect(video.getAttribute('src')).toBe('/api/items/sampleMovie/stream');
    expect(player().getAttribute('data-mode')).toBe('direct');
    // Still down: on to the remux, which plays.
    fail(2);
    await settle();
    expect(video.getAttribute('src')).toBe(
      '/api/items/sampleMovie/transcode?start=1999&video=copy',
    );
    act(() => {
      fireEvent(video, new Event('playing'));
    });
    // The file played here: the next play starts direct again.
    expect(localStorage.getItem(NO_DIRECT_KEY)).toBeNull();
    cleanup();
    expect(play(sampleMovie).video.getAttribute('src')).toBe('/api/items/sampleMovie/stream');
  });

  it('ignores the first no-direct list, which also held files that only lost their connection', () => {
    localStorage.clear();
    localStorage.setItem('orcflix:no-direct', JSON.stringify(['sampleMovie']));
    const { video } = play(sampleMovie);
    expect(video.getAttribute('src')).toBe('/api/items/sampleMovie/stream');
    localStorage.clear();
  });

  it('moves to a remux at the target when a direct seek snaps back, without remembering it', async () => {
    localStorage.clear();
    const { video, press } = play(sampleMovie);
    act(() => {
      video.currentTime = 600;
      fireEvent(video, new Event('playing'));
      fireEvent(video, new Event('timeupdate'));
    });
    press('ArrowRight');
    act(() => {
      vi.advanceTimersByTime(SEEK_COMMIT_MS);
    });
    expect(video.currentTime).toBe(610);
    act(() => {
      vi.advanceTimersByTime(300);
      video.currentTime = 600.3;
      fireEvent(video, new Event('timeupdate'));
      vi.advanceTimersByTime(STREAM_TEARDOWN_MS);
    });
    await settle();
    expect(video.getAttribute('src')).toBe('/api/items/sampleMovie/transcode?start=610&video=copy');
    expect(player().getAttribute('data-mode')).toBe('remux');
    act(() => {
      fireEvent(video, new Event('playing'));
    });
    // A seek problem, not a file this TV can't play: the next play starts direct again.
    expect(localStorage.getItem(NO_DIRECT_KEY)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps a source that started, however slow the rest is', () => {
    stall();
    const { video } = play(sampleMovie);
    act(() => {
      fireEvent(video, new Event('loadeddata'));
      vi.advanceTimersByTime(START_TIMEOUT_MS.direct * 3);
    });
    expect(video.getAttribute('src')).toBe('/api/items/sampleMovie/stream');
  });

  it('falls back on an error event and on a play() the browser refuses', () => {
    const refuse = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockRejectedValueOnce(Object.assign(new Error('no source'), { name: 'NotSupportedError' }));
    const { video, fail } = play(sampleMovie);
    return Promise.resolve()
      .then(() =>
        act(async () => {
          vi.advanceTimersByTime(STREAM_TEARDOWN_MS);
        }),
      )
      .then(() => {
        expect(refuse).toHaveBeenCalled();
        expect(video.getAttribute('src')).toBe(
          '/api/items/sampleMovie/transcode?start=0&video=copy',
        );
        fail(3);
        expect(video.getAttribute('src')).toBe('/api/items/sampleMovie/transcode?start=0');
      });
  });

  it('does not fall back when only autoplay is blocked', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockRejectedValue(
      Object.assign(new Error('gesture'), { name: 'NotAllowedError' }),
    );
    const { video } = play(sampleMovie);
    await act(async () => {});
    expect(video.getAttribute('src')).toBe('/api/items/sampleMovie/stream');
    // Paused by the browser, not loading: the watchdog leaves it alone.
    act(() => {
      fireEvent(video, new Event('canplay'));
      vi.advanceTimersByTime(START_TIMEOUT_MS.direct * 2);
    });
    expect(video.getAttribute('src')).toBe('/api/items/sampleMovie/stream');
  });

  it('starts with the remux when the player lacks the audio codec (AC3)', () => {
    const { video } = play({ ...sampleMovie, container: 'mkv', audioCodec: 'ac3' });
    expect(video.getAttribute('src')).toBe('/api/items/sampleMovie/transcode?start=0&video=copy');
  });

  it('starts with a transcode when the player lacks the video codec (HEVC Main 10)', () => {
    const { video } = play({ ...sampleMovie, videoCodec: 'hevc', videoProfile: 'Main 10' });
    expect(video.getAttribute('src')).toBe('/api/items/sampleMovie/transcode?start=0');
  });

  it('shows what failed, focuses Back, and Try again starts over from the file', () => {
    const { video, fail, press, onClose } = play(sampleMovie);
    fail(4);
    fail(2);
    fail(3);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Couldn’t play Sample Movie');
    expect(alert.textContent).toContain('The video could not be decoded.');
    const tried = within(alert).getByRole('list', { name: 'What was tried' });
    expect(
      within(tried)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      'Original file: The video could not be loaded.',
      'Original video, converted sound: A network error stopped the video.',
      'Fully converted video: The video could not be decoded.',
    ]);
    expect(player().hasAttribute('data-error')).toBe(true);
    expect(focused()).toBe(within(alert).getByRole('button', { name: 'Back' }));

    press('ArrowRight');
    expect(focused()).toBe(within(alert).getByRole('button', { name: 'Try again' }));
    press('Enter');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(video.getAttribute('src')).toBe('/api/items/sampleMovie/stream');

    fail(4);
    fail(4);
    fail(4);
    press('Enter');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes from the error screen with the Back key', () => {
    const { fail, onClose } = play({ ...sampleMovie, videoCodec: 'hevc' });
    fail(4);
    act(() => {
      fireEvent.keyDown(document.activeElement!, { key: 'GoBack', keyCode: 461 });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('progress saving', () => {
  it('saves every 10 s while playing', () => {
    const { saves, tick, advance } = setup(direct, 0);
    tick(9);
    advance(SAVE_EVERY_MS);
    tick(19);
    advance(SAVE_EVERY_MS);
    expect(saves).toEqual([
      ['clip', 9, 600],
      ['clip', 19, 600],
    ]);
  });

  it('saves on pause and not again while paused', () => {
    const { saves, tick, press, advance } = setup(direct);
    tick(33.33);
    press('Enter');
    expect(saves).toEqual([['clip', 33.3, 600]]);
    advance(SAVE_EVERY_MS * 3);
    expect(saves).toHaveLength(1);
  });

  it('saves file positions for a transcode, and the seek target when closed mid-seek', async () => {
    const { saves, tick, press, advance, onClose } = setup(transcode, 300);
    tick(12);
    advance(SAVE_EVERY_MS);
    expect(saves).toEqual([['old', 312, 600]]);
    press('ArrowRight');
    press('Escape');
    await onClose.mock.calls[0][0];
    expect(saves).toEqual([
      ['old', 312, 600],
      ['old', 322, 600],
    ]);
  });

  it('does not save a session that never got going', async () => {
    const { saves, press, onClose } = setup(direct);
    press('Escape');
    await onClose.mock.calls[0][0];
    expect(saves).toEqual([]);
  });

  it('saves the end when the video finishes, then closes', () => {
    const { saves, video, onClose } = setup(direct);
    act(() => {
      fireEvent(video, new Event('ended'));
    });
    expect(saves).toEqual([['clip', 600, 600]]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('subtitles', () => {
  const sub = (id: string, lang: string, label: string): SubtitleTrack => ({
    id,
    lang,
    label,
    format: 'srt',
    url: `/api/items/movie/subtitles/${id}.vtt`,
  });
  const movie: MediaItem = {
    ...direct,
    id: 'movie',
    title: 'Big Orc Adventure',
    subtitles: [sub('en', 'en', 'English'), sub('sr', 'sr', 'Serbian')],
  };
  const vtt = (id: string) =>
    `WEBVTT\n\n00:00:10.000 --> 00:00:14.000\n${id}: Čuješ li ćup?\n\n00:02:10.000 --> 00:02:15.000\n${id}: Kasnije\n`;

  // jsdom has no text tracks: give each <track> a fake one that "loads" once it has a src,
  // with cues at file seconds 10-14 and 130-135.
  const fakes = new WeakMap<
    HTMLTrackElement,
    { mode: string; cues: { startTime: number; endTime: number; line: number | 'auto' }[] }
  >();
  const fake = (el: HTMLTrackElement) => {
    let track = fakes.get(el);
    if (!track) {
      track = {
        mode: 'disabled',
        cues: [
          { startTime: 10, endTime: 14, line: 'auto' },
          { startTime: 130, endTime: 135, line: 'auto' },
        ],
      };
      fakes.set(el, track);
    }
    return track;
  };
  const saved: Record<string, PropertyDescriptor | undefined> = {};

  beforeEach(() => {
    localStorage.clear();
    for (const name of ['track', 'readyState']) {
      saved[name] = Object.getOwnPropertyDescriptor(HTMLTrackElement.prototype, name);
    }
    Object.defineProperties(HTMLTrackElement.prototype, {
      track: {
        configurable: true,
        get(this: HTMLTrackElement) {
          return fake(this);
        },
      },
      readyState: {
        configurable: true,
        get(this: HTMLTrackElement) {
          return this.getAttribute('src') ? 2 : 0;
        },
      },
    });
  });

  afterEach(() => {
    for (const [name, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(HTMLTrackElement.prototype, name, descriptor);
      else delete (HTMLTrackElement.prototype as unknown as Record<string, unknown>)[name];
    }
  });

  const trackEl = (id: string) =>
    document.querySelector(`track[data-track="${id}"]`) as HTMLTrackElement;
  const mode = (id: string) => trackEl(id).track.mode;
  const cueTimes = (id: string) =>
    Array.from(trackEl(id).track.cues ?? []).map((cue) => [cue.startTime, cue.endTime]);
  const flush = () =>
    act(async () => {
      await Promise.resolve();
    });

  function setupMovie(item = movie, startSec = 0) {
    const fetched: string[] = [];
    const view = setup(item, startSec, {
      subtitleText: async (_item, track) => {
        fetched.push(track.id);
        return vtt(track.id);
      },
    });
    return { ...view, fetched };
  }

  const offFor = (...ids: string[]) =>
    localStorage.setItem('orcflix:subtitles-off', JSON.stringify(ids));

  it('turns the first track on by itself when the viewer never chose', async () => {
    const { fetched } = setupMovie();
    await flush();
    expect(fetched).toEqual(['en']);
    expect(mode('en')).toBe('showing');
    expect(trackEl('sr')).toBeNull();
    expect(control('Subtitles: English')).toBeTruthy();
  });

  // The Many Adventures of Winnie the Pooh (MKV, DTS) with its plain MP4 TV version: played as
  // a file from the saved position, its Serbian track as it is (the file's own times, no
  // shift), showing from the start and after a seek.
  it('shows the subtitles on the TV version of an MKV with DTS, unshifted', async () => {
    localStorage.setItem('orcflix:subtitles', 'sr');
    const pooh: MediaItem = {
      ...movie,
      id: 'pooh',
      container: 'mkv',
      videoCodec: 'h264',
      videoProfile: 'High',
      pixFmt: 'yuv420p',
      audioCodec: 'dts',
      playback: 'transcode',
      subtitles: [{ ...sub('sr', 'sr', 'Serbian'), url: '/api/items/pooh/subtitles/sr.vtt' }],
      tv: { url: '/api/items/pooh/tv?v=abc', width: 1792, height: 1080, bitrateKbps: 7300 },
    };
    const lgTv: CanPlayType = (type) => (/avc1|mp4a\.40/.test(type) ? 'probably' : '');
    render(
      <VideoPlayer
        item={pooh}
        startSec={600}
        api={testApi({ source: 'http' })}
        onClose={vi.fn()}
        canPlay={lgTv}
      />,
    );
    await flush();
    const video = document.querySelector('video')!;
    expect(player().getAttribute('data-mode')).toBe('tv');
    expect(video.getAttribute('src')).toBe('/api/items/pooh/tv?v=abc');
    expect(trackEl('sr').getAttribute('src')).toBe('/api/items/pooh/subtitles/sr.vtt');
    expect(mode('sr')).toBe('showing');
    act(() => {
      fireEvent(video, new Event('loadedmetadata'));
      fireEvent(video, new Event('playing'));
    });
    expect(video.currentTime).toBe(600);
    act(() => {
      fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
      vi.advanceTimersByTime(SEEK_COMMIT_MS);
    });
    expect(video.getAttribute('src')).toBe('/api/items/pooh/tv?v=abc');
    expect(trackEl('sr').getAttribute('src')).toBe('/api/items/pooh/subtitles/sr.vtt');
    expect(mode('sr')).toBe('showing');
  });

  // The LG TV logged subtitleMode "showing" at the start and "disabled" 3 s later: every
  // re-render handed <track> a new ref callback, and the old one's cleanup turned it off.
  it('keeps the track showing while the player re-renders', async () => {
    const { tick, press, advance } = setupMovie();
    await flush();
    const el = trackEl('en');
    expect(mode('en')).toBe('showing');
    tick(1);
    tick(2);
    press('ArrowDown');
    advance(CONTROLS_HIDE_MS * 2);
    tick(3);
    expect(trackEl('en')).toBe(el);
    expect(mode('en')).toBe('showing');
  });

  it('starts off, with no <track>, in a video the viewer turned Off', async () => {
    offFor('movie');
    const { fetched } = setupMovie();
    await flush();
    expect(document.querySelectorAll('track')).toHaveLength(0);
    expect(fetched).toEqual([]);
    expect(control('Subtitles: Off')).toBeTruthy();
  });

  // Firefox fails a track shown without a src for good, even once a src is set later.
  it('adds each <track> with its WebVTT src already set and shows it', async () => {
    localStorage.setItem('orcflix:subtitles', 'sr');
    const seen: Array<string | null> = [];
    const observer = new MutationObserver((records) => {
      for (const r of records) {
        for (const node of Array.from(r.addedNodes)) {
          if (node instanceof HTMLTrackElement) {
            seen.push(node.getAttribute('src'));
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    setupMovie();
    await flush();
    observer.disconnect();
    expect(seen).toEqual([`data:text/vtt;charset=utf-8,${encodeURIComponent(vtt('sr'))}`]);
    const el = trackEl('sr');
    expect([el.kind, el.srclang, el.label]).toEqual(['subtitles', 'sr', 'Serbian']);
    expect(mode('sr')).toBe('showing');
    expect(trackEl('en')).toBeNull();
  });

  it('switches between loaded tracks', async () => {
    localStorage.setItem('orcflix:subtitles', 'sr');
    const { press } = setupMovie();
    await flush();
    control('Subtitles: Serbian').focus();
    press('Enter');
    press('ArrowUp');
    press('Enter');
    await flush();
    expect(mode('en')).toBe('showing');
    expect(mode('sr')).toBe('disabled');
  });

  it('picks a language from the picker with Up/Down and Enter, and remembers it', async () => {
    offFor('elsewhere', 'movie');
    const { press, advance, fetched } = setupMovie();
    press('ArrowDown');
    press('ArrowDown');
    press('ArrowDown');
    expect(focused()).toBe(control('Subtitles: Off'));
    press('Enter');
    const list = screen.getByRole('listbox', { name: 'Subtitles' });
    expect(control('Subtitles: Off').getAttribute('aria-expanded')).toBe('true');
    const options = screen.getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual(['Off✓', 'English', 'Serbian']);
    expect(focused()).toBe(screen.getByRole('option', { name: /Off/ }));
    // Left/Right don't seek while choosing.
    press('ArrowRight');
    advance(SEEK_COMMIT_MS);
    expect(position()).toBe('0:00');
    press('ArrowDown');
    press('ArrowDown');
    expect(focused()).toBe(screen.getByRole('option', { name: 'Serbian' }));
    press('Enter');
    expect(list.isConnected).toBe(false);
    expect(focused()).toBe(control('Subtitles: Serbian'));
    expect(localStorage.getItem('orcflix:subtitles')).toBe('sr');
    // Not Off in this video any more.
    expect(localStorage.getItem('orcflix:subtitles-off')).toBe('["elsewhere"]');
    await flush();
    expect(fetched).toEqual(['sr']);
    expect(trackEl('sr').getAttribute('src')).toBe(
      `data:text/vtt;charset=utf-8,${encodeURIComponent(vtt('sr'))}`,
    );
    expect(mode('sr')).toBe('showing');
    expect(trackEl('en')).toBeNull();
  });

  it('turns subtitles off from the picker', async () => {
    localStorage.setItem('orcflix:subtitles', 'en');
    const { press } = setupMovie();
    await flush();
    expect(mode('en')).toBe('showing');
    control('Subtitles: English').focus();
    press('Enter');
    expect(focused()).toBe(screen.getByRole('option', { name: /English/ }));
    press('ArrowUp');
    press('Enter');
    expect(mode('en')).toBe('disabled');
    expect(focused()).toBe(control('Subtitles: Off'));
    // Off is remembered for this video only; the language stays for the others.
    expect(localStorage.getItem('orcflix:subtitles-off')).toBe('["movie"]');
    expect(localStorage.getItem('orcflix:subtitles')).toBe('en');
  });

  it('keeps a video Off next time, and still turns subtitles on in other videos', async () => {
    offFor('movie');
    setupMovie();
    await flush();
    expect(control('Subtitles: Off')).toBeTruthy();
    cleanup();
    const { fetched } = setupMovie({ ...movie, id: 'next' });
    await flush();
    expect(fetched).toEqual(['en']);
    expect(mode('en')).toBe('showing');
  });

  it('closes the picker on Back without closing the player', () => {
    offFor('movie');
    const { press, onClose } = setupMovie();
    control('Subtitles: Off').focus();
    press('Enter');
    press('GoBack', { keyCode: 461 });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(focused()).toBe(control('Subtitles: Off'));
    expect(onClose).not.toHaveBeenCalled();
    press('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the controls up while the picker is open', () => {
    offFor('movie');
    const { press, advance } = setupMovie();
    control('Subtitles: Off').focus();
    press('Enter');
    advance(CONTROLS_HIDE_MS * 2);
    expect(player().hasAttribute('data-controls')).toBe(true);
  });

  it('turns on the remembered language in the next video', async () => {
    localStorage.setItem('orcflix:subtitles', 'sr');
    const { fetched } = setupMovie({
      ...movie,
      id: 'other',
      subtitles: [sub('fr', 'fr', 'French'), sub('sr', 'sr', 'Serbian')],
    });
    await flush();
    expect(fetched).toEqual(['sr']);
    expect(mode('sr')).toBe('showing');
    expect(control('Subtitles: Serbian')).toBeTruthy();
  });

  it('turns on another language in a video without the remembered one', async () => {
    localStorage.setItem('orcflix:subtitles', 'sr');
    const { fetched } = setupMovie({ ...movie, subtitles: [sub('en', 'en', 'English')] });
    await flush();
    expect(fetched).toEqual(['en']);
    expect(mode('en')).toBe('showing');
    expect(localStorage.getItem('orcflix:subtitles')).toBe('sr');
  });

  it('pre-shifts WebVTT cues on resume and remounts a clean <track> after a seek', async () => {
    localStorage.setItem('orcflix:subtitles', 'sr');
    const { press, advance, video, fetched } = setupMovie({ ...movie, playback: 'transcode' }, 120);
    await flush();
    expect(video.getAttribute('src')).toBe('/api/items/movie/transcode?start=120');
    const firstTrack = trackEl('sr');
    expect(document.querySelectorAll('track')).toHaveLength(1);
    const decodeSrc = (el: HTMLTrackElement) =>
      decodeURIComponent((el.getAttribute('src') ?? '').split(',')[1] ?? '');
    // Past cue (10-14 s) is omitted completely; 130-135 s is pre-shifted to 10-15 s.
    const resumedVtt = decodeSrc(firstTrack);
    expect(resumedVtt).not.toContain('Čuješ li ćup?');
    expect(resumedVtt).toContain('00:00:10.000 --> 00:00:15.000\nsr: Kasnije');
    expect(firstTrack.track.mode).toBe('showing');

    // Seeking back to 0 disables & unmounts the old <track> and mounts a fresh one without re-fetching.
    advance(STREAM_RELOAD_COOLDOWN_MS);
    for (let i = 0; i < 11; i++) press('ArrowLeft');
    advance(STREAM_SEEK_COMMIT_MS + STREAM_TEARDOWN_MS);
    expect(video.getAttribute('src')).toBe('/api/items/movie/transcode?start=0');
    const secondTrack = trackEl('sr');
    expect(secondTrack).not.toBe(firstTrack);
    expect(firstTrack.track.mode).toBe('disabled');
    expect(secondTrack.track.mode).toBe('showing');
    expect(document.querySelectorAll('track')).toHaveLength(1);
    expect(fetched).toEqual(['sr']);
    const fullVtt = decodeSrc(secondTrack);
    expect(fullVtt).toContain('00:00:10.000 --> 00:00:14.000\nsr: Čuješ li ćup?');
    expect(fullVtt).toContain('00:02:10.000 --> 00:02:15.000\nsr: Kasnije');
  });

  it('lifts cues over the controls by line where CSS can’t (Firefox)', async () => {
    const supports = vi.spyOn(CSS, 'supports').mockReturnValue(false);
    localStorage.setItem('orcflix:subtitles', 'sr');
    const { advance, press } = setupMovie();
    await flush();
    const lines = () => Array.from(trackEl('sr').track.cues ?? []).map((c) => (c as VTTCue).line);
    expect(lines()).toEqual([LIFTED_LINE, LIFTED_LINE]);
    advance(CONTROLS_HIDE_MS);
    expect(player().hasAttribute('data-controls')).toBe(false);
    expect(lines()).toEqual(['auto', 'auto']);
    press('ArrowDown');
    expect(lines()).toEqual([LIFTED_LINE, LIFTED_LINE]);
    supports.mockRestore();
  });

  it('leaves cue lines to CSS where the WebKit cue box can be moved', async () => {
    const supports = vi.spyOn(CSS, 'supports').mockReturnValue(true);
    localStorage.setItem('orcflix:subtitles', 'sr');
    setupMovie();
    await flush();
    expect(Array.from(trackEl('sr').track.cues ?? []).map((c) => (c as VTTCue).line)).toEqual([
      'auto',
      'auto',
    ]);
    supports.mockRestore();
  });

  it('leaves cues alone for direct play', async () => {
    localStorage.setItem('orcflix:subtitles', 'sr');
    setupMovie(movie, 120);
    await flush();
    expect(cueTimes('sr')).toEqual([
      [10, 14],
      [130, 135],
    ]);
  });
});
