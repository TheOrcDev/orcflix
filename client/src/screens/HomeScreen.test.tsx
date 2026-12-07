import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Category, MediaItem } from '@orcflix/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../App';
import type { OrcflixApi, WatchProgress } from '../data/api';
import { createResources } from '../data/resources';
import { testApi } from '../test-api';

const categories: Category[] = [
  {
    id: 'movies',
    label: 'Movies',
    kind: 'movies',
    icon: 'film',
    posterShape: 'tall',
    itemCount: 14,
  },
  { id: 'gopro', label: 'GoPro', kind: 'media', icon: 'camera', posterShape: 'wide', itemCount: 8 },
  { id: 'empty', label: 'Empty', kind: 'media', icon: 'folder', posterShape: 'wide', itemCount: 0 },
  {
    id: 'clips',
    label: 'Clips',
    kind: 'media',
    icon: 'camera',
    posterShape: 'wide',
    itemCount: 600,
  },
];

function itemsOf(category: Category): MediaItem[] {
  return Array.from({ length: category.itemCount }, (_, i) => ({
    id: `${category.id}-${i + 1}`,
    categoryId: category.id,
    title: `${category.label} ${i + 1}`,
    kind: 'video',
    posterUrl: `/api/items/${category.id}-${i + 1}/poster`,
    durationSec: 5400,
    sizeBytes: 1,
    addedAt: '2026-11-30T00:00:00.000Z',
  }));
}

const byCategory = new Map(categories.map((c) => [c.id, itemsOf(c)]));

function fakeApi(progress: WatchProgress[] = []): OrcflixApi {
  return testApi({
    categories: async () => categories,
    items: async (id) => byCategory.get(id)!,
    recent: async () => [byCategory.get('gopro')![7], byCategory.get('movies')![13]],
    continueWatching: async () => progress,
  });
}

afterEach(cleanup);

async function renderHome(progress?: WatchProgress[]) {
  const user = userEvent.setup();
  await act(async () => {
    render(<App resources={createResources(fakeApi(progress))} />);
  });
  await screen.findByRole('region', { name: 'Featured' });
  return user;
}

const button = (name: string) => screen.getByRole('button', { name });
const focused = () => document.activeElement as HTMLElement;
const rowOf = (el: Element) => el.closest('.home-row')?.getAttribute('data-row');
const video = () => document.querySelector('video')!;
const position = () => screen.getByTestId('player-position').textContent;
const rowEl = (id: string) => document.querySelector(`[data-row="${id}"]`) as HTMLElement;
const heroTitle = () =>
  within(screen.getByRole('region', { name: 'Featured' })).getByRole('heading');

async function enterRows(user: ReturnType<typeof userEvent.setup>) {
  await waitFor(() => expect(focused()).toBe(button('Home')));
  await user.keyboard('{ArrowRight}');
}

describe('Home screen', () => {
  it('shows a row per non-empty category and Recently Added, without an empty Continue Watching', async () => {
    await renderHome();
    const titles = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
    expect(titles).toEqual(['Movies', 'GoPro', 'Clips', 'Recently Added']);
    expect(screen.queryByRole('region', { name: 'Continue Watching' })).toBeNull();
    expect(heroTitle().textContent).toBe('Movies 1');
    expect(button('Play')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
  });

  it('moves Left and Right inside a row and Left from the first poster to the sidebar', async () => {
    const user = await renderHome();
    await enterRows(user);
    expect(focused()).toBe(button('Movies 1'));
    await user.keyboard('{ArrowRight}{ArrowRight}');
    expect(focused()).toBe(button('Movies 3'));
    await user.keyboard('{ArrowLeft}');
    expect(focused()).toBe(button('Movies 2'));
    await user.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(focused()).toBe(button('Home'));
    expect(button('Home').getAttribute('aria-current')).toBe('page');
  });

  it('returns from the sidebar to the same row and poster', async () => {
    const user = await renderHome();
    await enterRows(user);
    await user.keyboard('{ArrowDown}');
    expect(rowOf(focused())).toBe('category-gopro');
    await user.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(focused()).toBe(button('Home'));
    await user.keyboard('{ArrowRight}');
    expect(focused()).toBe(button('GoPro 1'));

    await user.keyboard('{ArrowRight}{ArrowRight}');
    act(() => {
      fireEvent.keyDown(focused(), { key: 'GoBack', keyCode: 461 });
    });
    expect(focused()).toBe(button('Home'));
    await user.keyboard('{ArrowRight}');
    expect(focused()).toBe(button('GoPro 3'));
  });

  it('moves to the nearest tile center between tall and wide rows on every visit', async () => {
    const user = await renderHome();
    await enterRows(user);
    await user.keyboard('{ArrowRight}');
    expect(focused()).toBe(button('Movies 2'));
    await user.keyboard('{ArrowDown}');
    expect(focused()).toBe(button('GoPro 1'));
    await user.keyboard('{ArrowRight}{ArrowUp}');
    expect(focused()).toBe(button('Movies 3'));
    await user.keyboard('{ArrowLeft}{ArrowDown}');
    expect(focused()).toBe(button('GoPro 1'));
  });

  it('goes Up from the first row to the hero buttons and Down back to the poster', async () => {
    const user = await renderHome();
    await enterRows(user);
    await user.keyboard('{ArrowRight}{ArrowRight}{ArrowUp}');
    expect(focused()).toBe(button('Play'));
    // Entering the hero shows the poster that had focus at once, without waiting.
    expect(heroTitle().textContent).toBe('Movies 3');
    await user.keyboard('{ArrowDown}');
    expect(focused()).toBe(button('Movies 3'));
    await user.keyboard('{ArrowUp}{ArrowLeft}');
    expect(focused()).toBe(button('Home'));
    // Right from the sidebar goes back to the hero, where focus was.
    await user.keyboard('{ArrowRight}');
    expect(focused()).toBe(button('Play'));
  });

  it('updates the hero as focus moves, after a short pause', async () => {
    const user = await renderHome();
    await enterRows(user);
    await user.keyboard('{ArrowDown}{ArrowRight}');
    expect(focused()).toBe(button('GoPro 2'));
    await waitFor(() => expect(heroTitle().textContent).toBe('GoPro 2'));
    expect(screen.getByRole('region', { name: 'Featured' }).textContent).toContain('1h 30m');
  });

  it('plays the poster on Enter and the hero item on Play, and Back returns to each', async () => {
    const user = await renderHome();
    await enterRows(user);
    await user.keyboard('{ArrowRight}{Enter}');
    expect(screen.getByRole('region', { name: 'Playing Movies 2' })).toBeTruthy();
    expect(video().getAttribute('src')).toBe('/api/items/movies-2/stream');
    expect(position()).toBe('0:00');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('region', { name: 'Playing Movies 2' })).toBeNull();
    expect(focused()).toBe(button('Movies 2'));
    await user.keyboard('{ArrowUp}');
    await waitFor(() => expect(heroTitle().textContent).toBe('Movies 2'));
    expect(focused()).toBe(button('Play'));
    await user.keyboard('{Enter}');
    expect(screen.getByRole('region', { name: 'Playing Movies 2' })).toBeTruthy();
    await user.keyboard('{Backspace}');
    expect(focused()).toBe(button('Play'));
  });

  it('virtualizes long rows', async () => {
    const user = await renderHome();
    await enterRows(user);
    await user.keyboard('{ArrowDown}{ArrowDown}');
    const clips = () => document.querySelectorAll('[data-row="category-clips"] .poster').length;
    expect(clips()).toBeLessThan(30);
    await user.keyboard('{End}');
    expect(focused()).toBe(button('Clips 600'));
    expect(clips()).toBeLessThan(30);
    await user.keyboard('{Home}');
    expect(focused()).toBe(button('Clips 1'));
  });

  it('shows Continue Watching first and Resume in the hero when there is progress', async () => {
    const movie = byCategory.get('movies')![2];
    const user = await renderHome([{ item: movie, positionSec: 1800 }]);
    expect(screen.getAllByRole('heading', { level: 2 })[0].textContent).toBe('Continue Watching');
    expect(heroTitle().textContent).toBe('Movies 3');
    expect(screen.getByRole('region', { name: 'Featured' }).textContent).toContain('1h left');
    await enterRows(user);
    expect(rowOf(focused())).toBe('continue');
    await user.keyboard('{ArrowUp}');
    expect(focused()).toBe(button('Resume'));
    await user.keyboard('{Enter}');
    expect(screen.getByRole('region', { name: 'Playing Movies 3' })).toBeTruthy();
    expect(position()).toBe('30:00');
    act(() => {
      fireEvent(video(), new Event('loadedmetadata'));
    });
    expect(video().currentTime).toBe(1800);
    await user.keyboard('{Escape}');
    expect(focused()).toBe(button('Resume'));
    await user.keyboard('{ArrowRight}');
    expect(focused()).toBe(button('Play from start'));
    await user.keyboard('{Enter}');
    expect(position()).toBe('0:00');
  });

  it('keeps mixed rows wide while the hero follows the focused item’s category shape', async () => {
    const movie = byCategory.get('movies')![2];
    const clip = byCategory.get('gopro')![1];
    const user = await renderHome([
      { item: movie, positionSec: 1800 },
      { item: clip, positionSec: 1200 },
    ]);
    const hero = screen.getByRole('region', { name: 'Featured' });
    expect(hero.getAttribute('data-shape')).toBe('tall');
    expect(hero.querySelector('.hero-poster')?.getAttribute('src')).toBe(movie.posterUrl);
    expect(rowEl('continue').style.getPropertyValue('--poster-width')).toBe('320px');
    expect(rowEl('continue').hasAttribute('data-mixed')).toBe(true);
    expect(rowEl('recent').hasAttribute('data-mixed')).toBe(true);
    expect(rowEl('category-movies').style.getPropertyValue('--poster-height')).toBe('264px');
    await enterRows(user);
    await user.keyboard('{ArrowRight}');
    await waitFor(() => expect(hero.getAttribute('data-shape')).toBe('wide'));
    expect(hero.querySelector('.hero-poster')).toBeNull();
  });

  it('resumes from a Continue Watching poster', async () => {
    const movie = byCategory.get('movies')![2];
    const user = await renderHome([{ item: movie, positionSec: 1800 }]);
    await enterRows(user);
    expect(rowOf(focused())).toBe('continue');
    expect(focused().getAttribute('aria-label')).toBe('Movies 3');
    await user.keyboard('{Enter}');
    expect(position()).toBe('30:00');
  });

  it('saves progress on Back and refreshes Continue Watching, keeping focus', async () => {
    const saved: WatchProgress[] = [];
    const api = fakeApi();
    const user = userEvent.setup();
    await act(async () => {
      render(
        <App
          resources={createResources({
            ...api,
            continueWatching: async () => [...saved],
            saveProgress: async (id, positionSec) => {
              const item = [...byCategory.values()].flat().find((i) => i.id === id)!;
              saved.push({ item, positionSec });
            },
          })}
        />,
      );
    });
    await screen.findByRole('region', { name: 'Featured' });
    await enterRows(user);
    await user.keyboard('{ArrowDown}{ArrowRight}{Enter}');
    act(() => {
      video().currentTime = 754;
      fireEvent(video(), new Event('timeupdate'));
    });
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.getAllByRole('heading', { level: 2 })[0].textContent).toBe('Continue Watching'),
    );
    expect(saved.map((p) => [p.item.id, p.positionSec])).toEqual([['gopro-2', 754]]);
    expect(focused()).toBe(
      within(rowEl('category-gopro')).getByRole('button', { name: 'GoPro 2' }),
    );
  });

  it('still opens the full grid for a category', async () => {
    const user = await renderHome();
    button('GoPro').focus();
    await act(async () => {
      await user.keyboard('{Enter}');
    });
    await waitFor(() => expect(focused().closest('.poster-grid')).not.toBeNull());
    expect(screen.queryByRole('region', { name: 'Featured' })).toBeNull();
  });
});
