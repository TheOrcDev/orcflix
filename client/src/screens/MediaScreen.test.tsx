import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Album, Category, MediaItem } from '@orcflix/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../App';
import { createResources } from '../data/resources';
import { testApi } from '../test-api';

const categories: Category[] = [
  {
    id: 'movies',
    label: 'Movies',
    kind: 'movies',
    icon: 'film',
    posterShape: 'wide',
    itemCount: 1,
  },
  { id: 'gopro', label: 'GoPro', kind: 'media', icon: 'camera', posterShape: 'wide', itemCount: 6 },
  {
    id: 'cartoons',
    label: 'Cartoons',
    kind: 'movies',
    icon: 'smile',
    posterShape: 'wide',
    itemCount: 1,
  },
  {
    id: 'photos',
    label: 'Photos',
    kind: 'media',
    icon: 'image',
    posterShape: 'wide',
    itemCount: 0,
  },
];

const item = (id: string, kind: 'video' | 'photo', categoryId = 'gopro'): MediaItem => ({
  id,
  categoryId,
  title: id,
  kind,
  posterUrl: `/api/items/${id}/poster`,
  sizeBytes: 1,
  addedAt: '2026-11-30T00:00:00.000Z',
  ...(kind === 'video' ? { playback: 'direct' as const, durationSec: 30 } : {}),
});

// GoPro/          GOPR0001 (video), Beach (photo), 2024 Hike/
// GoPro/2024 Hike/  GX01 (video), Summit, Lake, Peak (photos), Day 2/
// GoPro/2024 Hike/Day 2/  Camp (photo)
const top: Album = {
  id: '',
  categoryId: 'gopro',
  name: 'GoPro',
  breadcrumb: [{ id: '', name: 'GoPro' }],
  albums: [{ id: 'hike', name: '2024 Hike', itemCount: 5, coverUrl: '/api/items/GX01/poster' }],
  items: [item('GOPR0001', 'video'), item('Beach', 'photo')],
};
const hike: Album = {
  id: 'hike',
  categoryId: 'gopro',
  name: '2024 Hike',
  breadcrumb: [
    { id: '', name: 'GoPro' },
    { id: 'hike', name: '2024 Hike' },
  ],
  albums: [{ id: 'day2', name: 'Day 2', itemCount: 1, coverUrl: '/api/items/Camp/poster' }],
  items: [
    item('GX01', 'video'),
    item('Summit', 'photo'),
    item('Lake', 'photo'),
    item('Peak', 'photo'),
  ],
};
const day2: Album = {
  id: 'day2',
  categoryId: 'gopro',
  name: 'Day 2',
  breadcrumb: [...hike.breadcrumb, { id: 'day2', name: 'Day 2' }],
  albums: [],
  items: [item('Camp', 'photo')],
};
const albums = new Map([
  ['', top],
  ['hike', hike],
  ['day2', day2],
]);

const api = testApi({
  categories: async () => categories,
  items: async (id) =>
    id === 'gopro'
      ? [...top.items, ...hike.items, ...day2.items]
      : id === 'photos'
        ? []
        : [item(`${id}-1`, 'video', id)],
  album: async (categoryId, albumId) => {
    if (categoryId !== 'gopro') throw new Error('not used');
    return albums.get(albumId)!;
  },
});

afterEach(cleanup);

const focused = () => document.activeElement as HTMLElement;
const tile = (name: string) => screen.getByRole('button', { name });
const tileNames = () =>
  [...document.querySelectorAll('.poster-grid .poster')].map((el) => el.getAttribute('aria-label'));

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

async function openGoPro(user: ReturnType<typeof userEvent.setup>) {
  screen.getByRole('button', { name: 'GoPro' }).focus();
  await press(user, '{Enter}');
  await waitFor(() => expect(focused().closest('.poster-grid')).not.toBeNull());
}

describe('Sidebar sections', () => {
  it('lists movie categories, then media categories under their own label', async () => {
    await renderApp();
    const [main, media] = screen.getAllByRole('list');
    const names = (list: HTMLElement) =>
      within(list)
        .getAllByRole('button')
        .map((b) => b.textContent);
    expect(names(main)).toEqual(['Home', 'Movies', 'Cartoons']);
    expect(media).toBe(screen.getByRole('list', { name: 'Media' }));
    expect(names(media)).toEqual(['GoPro', 'Photos']);
  });

  it('moves through both groups with Up/Down', async () => {
    const user = await renderApp();
    await waitFor(() => expect(focused().textContent).toBe('Home'));
    await press(user, '{ArrowDown}{ArrowDown}{ArrowDown}');
    expect(focused().textContent).toBe('GoPro');
    await press(user, '{ArrowUp}');
    expect(focused().textContent).toBe('Cartoons');
  });
});

describe('Media category', () => {
  it('shows albums, videos and photos in one grid', async () => {
    const user = await renderApp();
    await openGoPro(user);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('GoPro');
    expect(screen.getByText('1 album · 2 items')).toBeTruthy();
    expect(tileNames()).toEqual(['2024 Hike', 'GOPR0001', 'Beach']);
    expect(tile('2024 Hike').classList).toContain('poster-album');
    expect(tile('2024 Hike').textContent).toContain('5');
    expect(tile('GOPR0001').classList).toContain('poster-video');
    expect(tile('Beach').classList).toContain('poster-photo');
    expect(focused()).toBe(tile('2024 Hike'));
  });

  it('opens albums with Enter, shows the breadcrumb and goes up with Back', async () => {
    const user = await renderApp();
    await openGoPro(user);
    await press(user, '{Enter}');
    await waitFor(() => expect(tileNames()).toEqual(['Day 2', 'GX01', 'Summit', 'Lake', 'Peak']));
    const crumbs = within(screen.getByRole('navigation', { name: 'Breadcrumb' }))
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(crumbs).toEqual(['GoPro', '2024 Hike']);
    await waitFor(() => expect(focused()).toBe(tile('Day 2')));

    await press(user, '{Enter}');
    await waitFor(() => expect(tileNames()).toEqual(['Camp']));
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Day 2');

    // Back goes up one album and lands on the album it came from.
    await press(user, '{Escape}');
    await waitFor(() => expect(focused()).toBe(tile('Day 2')));
    await press(user, '{Escape}');
    await waitFor(() => expect(focused()).toBe(tile('2024 Hike')));
    expect(screen.queryByRole('navigation', { name: 'Breadcrumb' })).toBeNull();
    // At the top, Back goes to the sidebar as everywhere else.
    await press(user, '{Escape}');
    expect(focused()).toBe(screen.getByRole('button', { name: 'GoPro' }));
  });

  it('opens a photo in the viewer; Left/Right go through the album’s photos only', async () => {
    const user = await renderApp();
    await openGoPro(user);
    await press(user, '{Enter}');
    await waitFor(() => expect(focused()).toBe(tile('Day 2')));
    await press(user, '{ArrowRight}{ArrowRight}{ArrowRight}'); // Day 2, GX01, Summit -> Lake
    expect(focused()).toBe(tile('Lake'));
    await press(user, '{Enter}');
    const viewer = await screen.findByRole('region', { name: 'Photo Lake' });
    expect(viewer.textContent).toContain('2 / 3');
    await press(user, '{ArrowRight}');
    expect(screen.getByRole('img', { name: 'Peak' })).toBeTruthy();
    await press(user, '{ArrowRight}'); // the last photo: stays
    expect(screen.getByRole('img', { name: 'Peak' })).toBeTruthy();
    await press(user, '{ArrowLeft}{ArrowLeft}');
    expect(screen.getByRole('img', { name: 'Summit' })).toBeTruthy();
    expect(viewer.textContent).toContain('1 / 3');
    await press(user, '{Escape}');
    expect(screen.queryByRole('region', { name: /^Photo / })).toBeNull();
    expect(focused()).toBe(tile('Lake'));
  });

  it('plays a video from the grid in the player', async () => {
    const user = await renderApp();
    await openGoPro(user);
    await press(user, '{ArrowRight}');
    expect(focused()).toBe(tile('GOPR0001'));
    await press(user, '{Enter}');
    await screen.findByRole('region', { name: 'Playing GOPR0001' });
    expect(document.querySelector('video')?.getAttribute('src')).toBe('/api/items/GOPR0001/stream');
    act(() => {
      fireEvent.keyDown(focused(), { key: 'GoBack', keyCode: 461 });
    });
    expect(screen.queryByRole('region', { name: 'Playing GOPR0001' })).toBeNull();
    expect(focused()).toBe(tile('GOPR0001'));
  });

  it('says so when a media category is empty', async () => {
    const empty = testApi({
      categories: async () => categories,
      album: async (categoryId) => ({
        id: '',
        categoryId,
        name: 'Photos',
        breadcrumb: [{ id: '', name: 'Photos' }],
        albums: [],
        items: [],
      }),
    });
    const user = userEvent.setup();
    await act(async () => {
      render(<App resources={createResources(empty)} />);
    });
    screen.getByRole('button', { name: 'Photos' }).focus();
    await press(user, '{Enter}');
    expect(await screen.findByText('Nothing here yet.')).toBeTruthy();
  });
});
