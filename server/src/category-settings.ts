import { loadOverrides, type CategoryOverrides } from './categories.js';
import type { Config } from './config.js';
import { PostgresCategoryStore, redactDbUrl, type CategoryStore } from './db/category-store.js';

export interface CategorySettingsOptions {
  /** The database (DATABASE_URL), or null: only the defaults. */
  store: CategoryStore | null;
  /** Used without a store, and while the store has never answered. */
  defaults: CategoryOverrides;
  /** Reload from the store when the cached settings are older than this (ms). */
  ttlMs: number;
  warn?: (message: string) => void;
  now?: () => number;
}

/** Same settings, same key (folder names sorted; each override's fields are in a fixed order). */
function keyOf(overrides: CategoryOverrides): string {
  return JSON.stringify(Object.entries(overrides).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * The per-folder category settings the catalog scans with: from the database when there is
 * one, else the neutral defaults (categories.json).
 *
 * - Runtime-editable: the settings are cached for `ttlMs` and reloaded in the background on
 *   the next API request after that (poke()); POST /api/rescan reloads them at once. When the
 *   reloaded settings differ, onChange listeners run (the app rescans the library).
 * - Never fails the app: an unreachable database is a warning. Before the first good answer
 *   the defaults are used; after it, the last good settings are kept.
 */
export class CategorySettings {
  private value: CategoryOverrides;
  private key: string;
  private loadedAt = Number.NEGATIVE_INFINITY;
  private settled = false;
  private loading: Promise<CategoryOverrides> | null = null;
  private fromStore = false;
  private failing = false;
  private readonly listeners: Array<(settings: CategoryOverrides) => void> = [];
  private readonly warn: (message: string) => void;
  private readonly now: () => number;

  constructor(private readonly opts: CategorySettingsOptions) {
    this.value = opts.defaults;
    this.key = keyOf(opts.defaults);
    this.warn = opts.warn ?? ((m) => console.warn(m));
    this.now = opts.now ?? Date.now;
  }

  /** Fixed settings (tests, or an app given its overrides directly). */
  static fixed(overrides: CategoryOverrides): CategorySettings {
    return new CategorySettings({ store: null, defaults: overrides, ttlMs: 0 });
  }

  /** 'database' once the store has answered, else 'defaults'. */
  get source(): 'database' | 'defaults' {
    return this.fromStore ? 'database' : 'defaults';
  }

  /** The settings. The first call waits for the store; later ones return the cache. */
  async get(): Promise<CategoryOverrides> {
    if (!this.opts.store) return this.value;
    // Until the store has answered (or failed) once, wait for it: the first scan uses it.
    if (!this.settled) return this.refresh();
    this.poke();
    return this.value;
  }

  /** Reload in the background when the cache is older than the TTL. Cheap; call it often. */
  poke(): void {
    if (!this.opts.store || this.loading) return;
    if (this.now() - this.loadedAt < this.opts.ttlMs) return;
    void this.refresh();
  }

  /** Reload from the store now (joins a reload already running). Never rejects. */
  refresh(): Promise<CategoryOverrides> {
    const { store } = this.opts;
    if (!store) return Promise.resolve(this.value);
    this.loading ??= this.reload(store).finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  /** Called with the new settings whenever a reload changes them. */
  onChange(listener: (settings: CategoryOverrides) => void): void {
    this.listeners.push(listener);
  }

  private async reload(store: CategoryStore): Promise<CategoryOverrides> {
    const first = !this.settled;
    try {
      const next = await store.load();
      this.loadedAt = this.now();
      if (this.failing) this.warn('category settings: database reachable again');
      this.failing = false;
      this.fromStore = true;
      const key = keyOf(next);
      if (key !== this.key) {
        this.value = next;
        this.key = key;
        // The first answer is what the first scan uses: nothing to redo.
        if (!first) for (const listener of this.listeners) listener(next);
      }
    } catch (err) {
      this.loadedAt = this.now();
      if (!this.failing) {
        const kept = this.fromStore ? 'keeping the last settings' : 'using the defaults';
        this.warn(
          `category settings: database unreachable, ${kept}: ${redactDbUrl(String((err as Error)?.message ?? err))}`,
        );
      }
      this.failing = true;
    }
    this.settled = true;
    return this.value;
  }
}

/** DATABASE_URL -> the category_settings table, else categories.json alone. */
export function createCategorySettings(config: Config): CategorySettings {
  const defaults = loadOverrides(config.categoriesFile);
  const store = config.databaseUrl ? new PostgresCategoryStore(config.databaseUrl) : null;
  return new CategorySettings({ store, defaults, ttlMs: config.categoriesTtlSec * 1000 });
}
