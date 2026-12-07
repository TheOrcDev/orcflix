import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { neon } from '@neondatabase/serverless';
import { serverRoot } from '../config.js';

/** server/db/migrations: `NNN_name.sql`, applied in name order, each once. Schema only. */
export const migrationsDir = path.join(serverRoot, 'db', 'migrations');

export interface Migration {
  name: string;
  statements: string[];
}

/** What the migrator needs from the database (Postgres, or a fake in tests). */
export interface MigrationDb {
  /** Names of the migrations already applied. */
  applied(): Promise<string[]>;
  /** Run the statements and record the name, all or nothing. */
  apply(migration: Migration): Promise<void>;
}

/**
 * A migration file's statements: split at a `;` that ends a line, `--` comments dropped.
 * Enough for plain schema files (no functions with `;` inside bodies).
 */
export function splitSql(text: string): string[] {
  const out: string[] = [];
  let current: string[] = [];
  for (const line of text.split('\n')) {
    const code = line.replace(/--.*$/, '').trimEnd();
    if (!code.trim()) continue;
    current.push(code);
    if (code.endsWith(';')) {
      out.push(current.join('\n').replace(/;$/, '').trim());
      current = [];
    }
  }
  const rest = current.join('\n').trim();
  if (rest) out.push(rest);
  return out;
}

export async function readMigrations(dir = migrationsDir): Promise<Migration[]> {
  const names = (await readdir(dir)).filter((n) => /^\d+_[\w-]+\.sql$/.test(n)).sort();
  return Promise.all(
    names.map(async (name) => ({
      name,
      statements: splitSql(await Bun.file(path.join(dir, name)).text()),
    })),
  );
}

/** Apply the migrations not applied yet, in order. Returns the names applied now. */
export async function migrate(db: MigrationDb, migrations: Migration[]): Promise<string[]> {
  const done = new Set(await db.applied());
  const now: string[] = [];
  for (const m of migrations) {
    if (done.has(m.name)) continue;
    await db.apply(m);
    now.push(m.name);
  }
  return now;
}

/** Postgres (Neon over HTTPS): a schema_migrations table records what ran. */
export function postgresMigrationDb(databaseUrl: string): MigrationDb {
  const sql = neon(databaseUrl);
  return {
    async applied() {
      await sql.query(
        `CREATE TABLE IF NOT EXISTS schema_migrations (
           name text PRIMARY KEY,
           applied_at timestamptz NOT NULL DEFAULT now()
         )`,
      );
      const rows = (await sql.query('SELECT name FROM schema_migrations')) as Array<{
        name: string;
      }>;
      return rows.map((r) => r.name);
    },
    async apply(m) {
      await sql.transaction([
        ...m.statements.map((s) => sql.query(s)),
        sql.query('INSERT INTO schema_migrations (name) VALUES ($1)', [m.name]),
      ]);
    },
  };
}
