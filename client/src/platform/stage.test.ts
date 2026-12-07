import { describe, expect, it } from 'vitest';
import { computeStageFit, fitStage, STAGE_HEIGHT, STAGE_WIDTH, viewportInStage } from './stage';

const uniform = (scale: number, x = 0, y = 0) => ({ scale, scaleX: scale, scaleY: scale, x, y });

describe('computeStageFit', () => {
  it('is 1:1 on a 1920x1080 screen', () => {
    expect(computeStageFit(1920, 1080)).toEqual(uniform(1));
  });

  it('scales down to 16:9 viewports exactly', () => {
    expect(computeStageFit(1280, 720)).toEqual(uniform(2 / 3));
    expect(computeStageFit(960, 540)).toEqual(uniform(0.5));
    expect(computeStageFit(1536, 864)).toEqual(uniform(0.8));
  });

  it('scales up on 4K', () => {
    expect(computeStageFit(3840, 2160)).toEqual(uniform(2));
  });

  it('letterboxes a taller viewport (bars top and bottom)', () => {
    const fit = computeStageFit(1024, 768);
    expect(fit.scale).toBeCloseTo(1024 / 1920);
    expect(fit.x).toBe(0);
    expect(fit.y).toBe(96); // (768 - 576) / 2
  });

  it('pillarboxes a wider viewport (bars left and right)', () => {
    const fit = computeStageFit(2560, 1080);
    expect(fit.scale).toBe(1);
    expect(fit.x).toBe(320);
    expect(fit.y).toBe(0);
  });

  it('never spills past an odd viewport', () => {
    for (const [w, h] of [
      [1366, 768],
      [1536, 864],
      [1023, 767],
      [801, 1203],
    ]) {
      const { scaleX, scaleY, x, y } = computeStageFit(w, h);
      expect(x + 1920 * scaleX).toBeLessThanOrEqual(w + 1e-9);
      expect(y + 1080 * scaleY).toBeLessThanOrEqual(h + 1e-9);
    }
  });

  it('falls back to 1:1 without a size', () => {
    expect(computeStageFit(0, 0)).toEqual(uniform(1));
  });

  // A centred stage left 1-3 px bars of the letterbox colour there (the grey line at the top).
  it.each([
    [1280, 722],
    [1280, 721],
    [1280, 719],
    [1919, 1080],
    [1366, 768],
    [1920, 1086],
  ])('fills %ix%i exactly, with no bars', (w, h) => {
    const fit = computeStageFit(w, h);
    expect(fit.x).toBe(0);
    expect(fit.y).toBe(0);
    expect(STAGE_WIDTH * fit.scaleX).toBeCloseTo(w, 9);
    expect(STAGE_HEIGHT * fit.scaleY).toBeCloseTo(h, 9);
    expect(Math.abs(fit.scaleX / fit.scaleY - 1)).toBeLessThanOrEqual(0.01);
  });

  it('still letterboxes a viewport more than 1% off 16:9, with whole-pixel offsets', () => {
    const fit = computeStageFit(1920, 1013); // a browser toolbar taking 67 px
    expect(fit.scaleX).toBe(fit.scaleY);
    expect(fit.y).toBe(0);
    expect(fit.x).toBe(Math.floor((1920 - 1920 * (1013 / 1080)) / 2));
    expect(Number.isInteger(fit.x)).toBe(true);
  });
});

describe('viewportInStage', () => {
  it('is the stage on a 16:9 screen', () => {
    expect(viewportInStage(1280, 720)).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
  });

  it('reaches into the letterbox bars', () => {
    const view = viewportInStage(1024, 768);
    expect(view.x).toBe(0);
    expect(view.y).toBeCloseTo(-180);
    expect(view.width).toBeCloseTo(1920);
    expect(view.height).toBeCloseTo(1440);
  });

  it('reaches into the pillarbox bars', () => {
    expect(viewportInStage(2560, 1080)).toEqual({ x: -320, y: 0, width: 2560, height: 1080 });
  });

  it('is the stage when a near-16:9 viewport is filled', () => {
    const view = viewportInStage(1280, 722);
    expect(view.x).toBe(0);
    expect(view.y).toBe(0);
    expect(view.width).toBeCloseTo(1920, 9);
    expect(view.height).toBeCloseTo(1080, 9);
  });
});

describe('fitStage', () => {
  it('sets the CSS variables and follows resizes', () => {
    const root = document.createElement('div');
    const win = {
      innerWidth: 1280,
      innerHeight: 720,
      listeners: new Map<string, () => void>(),
      addEventListener(type: string, fn: () => void) {
        this.listeners.set(type, fn);
      },
      removeEventListener(type: string) {
        this.listeners.delete(type);
      },
    };
    const stop = fitStage(win as unknown as Window, root);
    expect(root.style.getPropertyValue('--stage-scale')).toBe(String(2 / 3));
    win.innerHeight = 722;
    win.listeners.get('resize')!();
    expect(root.style.getPropertyValue('--stage-scale-x')).toBe(String(2 / 3));
    expect(root.style.getPropertyValue('--stage-scale-y')).toBe(String(722 / 1080));
    expect(root.style.getPropertyValue('--stage-y')).toBe('0px');
    win.innerWidth = 1024;
    win.innerHeight = 768;
    win.listeners.get('resize')!();
    expect(root.style.getPropertyValue('--stage-y')).toBe('96px');
    stop();
    expect(win.listeners.size).toBe(0);
  });
});
