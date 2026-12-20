import { act, cleanup, render, screen } from '@testing-library/react';
import type { MediaItem } from '@orcflix/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testApi } from '../test-api';
import { TV_CHECK_STEP_MS, TvCheck, tvCheckSteps } from './TvCheck';

const base: MediaItem = {
  id: 'x',
  categoryId: 'movies',
  title: 'X',
  kind: 'video',
  posterUrl: '/p',
  durationSec: 5000,
  sizeBytes: 1,
  addedAt: '2026-12-01T00:00:00.000Z',
  playback: 'direct',
};
const film: MediaItem = {
  ...base,
  id: 'pooh',
  title: 'Pooh',
  playback: 'transcode',
  videoCodec: 'h264',
  audioCodec: 'dts',
};
const file: MediaItem = { ...base, id: 'bambi', title: 'Bambi', videoCodec: 'h264' };

const api = testApi({
  continueWatching: async () => [{ item: film, positionSec: 75 }],
  recent: async () => [file, film],
  remuxStart: async () => ({ startSec: 116.2, exact: true }),
});

describe('tvCheckSteps', () => {
  it('plays a file as the baseline, then the film as remux and conversion, MP4 and TS', async () => {
    const steps = await tvCheckSteps(api);
    expect(steps.map((s) => [s.label, s.url, s.seekSec])).toEqual([
      ['File, as it is (Bambi)', '/api/items/bambi/stream', 60],
      ['Remux, MP4 (Pooh)', '/api/items/pooh/transcode?start=116.2&video=copy', undefined],
      ['Converted, MP4 (Pooh)', '/api/items/pooh/transcode?start=116.2', undefined],
      [
        'Remux, TS (Pooh)',
        '/api/items/pooh/transcode?start=116.2&video=copy&container=ts',
        undefined,
      ],
      ['Converted, TS (Pooh)', '/api/items/pooh/transcode?start=116.2&container=ts', undefined],
    ]);
  });
});

describe('TvCheck', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('plays each step under its number and logs what the video did', async () => {
    const sent: Array<[string, Record<string, unknown>]> = [];
    render(<TvCheck api={api} send={(event, data) => sent.push([event, data])} />);
    await act(async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    const video = document.querySelector('video')!;
    expect(screen.getByRole('status').textContent).toBe('1File, as it is (Bambi)');
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(video.getAttribute('src')).toBe('/api/items/bambi/stream');
    act(() => {
      vi.advanceTimersByTime(TV_CHECK_STEP_MS - 300);
    });
    expect(sent[0]).toEqual([
      'tv-check',
      expect.objectContaining({ step: 1, label: 'File, as it is (Bambi)' }),
    ]);
    expect(screen.getByRole('status').textContent).toBe('2Remux, MP4 (Pooh)');
    for (let n = 0; n < 4; n++) {
      act(() => {
        vi.advanceTimersByTime(TV_CHECK_STEP_MS);
      });
    }
    expect(sent.map(([, data]) => data.step)).toEqual([1, 2, 3, 4, 5]);
    expect(screen.getByRole('status').textContent).toContain('Which numbers showed a picture?');
    expect(video.getAttribute('src')).toBeNull();
  });
});
