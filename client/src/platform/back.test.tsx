import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import type { Category } from '@orcflix/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { createResources } from '../data/resources';
import { testApi } from '../test-api';

const categories: Category[] = [
  {
    id: 'movies',
    label: 'Movies',
    kind: 'movies',
    icon: 'film',
    posterShape: 'tall',
    itemCount: 0,
  },
];

const BACK = { key: 'GoBack', keyCode: 461 };

type PalmWindow = Window & { PalmSystem?: { platformBack: () => void } };

afterEach(() => {
  cleanup();
  delete (window as PalmWindow).PalmSystem;
});

async function renderApp() {
  await act(async () => {
    render(
      <App
        resources={createResources(
          testApi({ categories: async () => categories, items: async () => [] }),
        )}
      />,
    );
  });
  await waitFor(() => expect(document.activeElement?.closest('.sidebar')).not.toBeNull());
  return document.activeElement as HTMLElement;
}

describe('Back on the root screen (sidebar)', () => {
  it('hands Back to webOS (platformBack) on the TV', async () => {
    const platformBack = vi.fn();
    (window as PalmWindow).PalmSystem = { platformBack };
    const focused = await renderApp();
    act(() => {
      fireEvent.keyDown(focused, BACK);
    });
    expect(platformBack).toHaveBeenCalledOnce();
  });

  it('stays put in a desktop browser', async () => {
    const focused = await renderApp();
    act(() => {
      fireEvent.keyDown(focused, BACK);
    });
    expect(document.activeElement).toBe(focused);
  });
});
