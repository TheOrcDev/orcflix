import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { MediaItem, Series } from '@orcflix/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextEpisode, type NextEpisode } from '../screens/episodes';
import { testApi } from '../test-api';
import { UP_NEXT_SEC } from './UpNext';
import { VideoPlayer } from './VideoPlayer';

const ep = (id: string, label: string): MediaItem => ({
  id,
  categoryId: 'cartoons',
  title: `Moss Knight – ${label}`,
  kind: 'video',
  posterUrl: `/api/items/${id}/poster`,
  durationSec: 1320,
  sizeBytes: 1,
  addedAt: '2026-11-30T00:00:00.000Z',
  playback: 'direct',
  episode: { seriesId: 'knight', seriesTitle: 'Moss Knight', seasonLabel: 'x', label },
});

describe('nextEpisode', () => {
  const series = {
    seasons: [
      { number: 1, label: 'Season 1', episodes: [ep('a', 'S1 E1'), ep('b', 'S1 E2')] },
      { number: 2, label: 'Season 2', episodes: [ep('c', 'S2 E1')] },
      { label: 'Specials', episodes: [ep('d', 'Pilot'), ep('e', 'Making of')] },
    ],
    progress: { c: { positionSec: 200, durationSec: 1320, finished: false } },
  } as unknown as Series;
  const next = (id: string) => {
    const n = nextEpisode(series, id);
    return n && [n.item.id, n.startSec];
  };

  it('goes on in the season, then to the next season, at a started one’s position', () => {
    expect(next('a')).toEqual(['b', 0]);
    expect(next('b')).toEqual(['c', 200]);
  });

  it('skips seasons that are not there yet', () => {
    const partial = {
      seasons: [
        { number: 1, label: 'Season 1', episodes: [ep('a', 'S1 E1'), ep('c', 'S1 E3')] },
        { number: 3, label: 'Season 3', episodes: [ep('x', 'S3 E2')] },
      ],
      progress: {},
    } as unknown as Series;
    expect(nextEpisode(partial, 'a')?.item.id).toBe('c');
    expect(nextEpisode(partial, 'c')?.item.id).toBe('x');
    expect(nextEpisode(partial, 'x')).toBeNull();
  });

  it('stops at the last season (no Specials) and inside Specials', () => {
    expect(next('c')).toBeNull();
    expect(next('d')).toEqual(['e', 0]);
    expect(next('e')).toBeNull();
    expect(next('nope')).toBeNull();
  });
});

describe('VideoPlayer with a next episode', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  const current = ep('s1e3', 'S1 E3');
  const following: NextEpisode = { item: ep('s2e1', 'S2 E1 · Knight Returns'), startSec: 0 };

  async function setup(next: NextEpisode | null = following) {
    const onClose = vi.fn<(saved: Promise<void>) => void>();
    const onNext = vi.fn<(next: NextEpisode, saved: Promise<void>) => void>();
    const saves: number[] = [];
    const api = testApi({
      saveProgress: async (_id, positionSec) => {
        saves.push(positionSec);
      },
    });
    render(
      <VideoPlayer
        item={current}
        startSec={0}
        api={api}
        onClose={onClose}
        next={Promise.resolve(next)}
        onNext={onNext}
      />,
    );
    await act(async () => {}); // the next episode's promise
    const video = document.querySelector('video')!;
    const end = () =>
      act(() => {
        video.currentTime = 1320;
        fireEvent(video, new Event('timeupdate'));
        fireEvent(video, new Event('ended'));
      });
    const key = (k: string, init: { keyCode?: number } = {}) =>
      act(() => {
        const target = document.activeElement!;
        if (fireEvent.keyDown(target, { key: k, ...init }) && k === 'Enter') {
          fireEvent.click(target);
        }
      });
    return { onClose, onNext, saves, end, key };
  }

  it('offers Next episode in the controls', async () => {
    const { onNext, key } = await setup();
    key('ArrowDown');
    key('ArrowDown');
    key('ArrowDown');
    key('ArrowDown');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Next episode');
    key('Enter');
    expect(onNext).toHaveBeenCalledTimes(1);
    expect(onNext.mock.calls[0][0]).toBe(following);
  });

  it('shows Up next at the end and plays it after the countdown', async () => {
    const { onNext, onClose, saves, end } = await setup();
    end();
    const panel = screen.getByRole('region', { name: 'Up next' });
    expect(panel.textContent).toContain(`Next episode in ${UP_NEXT_SEC} s`);
    expect(panel.textContent).toContain('S2 E1 · Knight Returns');
    expect(document.activeElement?.textContent).toBe('Play next episode');
    expect(saves).toContain(1320); // the ended one is saved as finished
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(panel.textContent).toContain(`Next episode in ${UP_NEXT_SEC - 3} s`);
    expect(onNext).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime((UP_NEXT_SEC - 3) * 1000);
    });
    expect(onNext).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('plays it at once on Enter; Back or Close leaves the player instead', async () => {
    const first = await setup();
    first.end();
    first.key('Enter');
    expect(first.onNext).toHaveBeenCalledTimes(1);
    cleanup();

    const second = await setup();
    second.end();
    second.key('GoBack', { keyCode: 461 });
    expect(second.onClose).toHaveBeenCalled();
    expect(second.onNext).not.toHaveBeenCalled();
    cleanup();

    const third = await setup();
    third.end();
    third.key('ArrowRight');
    expect(document.activeElement?.textContent).toBe('Close');
    third.key('Enter');
    expect(third.onClose).toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(UP_NEXT_SEC * 1000);
    });
    expect(third.onNext).not.toHaveBeenCalled();
  });

  it('closes at the end when there is no next episode', async () => {
    const { onClose, onNext, end } = await setup(null);
    expect(screen.queryByRole('button', { name: 'Next episode' })).toBeNull();
    end();
    expect(onClose).toHaveBeenCalled();
    expect(onNext).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: 'Up next' })).toBeNull();
  });
});
