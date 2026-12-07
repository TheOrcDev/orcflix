// bun test preload: tests never reach a real database, even when server/.env has a
// DATABASE_URL (Bun loads .env for `bun test` too). The DB layer is tested with a fake.
delete process.env.DATABASE_URL;
delete Bun.env.DATABASE_URL;
