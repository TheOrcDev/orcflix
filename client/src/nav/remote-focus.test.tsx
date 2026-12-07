import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Category, MediaItem } from '@orcflix/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../App';
import { createResources } from '../data/resources';
import { testApi } from '../test-api';
import { isNavKey } from './remote-focus';

const categories: Category[] = [
  {
    id: 'movies',
    label: 'Movies',
    kind: 'movies',
    icon: 'film',
    posterShape: 'tall',
    itemCount: 8,
  },
  { id: 'gopro', label: 'GoPro', kind: 'media', icon: 'camera', posterShape: 'wide', itemCount: 4 },
];

const itemsOf = (category: Category): MediaItem[] =>
  Array.from({ length: category.itemCount }, (_, i) => ({
    id: `${category.id}-${i + 1}`,
    categoryId: category.id,
    title: `${category.label} ${i + 1}`,
    kind: 'video',
    posterUrl: `/api/items/${category.id}-${i + 1}/poster`,
    sizeBytes: 1,
    addedAt: '2026-01-01T00:00:00.000Z',
    playback: 'direct',
  }));

const api = testApi({
  categories: async () => categories,
  items: async (id) => itemsOf(categories.find((c) => c.id === id)!),
});

afterEach(cleanup);

async function renderApp(introMs?: number) {
  const user = userEvent.setup();
  await act(async () => {
    render(<App resources={createResources(api)} introMs={introMs} />);
  });
  await screen.findByRole('navigation', { name: 'Categories' });
  return user;
}

const sidebarItem = (name: string) => screen.getByRole('button', { name });
const focused = () => document.activeElement as HTMLElement;

describe('remote focus on the TV', () => {
  it('starts on Home in the sidebar, Up/Down through the entries, Right into Home, Left back', async () => {
    const user = await renderApp();
    await waitFor(() => expect(focused()).toBe(sidebarItem('Home')));
    await user.keyboard('{ArrowDown}');
    expect(focused()).toBe(sidebarItem('Movies'));
    await user.keyboard('{ArrowDown}');
    expect(focused()).toBe(sidebarItem('GoPro'));
    await user.keyboard('{ArrowUp}{ArrowUp}');
    expect(focused()).toBe(sidebarItem('Home'));
    await user.keyboard('{ArrowRight}');
    await waitFor(() => expect(focused().closest('.content')).not.toBeNull());
    expect(focused().closest('.home-rows')).not.toBeNull();
    await user.keyboard('{ArrowLeft}');
    expect(focused()).toBe(sidebarItem('Home'));
  });

  it('goes back to the sidebar on the webOS Back key (461) from the content', async () => {
    const user = await renderApp();
    await waitFor(() => expect(focused()).toBe(sidebarItem('Home')));
    await user.keyboard('{ArrowDown}{Enter}');
    await waitFor(() => expect(focused().closest('.poster-grid')).not.toBeNull());
    act(() => {
      fireEvent.keyDown(focused(), { key: 'GoBack', keyCode: 461 });
    });
    expect(focused()).toBe(sidebarItem('Movies'));
  });

  it('takes the sidebar when an arrow arrives with only the page focused, by keyCode too', async () => {
    await renderApp();
    await waitFor(() => expect(focused()).toBe(sidebarItem('Home')));
    act(() => focused().blur());
    expect(focused()).toBe(document.body);
    // Old webOS Chromium: no usable `key`, only the keyCode.
    act(() => {
      fireEvent.keyDown(document.body, { key: 'Unidentified', keyCode: 40 });
    });
    expect(focused()).toBe(sidebarItem('Home'));
  });

  it('takes the sidebar when the page gets focus back with nothing in the app focused', async () => {
    await renderApp();
    await waitFor(() => expect(focused()).toBe(sidebarItem('Home')));
    act(() => focused().blur());
    act(() => {
      window.dispatchEvent(new FocusEvent('focus'));
    });
    await waitFor(() => expect(focused()).toBe(sidebarItem('Home')));
  });

  it('leaves focus where it was when the page gets focus back', async () => {
    const user = await renderApp();
    await waitFor(() => expect(focused()).toBe(sidebarItem('Home')));
    await user.keyboard('{ArrowDown}');
    act(() => {
      window.dispatchEvent(new FocusEvent('focus'));
    });
    await new Promise((ok) => setTimeout(ok, 10));
    expect(focused()).toBe(sidebarItem('Movies'));
  });

  it('keeps focus when the pointer clicks an empty part of the app', async () => {
    await renderApp();
    await waitFor(() => expect(focused()).toBe(sidebarItem('Home')));
    const logo = screen.getByRole('img', { name: 'OrcFlix' });
    // A prevented mousedown does not move focus to the body.
    expect(fireEvent.mouseDown(logo)).toBe(false);
    expect(fireEvent.mouseDown(sidebarItem('Movies'))).toBe(true);
  });

  it('puts focus back in the sidebar when the start screen leaves, if it was lost meanwhile', async () => {
    await renderApp(30);
    expect(screen.getByTestId('start-screen')).toBeTruthy();
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    await waitFor(() => expect(screen.queryByTestId('start-screen')).toBeNull(), {
      timeout: 3000,
    });
    expect(focused()).toBe(sidebarItem('Home'));
  });

  it('recognises arrows and OK by key, or by keyCode when the key is missing', () => {
    expect(isNavKey({ key: 'ArrowUp', keyCode: 38 })).toBe(true);
    expect(isNavKey({ key: 'Enter', keyCode: 13 })).toBe(true);
    expect(isNavKey({ key: 'Unidentified', keyCode: 39 })).toBe(true);
    expect(isNavKey({ key: '', keyCode: 13 })).toBe(true);
    expect(isNavKey({ key: 'a', keyCode: 65 })).toBe(false);
    expect(isNavKey({ key: 'GoBack', keyCode: 461 })).toBe(false);
    expect(isNavKey({ key: 'EnterKey', keyCode: 0 })).toBe(false);
  });
});
