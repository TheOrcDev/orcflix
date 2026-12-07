import { describe, expect, it } from 'bun:test';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { MediaActivity } from './media/activity.js';

describe('GET /api/health', () => {
  it('returns ok', async () => {
    const { app } = buildApp(loadConfig({}));
    const res = await app.request('/api/health');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe('ok');
  });
});

describe('media activity', () => {
  it('counts stream, transcode and TV rendition requests, not other routes', async () => {
    let now = 0;
    const activity = new MediaActivity(30_000, () => now);
    const { app } = buildApp(loadConfig({}), { source: null, activity });
    await app.request('/api/items/x');
    await app.request('/api/items/x/poster');
    expect(activity.active).toBe(false);
    for (const route of ['stream', 'transcode', 'tv']) {
      now += 60_000;
      expect(activity.active).toBe(false);
      await app.request(`/api/items/x/${route}`);
      expect(activity.active).toBe(true);
    }
  });
});

describe('SERVER_ENGINE', () => {
  it('is node:http unless set to bun', () => {
    expect(loadConfig({}).serverEngine).toBe('node');
    expect(loadConfig({ SERVER_ENGINE: 'bun' }).serverEngine).toBe('bun');
    expect(loadConfig({ SERVER_ENGINE: 'other' }).serverEngine).toBe('node');
  });
});
