import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeElement, startDiagnostics } from './diagnostics';

type Sent = [string, Record<string, unknown>];

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

function start() {
  const sent: Sent[] = [];
  const stop = startDiagnostics({ enabled: true, send: (e, d) => sent.push([e, d]) });
  return { sent, stop };
}

describe('TV diagnostics', () => {
  it('reports nothing outside the TV build', () => {
    const send = vi.fn();
    startDiagnostics({ enabled: false, send })();
    expect(send).not.toHaveBeenCalled();
  });

  it('reports the viewport, stage fit and page focus at start', () => {
    const { sent, stop } = start();
    const [event, data] = sent[0];
    expect(event).toBe('boot');
    expect(data).toMatchObject({
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      dpr: window.devicePixelRatio,
      active: 'body',
      app: false,
    });
    expect(typeof data.ua).toBe('string');
    expect(typeof data.hasFocus).toBe('boolean');
    stop();
  });

  it('checks focus after 3 s and 10 s', () => {
    const { sent, stop } = start();
    vi.advanceTimersByTime(10_000);
    expect(sent.filter(([e]) => e === 'focus-check').map(([, d]) => d.afterMs)).toEqual([
      3000, 10000,
    ]);
    stop();
  });

  it('reports the first keys with where focus went and whether the app took them', () => {
    const button = document.createElement('button');
    button.textContent = 'Home';
    document.body.append(button);
    button.focus();
    const { sent, stop } = start();
    window.addEventListener('keydown', (e) => e.preventDefault(), { once: true });
    for (let i = 0; i < 15; i++) {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', keyCode: 40, cancelable: true }),
      );
    }
    vi.advanceTimersByTime(0);
    const keys = sent.filter(([e]) => e === 'key');
    expect(keys).toHaveLength(12);
    expect(keys[0][1]).toMatchObject({
      key: 'ArrowDown',
      keyCode: 40,
      before: 'button "Home"',
      active: 'button "Home"',
      handled: true,
    });
    expect(keys[1][1].handled).toBe(false);
    stop();
  });

  it('stops listening when stopped', () => {
    const { sent, stop } = start();
    stop();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13 }));
    window.dispatchEvent(new FocusEvent('blur'));
    vi.advanceTimersByTime(20_000);
    expect(sent.map(([e]) => e)).toEqual(['boot']);
  });

  it('describes elements briefly', () => {
    const el = document.createElement('button');
    el.className = 'sidebar-item extra';
    el.setAttribute('aria-label', 'Movies');
    expect(describeElement(el)).toBe('button.sidebar-item "Movies"');
    expect(describeElement(document.body)).toBe('body');
    expect(describeElement(null)).toBe('none');
  });
});
