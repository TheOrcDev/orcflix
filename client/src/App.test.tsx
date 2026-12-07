import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Category, MediaItem } from '@orcflix/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from './App';
import type { OrcflixApi } from './data/api';
import { createResources } from './data/resources';
import { testApi } from './test-api';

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
    sizeBytes: 1,
    addedAt: '2026-01-01T00:00:00.000Z',
    playback: category.id === 'movies' && i === 13 ? 'transcode' : 'direct',
  }));
}

const fakeApi: OrcflixApi = testApi({
  categories: async () => categories,
  items: async (id) => itemsOf(categories.find((c) => c.id === id)!),
});

afterEach(cleanup);

async function renderApp() {
  const user = userEvent.setup();
  await act(async () => {
    render(<App resources={createResources(fakeApi)} />);
  });
  await screen.findByRole('navigation', { name: 'Categories' });
  return user;
}

const sidebarItem = (name: string) => screen.getByRole('button', { name });
const poster = (name: string) => screen.getByRole('button', { name });
const focused = () => document.activeElement as HTMLElement;

async function openCategory(user: ReturnType<typeof userEvent.setup>, name: string) {
  sidebarItem(name).focus();
  // Opening a category suspends while its items load.
  await act(async () => {
    await user.keyboard('{Enter}');
  });
  await waitFor(() => expect(focused().closest('.poster-grid')).not.toBeNull());
}

describe('TV shell navigation', () => {
  it('lists Home and the API categories (no Settings), with Home selected and focused', async () => {
    await renderApp();
    expect(screen.getByRole('img', { name: 'OrcFlix' })).toBeTruthy();
    const labels = screen
      .getAllByRole('button')
      .filter((el) => el.classList.contains('sidebar-item'))
      .map((el) => el.textContent);
    expect(labels).toEqual(['Home', 'Movies', 'GoPro', 'Clips']);
    await waitFor(() => expect(focused()).toBe(sidebarItem('Home')));
    expect(sidebarItem('Home').getAttribute('aria-current')).toBe('page');
  });

  it('moves through the sidebar with Up and Down without opening anything', async () => {
    const user = await renderApp();
    await waitFor(() => expect(focused()).toBe(sidebarItem('Home')));
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(focused()).toBe(sidebarItem('GoPro'));
    await user.keyboard('{ArrowUp}');
    expect(focused()).toBe(sidebarItem('Movies'));
    expect(sidebarItem('Home').hasAttribute('data-selected')).toBe(true);
    expect(sidebarItem('Movies').hasAttribute('data-selected')).toBe(false);
  });

  it('opens a category with Enter and focuses its first poster', async () => {
    const user = await renderApp();
    await openCategory(user, 'Movies');
    expect(screen.getByRole('heading', { name: 'Movies' })).toBeTruthy();
    expect(focused()).toBe(poster('Movies 1'));
    expect(sidebarItem('Movies').getAttribute('aria-current')).toBe('page');
    expect(sidebarItem('Home').hasAttribute('aria-current')).toBe(false);
  });

  it('moves through the grid by item and by row of six', async () => {
    const user = await renderApp();
    await openCategory(user, 'Movies');
    await user.keyboard('{ArrowRight}{ArrowRight}');
    expect(focused()).toBe(poster('Movies 3'));
    await user.keyboard('{ArrowDown}');
    expect(focused()).toBe(poster('Movies 9'));
    await user.keyboard('{ArrowDown}');
    // The last row holds 13 and 14 only, so Down lands on the last item.
    expect(focused()).toBe(poster('Movies 14'));
    await user.keyboard('{ArrowUp}');
    expect(focused()).toBe(poster('Movies 8'));
    await user.keyboard('{ArrowLeft}');
    expect(focused()).toBe(poster('Movies 7'));
  });

  it('stops at the right edge of a row instead of wrapping', async () => {
    const user = await renderApp();
    await openCategory(user, 'Movies');
    await user.keyboard('{ArrowRight>5/}');
    expect(focused()).toBe(poster('Movies 6'));
    await user.keyboard('{ArrowRight}');
    expect(focused()).toBe(poster('Movies 6'));
  });

  it('goes Left from the first column to the sidebar and Right back to the same poster', async () => {
    const user = await renderApp();
    await openCategory(user, 'Movies');
    await user.keyboard('{ArrowDown}{ArrowRight}');
    expect(focused()).toBe(poster('Movies 8'));
    await user.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(focused()).toBe(sidebarItem('Movies'));
    // The open category stays highlighted while focus is in the sidebar.
    expect(sidebarItem('Movies').getAttribute('aria-current')).toBe('page');
    expect(sidebarItem('Movies').hasAttribute('data-selected')).toBe(true);
    await user.keyboard('{ArrowDown}');
    expect(focused()).toBe(sidebarItem('GoPro'));
    expect(sidebarItem('Movies').hasAttribute('data-selected')).toBe(true);
    await user.keyboard('{ArrowRight}');
    expect(focused()).toBe(poster('Movies 7'));
  });

  it('remembers the poster per category when switching back and forth', async () => {
    const user = await renderApp();
    await openCategory(user, 'Movies');
    await user.keyboard('{ArrowRight}{ArrowRight}{ArrowRight}');
    expect(focused()).toBe(poster('Movies 4'));
    await openCategory(user, 'GoPro');
    expect(focused()).toBe(poster('GoPro 1'));
    await openCategory(user, 'Movies');
    expect(focused()).toBe(poster('Movies 4'));
  });

  it.each([
    ['webOS Back (461)', { key: 'GoBack', keyCode: 461 }],
    ['Escape', { key: 'Escape', keyCode: 27 }],
    ['Backspace', { key: 'Backspace', keyCode: 8 }],
  ])('returns to the sidebar on %s', async (_name, init) => {
    const user = await renderApp();
    await openCategory(user, 'GoPro');
    await user.keyboard('{ArrowRight}');
    act(() => {
      fireEvent.keyDown(focused(), init);
    });
    expect(focused()).toBe(sidebarItem('GoPro'));
    await user.keyboard('{ArrowRight}');
    expect(focused()).toBe(poster('GoPro 2'));
  });

  it('renders only part of a long list and scrolls focus through it', async () => {
    const user = await renderApp();
    await openCategory(user, 'Clips');
    expect(document.querySelectorAll('.poster').length).toBeLessThan(120);
    await user.keyboard('{End}');
    expect(focused()).toBe(poster('Clips 600'));
    await user.keyboard('{ArrowUp}{PageUp}');
    expect(focused()).toBe(poster('Clips 576'));
    expect(document.querySelectorAll('.poster').length).toBeLessThan(120);
    await user.keyboard('{Home}');
    expect(focused()).toBe(poster('Clips 1'));
  });

  it('plays a poster on Enter and returns focus to it on Back', async () => {
    const user = await renderApp();
    await openCategory(user, 'GoPro');
    await user.keyboard('{ArrowRight}{Enter}');
    const player = screen.getByRole('region', { name: 'Playing GoPro 2' });
    expect(player.querySelector('video')?.getAttribute('src')).toBe('/api/items/gopro-2/stream');
    // The screens underneath can't take focus while the player is up.
    expect(document.querySelector('.shell')?.hasAttribute('inert')).toBe(true);
    expect(focused()).toBe(screen.getByRole('button', { name: 'Pause' }));
    act(() => {
      fireEvent.keyDown(focused(), { key: 'GoBack', keyCode: 461 });
    });
    expect(screen.queryByRole('region', { name: 'Playing GoPro 2' })).toBeNull();
    expect(document.querySelector('.shell')?.hasAttribute('inert')).toBe(false);
    expect(focused()).toBe(poster('GoPro 2'));
    await user.keyboard('{ArrowRight}');
    expect(focused()).toBe(poster('GoPro 3'));
  });

  it('plays transcode items from /transcode', async () => {
    const user = await renderApp();
    await openCategory(user, 'Movies');
    await user.keyboard('{End}{Enter}');
    expect(document.querySelector('video')?.getAttribute('src')).toBe(
      '/api/items/movies-14/transcode?start=0',
    );
  });
});
