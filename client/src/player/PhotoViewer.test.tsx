import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Category, MediaItem } from '@orcflix/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../App';
import { createResources } from '../data/resources';
import { testApi } from '../test-api';

const photos: Category = {
  id: 'photos',
  label: 'Photos',
  icon: 'image',
  kind: 'media',
  posterShape: 'wide',
  itemCount: 3,
};

const items: MediaItem[] = [1, 2, 3].map((n) => ({
  id: `photo-${n}`,
  categoryId: 'photos',
  title: `Photo ${n}`,
  kind: 'photo',
  posterUrl: `/api/items/photo-${n}/poster`,
  sizeBytes: 1,
  addedAt: '2026-11-30T00:00:00.000Z',
}));

afterEach(cleanup);

const focused = () => document.activeElement as HTMLElement;
const image = () => screen.getByRole('img', { name: /^Photo \d$/ });

describe('PhotoViewer', () => {
  it('shows a photo full screen, steps with Left/Right and returns to its poster on Back', async () => {
    const user = userEvent.setup();
    await act(async () => {
      render(
        <App
          resources={createResources(
            testApi({ categories: async () => [photos], items: async () => items }),
          )}
        />,
      );
    });
    const sidebarItem = await screen.findByRole('button', { name: 'Photos' });
    sidebarItem.focus();
    await act(async () => {
      await user.keyboard('{Enter}');
    });
    await waitFor(() => expect(focused().getAttribute('aria-label')).toBe('Photo 1'));
    await user.keyboard('{ArrowRight}');
    expect(focused().getAttribute('aria-label')).toBe('Photo 2');
    await act(async () => {
      await user.keyboard('{Enter}');
    });

    const viewer = await screen.findByRole('region', { name: 'Photo Photo 2' });
    expect(focused()).toBe(viewer);
    expect(image().getAttribute('src')).toBe('/api/items/photo-2/stream');
    expect(viewer.textContent).toContain('2 / 3');
    await user.keyboard('{ArrowRight}');
    expect(image().getAttribute('alt')).toBe('Photo 3');
    expect(viewer.textContent).toContain('3 / 3');
    await user.keyboard('{ArrowRight}');
    expect(image().getAttribute('alt')).toBe('Photo 3');
    await user.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(image().getAttribute('alt')).toBe('Photo 1');

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('region', { name: /^Photo Photo/ })).toBeNull();
    expect(focused().getAttribute('aria-label')).toBe('Photo 2');
    expect(focused().closest('.poster-grid')).not.toBeNull();
  });
});
