import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Category } from '@orcflix/shared';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { buildApp } from './app.js';
import { CategorySettings, createCategorySettings } from './category-settings.js';
import { loadConfig } from './config.js';
import {
  MemoryCategoryStore,
  overridesToRows,
  PostgresCategoryStore,
  redactDbUrl,
  rowsToOverrides,
  type Sql,
} from './db/category-store.js';
import {
  migrate,
  readMigrations,
  splitSql,
  type Migration,
  type MigrationDb,
} from './db/migrate.js';
import { parseSeed, seed } from './db/seed.js';

function clock(start = 1_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

function settingsWith(store: MemoryCategoryStore | null, ttlMs = 1_000) {
  const time = clock();
  const warnings: string[] = [];
  const settings = new CategorySettings({
    store,
    defaults: { Movies: { icon: 'film', order: 1 } },
    ttlMs,
    warn: (m) => warnings.push(m),
    now: time.now,
  });
  return { settings, time, warnings };
}

/** Background reloads are promises nobody awaits: let them settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('category settings', () => {
  it('without a database: the defaults, and nothing is ever loaded', async () => {
    const { settings } = settingsWith(null);
    expect(await settings.get()).toEqual({ Movies: { icon: 'film', order: 1 } });
    settings.poke();
    expect(await settings.refresh()).toEqual({ Movies: { icon: 'film', order: 1 } });
    expect(settings.source).toBe('defaults');
  });

  it('createCategorySettings: no DATABASE_URL means the defaults file only', async () => {
    const settings = createCategorySettings(loadConfig({}));
    expect(settings.source).toBe('defaults');
    const defaults = await settings.get();
    expect(defaults.Movies).toMatchObject({ icon: 'film', order: 1 });
    expect(Object.values(defaults).some((o) => o.hidden)).toBe(false);
  });

  it('with a database: its rows win, cached for the TTL, reloaded after it', async () => {
    const store = new MemoryCategoryStore({ Cartoons: { label: 'Kids', order: 1 } });
    const { settings, time } = settingsWith(store);
    const changes: unknown[] = [];
    settings.onChange((s) => changes.push(s));

    expect(await settings.get()).toEqual({ Cartoons: { label: 'Kids', order: 1 } });
    expect(settings.source).toBe('database');
    expect(changes).toEqual([]); // the first answer is not a change

    store.set('Cartoons', { label: 'Toons', order: 1 });
    expect((await settings.get()).Cartoons.label).toBe('Kids'); // still cached
    expect(store.loads).toBe(1);

    time.advance(1_001);
    settings.poke();
    await settle();
    expect(store.loads).toBe(2);
    expect((await settings.get()).Cartoons.label).toBe('Toons');
    expect(changes).toEqual([{ Cartoons: { label: 'Toons', order: 1 } }]);

    // A reload with the same rows is not a change.
    time.advance(1_001);
    await settings.refresh();
    expect(changes).toHaveLength(1);
  });

  it('an unreachable database: the defaults, one warning, then the rows once it answers', async () => {
    const store = new MemoryCategoryStore({ Cartoons: { label: 'Kids' } });
    store.failWith = new Error('connect failed for postgresql://user:pw@db.example/x');
    const { settings, time, warnings } = settingsWith(store);
    const changes: unknown[] = [];
    settings.onChange((s) => changes.push(s));

    expect(await settings.get()).toEqual({ Movies: { icon: 'film', order: 1 } });
    expect(settings.source).toBe('defaults');
    time.advance(1_001);
    await settings.refresh(); // still down: no second warning
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('database unreachable, using the defaults');
    expect(warnings[0]).not.toContain('pw@');

    store.failWith = null;
    time.advance(1_001);
    await settings.refresh();
    expect(await settings.get()).toEqual({ Cartoons: { label: 'Kids' } });
    expect(changes).toHaveLength(1);
    expect(warnings[1]).toContain('reachable again');
  });

  it('a database that goes away later: the last good rows are kept', async () => {
    const store = new MemoryCategoryStore({ Cartoons: { label: 'Kids' } });
    const { settings, time, warnings } = settingsWith(store);
    await settings.get();
    store.failWith = new Error('timeout');
    time.advance(1_001);
    expect(await settings.refresh()).toEqual({ Cartoons: { label: 'Kids' } });
    expect(warnings[0]).toContain('keeping the last settings');
  });

  it('waits for the first answer even when a request started the load', async () => {
    const store = new MemoryCategoryStore({ Cartoons: { label: 'Kids' } });
    const { settings } = settingsWith(store);
    settings.poke(); // e.g. the first API request, before the first scan
    expect(await settings.get()).toEqual({ Cartoons: { label: 'Kids' } });
    expect(store.loads).toBe(1);
  });
});

describe('category_settings rows', () => {
  it('round-trips overrides', () => {
    const overrides = {
      Cartoons: { label: 'Kids', icon: 'heart', posterShape: 'tall' as const, order: 3 },
      GoProVideos: { kind: 'media' as const },
      Archive: { hidden: true },
    };
    expect(rowsToOverrides(overridesToRows(overrides))).toEqual(overrides);
  });

  it('skips a bad row with a warning instead of failing the list', () => {
    const warnings: string[] = [];
    const [good] = overridesToRows({ Movies: { order: 1 } });
    const bad = { ...good, folder_name: 'Shows', poster_shape: 'square' };
    expect(rowsToOverrides([good, bad], (m) => warnings.push(m))).toEqual({
      Movies: { order: 1 },
    });
    expect(warnings[0]).toMatch(/row skipped.*posterShape/);
  });

  it('reads numeric sort_order values that come back as strings', () => {
    const [row] = overridesToRows({ Movies: { order: 2 } });
    expect(rowsToOverrides([{ ...row, sort_order: '2' as unknown as number }])).toEqual({
      Movies: { order: 2 },
    });
  });

  it('the Postgres store sends parameters, never values inlined in the SQL', async () => {
    const calls: Array<{ text: string; values: unknown[] }> = [];
    const sql: Sql = async (strings, ...values) => {
      calls.push({ text: strings.join('$'), values });
      return [];
    };
    const store = new PostgresCategoryStore('postgresql://unused', sql);
    await store.upsert({ "Bob's Clips": { label: "'; DROP TABLE x; --" } });
    expect(calls[0].text).not.toContain('DROP');
    expect(calls[0].values).toContain("'; DROP TABLE x; --");
    expect(await store.load()).toEqual({});
  });

  it('redacts connection strings', () => {
    expect(redactDbUrl('failed: postgres://u:p@h/db?sslmode=require now')).toBe(
      'failed: [redacted] now',
    );
  });
});

describe('db:seed', () => {
  it('parses the local file like categories.json', () => {
    expect(parseSeed('{"Cartoons": {"label": "Kids", "order": 3}}')).toEqual({
      Cartoons: { label: 'Kids', order: 3 },
    });
    expect(() => parseSeed('{oops')).toThrow(/categories.local.json is not valid JSON/);
    expect(() => parseSeed('[]')).toThrow(/object keyed by folder name/);
    expect(() => parseSeed('{"A": {"posterShape": "round"}}')).toThrow(/posterShape/);
  });

  it('upserts into the store, leaving other rows alone', async () => {
    const store = new MemoryCategoryStore({ Archive: { hidden: true } });
    const written = await seed(store, { Cartoons: { label: 'Kids' } });
    expect(written).toEqual(['Cartoons']);
    expect(await store.load()).toEqual({ Archive: { hidden: true }, Cartoons: { label: 'Kids' } });
  });
});

describe('db:migrate', () => {
  it('splits a schema file into statements, comments dropped', () => {
    expect(
      splitSql('-- a table\nCREATE TABLE a (\n  x int -- note\n);\n\nCREATE INDEX i ON a (x);\n'),
    ).toEqual(['CREATE TABLE a (\n  x int\n)', 'CREATE INDEX i ON a (x)']);
  });

  it('applies each migration once, in order', async () => {
    const applied: string[] = [];
    const db: MigrationDb = {
      applied: async () => [...applied],
      apply: async (m: Migration) => void applied.push(m.name),
    };
    const migrations = [
      { name: '001_a.sql', statements: ['A'] },
      { name: '002_b.sql', statements: ['B'] },
    ];
    expect(await migrate(db, migrations.slice(0, 1))).toEqual(['001_a.sql']);
    expect(await migrate(db, migrations)).toEqual(['002_b.sql']);
    expect(await migrate(db, migrations)).toEqual([]);
  });

  it('ships a schema-only migration for category_settings', async () => {
    const [first] = await readMigrations();
    expect(first.name).toBe('001_category_settings.sql');
    expect(first.statements.join('\n')).toContain('CREATE TABLE IF NOT EXISTS category_settings');
    expect(first.statements.every((s) => !/^\s*INSERT/i.test(s))).toBe(true);
  });
});

describe('GET /api/categories with database settings', () => {
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'orcflix-cats-'));
    for (const dir of ['Cartoons', 'Movies', 'Archive']) {
      await mkdir(path.join(root, 'media', dir), { recursive: true });
    }
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('shows a changed row after the TTL, without a restart', async () => {
    const store = new MemoryCategoryStore({
      Cartoons: { label: 'Kids', icon: 'heart', order: 1, posterShape: 'tall' },
      Archive: { hidden: true },
    });
    const time = clock();
    const categories = new CategorySettings({
      store,
      defaults: {},
      ttlMs: 30_000,
      warn: () => {},
      now: time.now,
    });
    const config = loadConfig({
      MEDIA_ROOT: path.join(root, 'media'),
      DATA_DIR: path.join(root, 'data'),
    });
    const { app, catalog } = buildApp(config, { categories });
    const labels = async () =>
      ((await (await app.request('/api/categories')).json()) as Category[]).map((c) => c.label);

    expect(await labels()).toEqual(['Kids', 'Movies']);
    store.set('Cartoons', { label: 'Toons', icon: 'heart', order: 1, posterShape: 'tall' });
    expect(await labels()).toEqual(['Kids', 'Movies']); // cached

    time.advance(30_001);
    await labels(); // this request starts the reload; the change starts a rescan
    await settle();
    await catalog.rescan(); // joins it
    expect(await labels()).toEqual(['Toons', 'Movies']);

    // POST /api/rescan reloads at once, TTL or not.
    store.set('Archive', { label: 'Old stuff', order: 0 });
    expect((await app.request('/api/rescan', { method: 'POST' })).status).toBe(200);
    expect(await labels()).toEqual(['Old stuff', 'Toons', 'Movies']);
  });
});
