// bun run db:migrate            create/upgrade the schema (server/db/migrations)
// bun run db:seed [file]        upsert category settings from server/categories.local.json
//
// Both read DATABASE_URL from server/.env (Bun loads it from the cwd) or the environment.
// The URL is a secret: it is never printed, and errors are redacted.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { PostgresCategoryStore, redactDbUrl } from './category-store.js';
import { migrate, postgresMigrationDb, readMigrations } from './migrate.js';
import { localCategoriesFile, parseSeed, seed } from './seed.js';

const [command, arg] = process.argv.slice(2);
const databaseUrl = Bun.env.DATABASE_URL?.trim();

async function main(): Promise<void> {
  if (!databaseUrl) throw new Error('DATABASE_URL is not set (server/.env or the environment)');
  if (command === 'migrate') {
    const applied = await migrate(postgresMigrationDb(databaseUrl), await readMigrations());
    console.log(applied.length ? `applied: ${applied.join(', ')}` : 'schema is up to date');
  } else if (command === 'seed') {
    const file = arg ? path.resolve(arg) : localCategoriesFile;
    if (!existsSync(file)) {
      throw new Error(`${path.basename(file)} not found (same shape as categories.json)`);
    }
    const overrides = parseSeed(await Bun.file(file).text(), path.basename(file));
    const folders = await seed(new PostgresCategoryStore(databaseUrl), overrides);
    console.log(`category settings: ${folders.length} folders upserted`);
  } else {
    throw new Error('usage: bun src/db/cli.ts migrate | seed [file]');
  }
}

main().catch((err) => {
  console.error(redactDbUrl(String((err as Error)?.message ?? err)));
  process.exit(1);
});
