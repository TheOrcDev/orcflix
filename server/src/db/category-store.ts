import { neon } from '@neondatabase/serverless';
import { parseOverrides, type CategoryOverride, type CategoryOverrides } from '../categories.js';

/** One row of the category_settings table (db/migrations/001_category_settings.sql). */
export interface CategoryRow {
  folder_name: string;
  label: string | null;
  icon: string | null;
  poster_shape: string | null;
  sort_order: number | null;
  kind: string | null;
  hidden: boolean;
}

/** Where the per-folder category settings live: Postgres, or memory in tests. */
export interface CategoryStore {
  /** Every row, as overrides keyed by folder name. Rejects when the store is unreachable. */
  load(): Promise<CategoryOverrides>;
  /** Insert or replace the rows for these folders (others are left alone). */
  upsert(overrides: CategoryOverrides): Promise<void>;
}

/**
 * Rows to overrides. A row the server cannot use (a bad value written by hand) is skipped
 * with a warning instead of failing the whole list.
 */
export function rowsToOverrides(
  rows: CategoryRow[],
  warn: (message: string) => void = (m) => console.warn(m),
): CategoryOverrides {
  const out: CategoryOverrides = {};
  for (const row of rows) {
    const raw: Record<string, unknown> = {};
    if (row.label !== null) raw.label = row.label;
    if (row.icon !== null) raw.icon = row.icon;
    if (row.poster_shape !== null) raw.posterShape = row.poster_shape;
    if (row.sort_order !== null) raw.order = Number(row.sort_order);
    if (row.kind !== null) raw.kind = row.kind;
    if (row.hidden) raw.hidden = true;
    try {
      Object.assign(out, parseOverrides({ [row.folder_name]: raw }, warn, 'category_settings'));
    } catch (err) {
      warn(`category_settings row skipped: ${(err as Error).message}`);
    }
  }
  return out;
}

/** Overrides to rows (the seed). */
export function overridesToRows(overrides: CategoryOverrides): CategoryRow[] {
  return Object.entries(overrides).map(([folder, o]: [string, CategoryOverride]) => ({
    folder_name: folder,
    label: o.label ?? null,
    icon: o.icon ?? null,
    poster_shape: o.posterShape ?? null,
    sort_order: o.order ?? null,
    kind: o.kind ?? null,
    hidden: o.hidden === true,
  }));
}

/** Tests and local experiments: rows in memory. */
export class MemoryCategoryStore implements CategoryStore {
  readonly rows = new Map<string, CategoryRow>();
  /** Set to make load() reject (an unreachable database). */
  failWith: Error | null = null;
  loads = 0;

  constructor(initial: CategoryOverrides = {}) {
    for (const row of overridesToRows(initial)) this.rows.set(row.folder_name, row);
  }

  async load(): Promise<CategoryOverrides> {
    this.loads++;
    if (this.failWith) throw this.failWith;
    return rowsToOverrides([...this.rows.values()]);
  }

  async upsert(overrides: CategoryOverrides): Promise<void> {
    for (const row of overridesToRows(overrides)) this.rows.set(row.folder_name, row);
  }

  /** Change one folder's row in place (what an UPDATE in the database does). */
  set(folder: string, override: CategoryOverride): void {
    const [row] = overridesToRows({ [folder]: override });
    this.rows.set(folder, row);
  }
}

/** A tagged-template SQL function (neon()'s shape), so the store can be given another. */
export type Sql = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>;

/** Postgres (Neon) over HTTPS: one stateless request per query, nothing to keep open. */
export class PostgresCategoryStore implements CategoryStore {
  private readonly sql: Sql;

  constructor(databaseUrl: string, sql?: Sql) {
    this.sql = sql ?? (neon(databaseUrl) as unknown as Sql);
  }

  async load(): Promise<CategoryOverrides> {
    const rows = (await this.sql`
      SELECT folder_name, label, icon, poster_shape, sort_order, kind, hidden
      FROM category_settings
      ORDER BY folder_name`) as CategoryRow[];
    return rowsToOverrides(rows);
  }

  async upsert(overrides: CategoryOverrides): Promise<void> {
    for (const r of overridesToRows(overrides)) {
      await this.sql`
        INSERT INTO category_settings
          (folder_name, label, icon, poster_shape, sort_order, kind, hidden, updated_at)
        VALUES
          (${r.folder_name}, ${r.label}, ${r.icon}, ${r.poster_shape}, ${r.sort_order},
           ${r.kind}, ${r.hidden}, now())
        ON CONFLICT (folder_name) DO UPDATE SET
          label = EXCLUDED.label,
          icon = EXCLUDED.icon,
          poster_shape = EXCLUDED.poster_shape,
          sort_order = EXCLUDED.sort_order,
          kind = EXCLUDED.kind,
          hidden = EXCLUDED.hidden,
          updated_at = now()`;
    }
  }
}

/** Never print a connection string: whatever looks like one becomes [redacted]. */
export function redactDbUrl(text: string): string {
  return text.replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted]');
}
