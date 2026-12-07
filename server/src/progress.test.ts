import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ContinueWatching, MediaItem, PlaybackProgress } from '@orcflix/shared';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { buildApp, type OrcflixApp } from './app.js';
import { loadConfig, type Config } from './config.js';
import { writeFakeLibrary } from './dev/fake-media.js';
import { isFinished } from './progress.js';

let root: string;
let config: Config;
let app: OrcflixApp;
let a: MediaItem;
let b: MediaItem;
let c: MediaItem;

const req = (target: OrcflixApp, url: string, init?: RequestInit) => target.app.request(url, init);
const put = (target: OrcflixApp, id: string, body: unknown) =>
  req(target, `/api/items/${id}/progress`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'orcflix-progress-'));
  const media = path.join(root, 'media');
  await writeFakeLibrary(
    media,
    ['A', 'B', 'C'].map((t, i) => ({
      rel: `Movies/${t}.mp4`,
      kind: 'video' as const,
      pattern: 'testsrc',
      seconds: 1,
      ageDays: i + 1,
    })),
    { width: 64, height: 36 },
  );
  config = loadConfig({ MEDIA_ROOT: media, DATA_DIR: path.join(root, 'data') });
  app = buildApp(config, { overrides: {} });
  const items = (await (await req(app, '/api/categories/movies/items')).json()) as MediaItem[];
  [a, b, c] = ['A', 'B', 'C'].map((t) => items.find((i) => i.title === t)!);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('isFinished', () => {
  it('uses 95%, and the last 2 minutes for videos over 20 minutes', () => {
    expect(isFinished(94, 100)).toBe(false);
    expect(isFinished(95, 100)).toBe(true);
    // 30 minutes: 95% is 90 s from the end, the 2-minute rule kicks in earlier.
    expect(isFinished(1800 - 121, 1800)).toBe(false);
    expect(isFinished(1800 - 120, 1800)).toBe(true);
    // 15 minutes: only 95%.
    expect(isFinished(900 - 120, 900)).toBe(false);
    // A 10-minute clip: 2 minutes left is still 80%, not finished.
    expect(isFinished(480, 600)).toBe(false);
    expect(isFinished(0, 0)).toBe(false);
  });
});

describe('progress API', () => {
  it('returns null before anything is saved, 404 for unknown items', async () => {
    const res = await req(app, `/api/items/${a.id}/progress`);
    expect(res.status).toBe(200);
    expect(await res.json()).toBeNull();
    expect((await req(app, '/api/items/nope/progress')).status).toBe(404);
    expect((await put(app, 'nope', { positionSec: 1, durationSec: 10 })).status).toBe(404);
  });

  it('saves and reads back a position', async () => {
    const res = await put(app, a.id, { positionSec: 1234.56, durationSec: 5400 });
    expect(res.status).toBe(200);
    const saved = (await res.json()) as PlaybackProgress;
    expect(saved).toMatchObject({
      itemId: a.id,
      positionSec: 1234.6,
      durationSec: 5400,
      finished: false,
    });
    expect(new Date(saved.updatedAt).toISOString()).toBe(saved.updatedAt);
    const got = (await (await req(app, `/api/items/${a.id}/progress`)).json()) as PlaybackProgress;
    expect(got).toEqual(saved);
  });

  it('rejects bad bodies with 400', async () => {
    for (const body of [
      {},
      { positionSec: -1, durationSec: 10 },
      { positionSec: 5, durationSec: 0 },
      { positionSec: '5', durationSec: 10 },
      { positionSec: 5 },
    ]) {
      expect((await put(app, a.id, body)).status).toBe(400);
    }
    const bad = await req(app, `/api/items/${a.id}/progress`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: 'not json',
    });
    expect(bad.status).toBe(400);
  });

  it('marks finished near the end and clamps past the end', async () => {
    const done = (await (
      await put(app, c.id, { positionSec: 5300, durationSec: 5400 })
    ).json()) as PlaybackProgress;
    expect(done.finished).toBe(true);
    const over = (await (
      await put(app, c.id, { positionSec: 9999, durationSec: 5400 })
    ).json()) as PlaybackProgress;
    expect(over).toMatchObject({ positionSec: 5400, finished: true });
  });

  it('lists Continue Watching newest first, without finished items, with the item', async () => {
    await Bun.sleep(5);
    await put(app, b.id, { positionSec: 60, durationSec: 600 });
    const list = (await (await req(app, '/api/progress')).json()) as ContinueWatching[];
    expect(list.map((p) => p.itemId)).toEqual([b.id, a.id]); // c is finished
    expect(list[0].item).toEqual(b);
    expect(list[0].positionSec).toBe(60);

    // Watching c again from the start brings it back.
    await Bun.sleep(5);
    await put(app, c.id, { positionSec: 30, durationSec: 5400 });
    const again = (await (await req(app, '/api/progress')).json()) as ContinueWatching[];
    expect(again.map((p) => p.itemId)).toEqual([c.id, b.id, a.id]);

    // Under 10 s counts as only opened: left out until it is watched further.
    await Bun.sleep(5);
    await put(app, b.id, { positionSec: 9, durationSec: 600 });
    const opened = (await (await req(app, '/api/progress')).json()) as ContinueWatching[];
    expect(opened.map((p) => p.itemId)).toEqual([c.id, a.id]);
    await put(app, b.id, { positionSec: 10, durationSec: 600 });
  });

  it('persists to DATA_DIR/progress.json atomically and survives a restart', async () => {
    // Many quick PUTs (a player saving often) all land; the last one wins.
    await Bun.sleep(5); // updatedAt has millisecond resolution
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => put(app, b.id, { positionSec: i, durationSec: 600 })),
    );
    const file = path.join(config.dataDir, 'progress.json');
    const onDisk = (await Bun.file(file).json()) as Record<string, PlaybackProgress>;
    expect(onDisk[b.id].positionSec).toBe(19);
    expect((await readdir(config.dataDir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);

    const restarted = buildApp(config, { overrides: {} });
    const got = (await (
      await req(restarted, `/api/items/${b.id}/progress`)
    ).json()) as PlaybackProgress;
    expect(got.positionSec).toBe(19);
    const list = (await (await req(restarted, '/api/progress')).json()) as ContinueWatching[];
    expect(list.map((p) => p.itemId)).toEqual([b.id, c.id, a.id]);
  });
});
