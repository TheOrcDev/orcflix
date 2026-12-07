# Rules for every OrcFlix thread

Read [PLAN.md](PLAN.md), [README.md](README.md) and [docs/architecture.md](docs/architecture.md) first. These rules apply to every agent and every slice.

## Stack

- **Bun** for everything: `bun install`, `bun run <script>`, `bunx <tool>`. One `bun.lock` at the root (Bun workspaces: `shared`, `server`, `client`). Do not add another lockfile or package manager.
- **Server: Hono on Bun.** `Bun.serve({ fetch: app.fetch })`, TypeScript run directly by Bun, `bun --watch` for dev, `bun test` for tests (`app.request(...)`, no real port). Prefer Bun APIs (`Bun.file`, `Bun.write`, `Bun.spawn`, `Bun.env`) over Node equivalents; `node:fs`/`node:path` are fine where Bun has no native API.
- **Client API calls: Hono RPC.** Use `client` / `createClient()` from `client/src/api/client.ts` (`hc<AppType>`); do not hand-write `fetch('/api/...')` for JSON routes. Server routes must stay chained (`new Hono().get(...).post(...)`, sub-apps via `.route()`) so `AppType` keeps inferring.
- **Client tooling:** Vite + React + UI SDK, Vitest for client tests, all run through Bun.
- **Shared types** live in `@orcflix/shared` (types only).
- **Not allowed:** Fastify, Express, Koa, pnpm, npm or yarn lockfiles, tsx/ts-node, Jest.

## Data and secrets

- Never commit or print secrets: tokens, keys, OAuth client secrets, Drive credentials, `.env` files. Only `*.env.example` with placeholders is committed.
- Use the generated dev media (`bun run --filter @orcflix/server seed:media`) for development and tests. Do not read, list or touch real backup data on disk.

## Shipping

- Work in small slices. Before each push, at the repo root: `bun run build`, `bun run test`, `bun run lint` must all pass.
- Commit, `git pull --rebase origin main`, rerun the three commands if anything came in, then `git push origin HEAD:main`. No pull requests, no remote branches.
- Keep the API backward compatible; if you change a route or a shared type, update both sides and the README or the matching `docs/` page in the same slice.
