import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Category } from '@orcflix/shared';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { createResources } from '../data/resources';
import { testApi } from '../test-api';
import { EXIT_MS, INTRO_MS, REDUCED_INTRO_MS, StartScreen } from './StartScreen';

// No sound ships with OrcFlix (an optional local file); these tests use a stand-in URL.
vi.mock('./intro-sound', () => ({ INTRO_SOUND: '/assets/intro.m4a' }));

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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const startScreen = () => screen.queryByTestId('start-screen');
const flush = () =>
  act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

function setReducedMotion(reduce: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: reduce && query.includes('prefers-reduced-motion: reduce'),
    media: query,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
}

async function renderApp(load: Promise<Category[]>, introMs?: number) {
  const resources = createResources(testApi({ categories: () => load }));
  await act(async () => {
    render(<App resources={resources} introMs={introMs} />);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  setReducedMotion(false);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Start screen', () => {
  it('keeps the letterbox grey until it leaves, then calls onGone once gone', async () => {
    document.documentElement.setAttribute('data-booting', '');
    const onGone = vi.fn();
    const { rerender } = render(<StartScreen status="loading" minMs={0} onGone={onGone} />);
    await advance(100);
    expect(document.documentElement.hasAttribute('data-booting')).toBe(true);
    rerender(<StartScreen status="ready" minMs={0} onGone={onGone} />);
    await flush();
    expect(document.documentElement.hasAttribute('data-booting')).toBe(false);
    expect(onGone).not.toHaveBeenCalled();
    await advance(EXIT_MS);
    expect(startScreen()).toBeNull();
    expect(onGone).toHaveBeenCalledOnce();
  });

  it('preloads the intro sound and plays it once as the O lands, even in Strict Mode', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play');
    const { container } = render(
      <StrictMode>
        <StartScreen status="ready" minMs={INTRO_MS} />
      </StrictMode>,
    );
    const audio = container.querySelector('audio');
    expect(audio?.preload).toBe('auto');
    expect(audio?.src).toContain('/assets/intro.m4a');

    await advance(1149);
    expect(play).not.toHaveBeenCalled();
    await advance(1);
    expect(play).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document.body, { key: 'Enter' });
    await advance(INTRO_MS + EXIT_MS);
    expect(startScreen()).toBeNull();
    expect(container.querySelector('audio')).toBe(audio);
    expect(audio?.paused).toBe(false);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('is silent without an intro sound (none ships with OrcFlix)', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play');
    const { container } = render(<StartScreen status="loading" minMs={INTRO_MS} sound="" />);
    expect(container.querySelector('audio')).toBeNull();
    await advance(INTRO_MS);
    expect(play).not.toHaveBeenCalled();
  });

  it('swallows autoplay rejection without retrying', async () => {
    const play = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockRejectedValueOnce(new DOMException('Autoplay blocked', 'NotAllowedError'));
    await renderApp(Promise.resolve(categories), INTRO_MS);

    await advance(1150);
    expect(play).toHaveBeenCalledTimes(1);
    expect(startScreen()?.className).not.toContain('is-leaving');

    await advance(INTRO_MS - 1150);
    await advance(EXIT_MS);
    expect(startScreen()).toBeNull();
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('shows the logo on boot and waits for the data, even after its minimum time', async () => {
    const load = deferred<Category[]>();
    await renderApp(load.promise, INTRO_MS);
    expect(startScreen()?.getAttribute('aria-busy')).toBe('true');
    expect(startScreen()?.querySelectorAll('.start-letter')).toHaveLength(7);
    await advance(INTRO_MS * 2);
    expect(startScreen()?.className).not.toContain('is-leaving');

    load.resolve(categories);
    await flush();
    expect(startScreen()?.className).toContain('is-leaving');
    expect(screen.getByRole('navigation', { name: 'Categories' })).toBeTruthy();
    await advance(EXIT_MS);
    expect(startScreen()).toBeNull();
  });

  it('plays the whole intro when the data comes first', async () => {
    await renderApp(Promise.resolve(categories), INTRO_MS);
    await flush();
    await advance(INTRO_MS - 100);
    expect(startScreen()?.className).not.toContain('is-leaving');
    await advance(100);
    expect(startScreen()?.className).toContain('is-leaving');
    await advance(EXIT_MS);
    expect(startScreen()).toBeNull();
  });

  it('skips the rest of the intro on a key once the data is there, and eats that key', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play');
    const load = deferred<Category[]>();
    await renderApp(load.promise, INTRO_MS);
    const onKey = vi.fn();
    window.addEventListener('keydown', onKey);
    // Before the data: keys do nothing.
    fireEvent.keyDown(document.body, { key: 'Enter' });
    await flush();
    expect(startScreen()?.className).not.toContain('is-leaving');

    load.resolve(categories);
    await flush();
    fireEvent.keyDown(document.body, { key: 'GoBack', keyCode: 461 });
    await flush();
    expect(startScreen()?.className).toContain('is-leaving');
    expect(onKey).not.toHaveBeenCalled();
    window.removeEventListener('keydown', onKey);
    await advance(INTRO_MS);
    expect(play).not.toHaveBeenCalled();
  });

  it('shows a still logo with a short minimum time for reduced motion', async () => {
    setReducedMotion(true);
    await renderApp(Promise.resolve(categories));
    await flush();
    // The default minimum time is 0 under test; reduced motion is a class and a shorter intro.
    expect(startScreen()?.className).toContain('is-reduced');
    cleanup();

    const play = vi.spyOn(HTMLMediaElement.prototype, 'play');
    await renderApp(Promise.resolve(categories), REDUCED_INTRO_MS);
    await flush();
    expect(startScreen()?.className).toContain('is-reduced');
    await advance(0);
    expect(play).toHaveBeenCalledTimes(1);
    await advance(REDUCED_INTRO_MS);
    expect(startScreen()?.className).toContain('is-leaving');
  });

  it('gives way to the load error instead of staying up', async () => {
    const load = deferred<Category[]>();
    await renderApp(load.promise, INTRO_MS);
    load.reject(new Error('server down'));
    await flush();
    expect(startScreen()?.className).toContain('is-leaving');
    expect(screen.getByRole('alert').textContent).toContain('server down');
    await advance(EXIT_MS);
    expect(startScreen()).toBeNull();
  });
});
