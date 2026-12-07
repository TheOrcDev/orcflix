import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Category, MediaItem, Series, SeriesSummary } from '@orcflix/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../App';
import { createResources } from '../data/resources';
import { testApi } from '../test-api';

const cartoons: Category = {
  id: 'cartoons',
  label: 'Kids Corner',
  kind: 'movies',
  icon: 'heart',
  posterShape: 'tall',
  itemCount: 7,
};

const movie = (id: string): MediaItem => ({
  id,
  categoryId: 'cartoons',
  title: id,
  kind: 'video',
  posterUrl: `/api/items/${id}/poster`,
  sizeBytes: 1,
  addedAt: '2026-11-01T00:00:00.000Z',
  playback: 'direct',
  durationSec: 5400,
});

const episode = (season: number, number: number, title?: string): MediaItem => {
  const label = `S${season} E${number}${title ? ` · ${title}` : ''}`;
  return {
    ...movie(`knight-${season}-${number}`),
    title: `Moss Knight – ${label}`,
    durationSec: 1320,
    episode: {
      seriesId: 'knight',
      seriesTitle: 'Moss Knight',
      season,
      seasonLabel: `Season ${season}`,
      number,
      ...(title && { episodeTitle: title }),
      label,
    },
  };
};

const summary: SeriesSummary = {
  kind: 'series',
  id: 'knight',
  categoryId: 'cartoons',
  title: 'Moss Knight',
  year: 2001,
  posterUrl: '/api/items/knight/poster?shape=tall&v=3.abc',
  addedAt: '2026-11-02T00:00:00.000Z',
  seasonCount: 2,
  episodeCount: 5,
};

const seasons = [
  [episode(1, 1, 'The Beginning'), episode(1, 2, 'The Princess'), episode(1, 3)],
  [episode(2, 1, 'Knight Returns'), episode(2, 2)],
];

function seriesWith(progress: Series['progress'], upNext: Series['upNext']): Series {
  return {
    ...summary,
    seasons: seasons.map((episodes, i) => ({ number: i + 1, label: `Season ${i + 1}`, episodes })),
    progress,
    upNext,
  };
}

let current = seriesWith(
  {
    'knight-1-1': { positionSec: 1320, durationSec: 1320, finished: true },
    'knight-1-2': { positionSec: 300, durationSec: 1320, finished: false },
  },
  { itemId: 'knight-1-2', positionSec: 300 },
);

const api = testApi({
  categories: async () => [cartoons],
  items: async () => [movie('Amber'), ...seasons.flat(), movie('Zephyr')],
  tiles: async () => [movie('Amber'), summary, movie('Zephyr')],
  recentTiles: async () => [summary, movie('Amber')],
  series: async (id) => {
    if (id !== 'knight') throw new Error('unknown series');
    return current;
  },
});

afterEach(cleanup);

const focused = () => document.activeElement as HTMLElement;
const button = (name: string | RegExp) => screen.getByRole('button', { name });

async function renderApp() {
  const user = userEvent.setup();
  await act(async () => {
    render(<App resources={createResources(api)} />);
  });
  await screen.findByRole('navigation', { name: 'Categories' });
  return user;
}

async function press(user: ReturnType<typeof userEvent.setup>, keys: string) {
  await act(async () => {
    await user.keyboard(keys);
  });
}

async function openSeries(user: ReturnType<typeof userEvent.setup>) {
  button('Kids Corner').focus();
  await press(user, '{Enter}');
  await waitFor(() => expect(focused().closest('.poster-grid')).not.toBeNull());
  await press(user, '{ArrowRight}');
  expect(focused()).toBe(button('Moss Knight'));
  await press(user, '{Enter}');
  await screen.findByRole('heading', { name: 'Moss Knight', level: 1 });
}

const episodeNames = () =>
  within(screen.getByRole('list', { name: /episodes$/ }))
    .getAllByRole('button')
    .map((b) => b.querySelector('.series-episode-label')?.textContent);

describe('Series in a category grid', () => {
  it('shows a series as one tile among the movies, with its episode count', async () => {
    const user = await renderApp();
    button('Kids Corner').focus();
    await press(user, '{Enter}');
    await waitFor(() => expect(focused().closest('.poster-grid')).not.toBeNull());
    const names = [...document.querySelectorAll('.poster-grid .poster')].map((el) =>
      el.getAttribute('aria-label'),
    );
    expect(names).toEqual(['Amber', 'Moss Knight', 'Zephyr']);
    expect(button('Moss Knight').classList).toContain('poster-series');
    expect(button('Moss Knight').textContent).toContain('5');
  });
});

describe('Series screen', () => {
  it('opens on Enter with the series, its seasons and the episodes of the season up next', async () => {
    const user = await renderApp();
    await openSeries(user);
    expect(screen.getByText('2 seasons · 5 episodes')).toBeTruthy();
    // Focus starts on Resume (the episode in progress).
    await waitFor(() => expect(focused()).toBe(button('Resume S1 E2')));
    expect(button('Play from start')).toBeTruthy();
    const seasonButtons = within(screen.getByRole('group', { name: 'Seasons' })).getAllByRole(
      'button',
    );
    expect(seasonButtons.map((b) => [b.textContent, b.getAttribute('aria-pressed')])).toEqual([
      ['Season 1', 'true'],
      ['Season 2', 'false'],
    ]);
    expect(episodeNames()).toEqual(['S1 E1 · The Beginning', 'S1 E2 · The Princess', 'S1 E3']);
    expect(button(/^S1 E1 · The Beginning/).getAttribute('aria-label')).toBe(
      'S1 E1 · The Beginning, 22m, Watched',
    );
    expect(button(/^S1 E2 · The Princess/).getAttribute('aria-label')).toBe(
      'S1 E2 · The Princess, 22m, 17m left',
    );
  });

  it('moves with the remote: actions, seasons (Left/Right switch), episodes, sidebar', async () => {
    const user = await renderApp();
    await openSeries(user);
    await waitFor(() => expect(focused()).toBe(button('Resume S1 E2')));
    await press(user, '{ArrowRight}');
    expect(focused()).toBe(button('Play from start'));
    await press(user, '{ArrowDown}');
    expect(focused()).toBe(button('Season 1'));
    await press(user, '{ArrowRight}');
    expect(focused()).toBe(button('Season 2'));
    expect(button('Season 2').getAttribute('aria-pressed')).toBe('true');
    expect(episodeNames()).toEqual(['S2 E1 · Knight Returns', 'S2 E2']);
    await press(user, '{ArrowDown}');
    expect(focused()).toBe(button(/^S2 E1 · Knight Returns/));
    await press(user, '{ArrowDown}{ArrowDown}'); // stays on the last episode
    expect(focused()).toBe(button(/^S2 E2/));
    await press(user, '{ArrowUp}{ArrowUp}');
    expect(focused()).toBe(button('Season 2'));
    await press(user, '{ArrowUp}');
    expect(focused()).toBe(button('Resume S1 E2'));
    // Left from the first button goes to the sidebar; Right comes back to the same button.
    await press(user, '{ArrowLeft}');
    expect(focused()).toBe(button('Kids Corner'));
    await press(user, '{ArrowRight}');
    expect(focused()).toBe(button('Resume S1 E2'));
    // Left from an episode goes to the sidebar too, and Right returns to that episode.
    await press(user, '{ArrowDown}{ArrowDown}{ArrowDown}');
    expect(focused()).toBe(button(/^S2 E2/));
    await press(user, '{ArrowLeft}');
    expect(focused()).toBe(button('Kids Corner'));
    await press(user, '{ArrowRight}');
    expect(focused()).toBe(button(/^S2 E2/));
  });

  it('plays an episode (resuming a started one) and Back returns to it', async () => {
    const user = await renderApp();
    await openSeries(user);
    await waitFor(() => expect(focused()).toBe(button('Resume S1 E2')));
    await press(user, '{Enter}');
    await screen.findByRole('region', { name: 'Playing Moss Knight – S1 E2 · The Princess' });
    expect(screen.getByTestId('player-position').textContent).toBe('5:00');
    act(() => {
      fireEvent.keyDown(focused(), { key: 'GoBack', keyCode: 461 });
    });
    await waitFor(() => expect(focused()).toBe(button('Resume S1 E2')));

    await press(user, '{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}'); // Season 1, E1, E2, E3
    expect(focused()).toBe(button(/^S1 E3/));
    await press(user, '{Enter}');
    await screen.findByRole('region', { name: 'Playing Moss Knight – S1 E3' });
    expect(screen.getByTestId('player-position').textContent).toBe('0:00');
    act(() => {
      fireEvent.keyDown(focused(), { key: 'GoBack', keyCode: 461 });
    });
    await waitFor(() => expect(focused()).toBe(button(/^S1 E3/)));
  });

  it('Back goes to the grid, on the series tile', async () => {
    const user = await renderApp();
    await openSeries(user);
    await waitFor(() => expect(focused()).toBe(button('Resume S1 E2')));
    await press(user, '{Escape}');
    await waitFor(() => expect(focused()).toBe(button('Moss Knight')));
    expect(screen.queryByRole('heading', { name: 'Moss Knight', level: 1 })).toBeNull();
    // Back again: the sidebar, as everywhere.
    await press(user, '{Escape}');
    expect(focused()).toBe(button('Kids Corner'));
  });

  it('opens from a Home row and returns to it; a series hero offers Episodes', async () => {
    const user = await renderApp();
    await waitFor(() => expect(focused()).toBe(button('Home')));
    await press(user, '{ArrowRight}');
    await waitFor(() => expect(focused().closest('.home-row')).not.toBeNull());
    expect(focused().getAttribute('aria-label')).toBe('Amber');
    await press(user, '{ArrowRight}');
    expect(focused().getAttribute('aria-label')).toBe('Moss Knight');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Episodes' })).toBeTruthy());
    await press(user, '{Enter}');
    await screen.findByRole('heading', { name: 'Moss Knight', level: 1 });
    await press(user, '{Escape}');
    await waitFor(() => expect(focused().getAttribute('aria-label')).toBe('Moss Knight'));
    expect(focused().closest('.home-row')).not.toBeNull();
  });

  it('starts with Play on the first episode when nothing was watched', async () => {
    const saved = current;
    current = seriesWith({}, { itemId: 'knight-1-1', positionSec: 0 });
    try {
      const user = await renderApp();
      await openSeries(user);
      await waitFor(() => expect(focused()).toBe(button('Play S1 E1')));
      expect(screen.queryByRole('button', { name: 'Play from start' })).toBeNull();
    } finally {
      current = saved;
    }
  });
});

describe('Next episode', () => {
  it('offers the next season’s first episode at the end, plays it, and Back lands on it', async () => {
    const user = await renderApp();
    await openSeries(user);
    await waitFor(() => expect(focused()).toBe(button('Resume S1 E2')));
    await press(user, '{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}'); // Season 1, E1, E2, E3
    await press(user, '{Enter}');
    await screen.findByRole('region', { name: 'Playing Moss Knight – S1 E3' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next episode' })).toBeTruthy());

    act(() => {
      fireEvent(document.querySelector('video')!, new Event('ended'));
    });
    const panel = await screen.findByRole('region', { name: 'Up next' });
    expect(panel.textContent).toContain('S2 E1 · Knight Returns');
    await waitFor(() => expect(focused().textContent).toBe('Play next episode'));
    await press(user, '{Enter}');
    await screen.findByRole('region', { name: 'Playing Moss Knight – S2 E1 · Knight Returns' });
    expect(document.querySelector('video')?.getAttribute('src')).toBe(
      '/api/items/knight-2-1/stream',
    );

    act(() => {
      fireEvent.keyDown(focused(), { key: 'GoBack', keyCode: 461 });
    });
    await waitFor(() => expect(focused()).toBe(button(/^S2 E1 · Knight Returns/)));
    expect(button('Season 2').getAttribute('aria-pressed')).toBe('true');
  });
});

describe('Episodes on Home', () => {
  it('resumes an episode from Continue Watching, with its 16:9 frame in the hero', async () => {
    const withProgress = testApi({
      ...api,
      continueWatching: async () => [
        { item: seasons[0][1], positionSec: 300, durationSec: 1320, upNext: false },
      ],
    });
    const user = userEvent.setup();
    await act(async () => {
      render(<App resources={createResources(withProgress)} />);
    });
    await screen.findByRole('navigation', { name: 'Categories' });
    await waitFor(() => expect(focused()).toBe(button('Home')));
    await press(user, '{ArrowRight}');
    await waitFor(() =>
      expect(focused().getAttribute('aria-label')).toBe('Moss Knight – S1 E2 · The Princess'),
    );
    await waitFor(() =>
      expect(screen.getByRole('region', { name: 'Featured' }).getAttribute('data-shape')).toBe(
        'wide',
      ),
    );
    await press(user, '{Enter}');
    await screen.findByRole('region', { name: 'Playing Moss Knight – S1 E2 · The Princess' });
    expect(screen.getByTestId('player-position').textContent).toBe('5:00');
  });
});

describe('A series still uploading', () => {
  it('keeps the selected season when a season turns up before it on reload', async () => {
    const saved = current;
    const s3 = episode(3, 1, 'Late');
    const partial = (withSeason2: boolean): Series => ({
      ...summary,
      seasonCount: withSeason2 ? 3 : 2,
      seasons: [
        { number: 1, label: 'Season 1', episodes: seasons[0] },
        ...(withSeason2 ? [{ number: 2, label: 'Season 2', episodes: seasons[1] }] : []),
        { number: 3, label: 'Season 3', episodes: [s3] },
      ],
      progress: {},
      upNext: { itemId: 'knight-1-1', positionSec: 0 },
    });
    current = partial(false);
    try {
      const user = await renderApp();
      await openSeries(user);
      await waitFor(() => expect(focused()).toBe(button('Play S1 E1')));
      await press(user, '{ArrowDown}{ArrowRight}');
      expect(focused()).toBe(button('Season 3'));
      await press(user, '{ArrowDown}');
      expect(focused()).toBe(button(/^S3 E1 · Late/));
      await press(user, '{Enter}');
      await screen.findByRole('region', { name: 'Playing Moss Knight – S3 E1 · Late' });

      current = partial(true); // Season 2 landed meanwhile
      act(() => {
        fireEvent.keyDown(focused(), { key: 'GoBack', keyCode: 461 });
      });
      await waitFor(() =>
        expect(
          within(screen.getByRole('group', { name: 'Seasons' }))
            .getAllByRole('button')
            .map((b) => b.textContent),
        ).toEqual(['Season 1', 'Season 2', 'Season 3']),
      );
      expect(button('Season 3').getAttribute('aria-pressed')).toBe('true');
      expect(focused()).toBe(button(/^S3 E1 · Late/));
    } finally {
      current = saved;
    }
  });
});
