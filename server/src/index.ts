import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { isMediaPath } from './media/activity.js';
import { serveNode, type ServedResponse } from './serve.js';

const config = loadConfig();
const { app, catalog, transcoder, activity, cacheBudget } = buildApp(config, { logger: true });

/** One line per media response worth noting: how many bytes the player took, how fast. */
function logMedia(info: ServedResponse, req: Request): void {
  if (info.bytes < 256 * 1024) return;
  const mb = info.bytes / 1e6;
  const s = info.ms / 1000;
  const range = req.headers.get('range');
  console.log(
    `media ${info.method} ${info.path} ${info.status}${range ? ` ${range}` : ''}: ` +
      `${mb.toFixed(1)} MB in ${s.toFixed(1)} s (${(mb / Math.max(s, 0.001)).toFixed(2)} MB/s)` +
      `${info.aborted ? ', client left' : ''}${info.client ? ` to ${info.client}` : ''}`,
  );
}

if (config.serverEngine === 'bun') {
  const server = Bun.serve({
    port: config.port,
    hostname: config.host,
    fetch: app.fetch,
    // Poster renders can queue behind the ffmpeg limiter; Bun's default (10s) is too tight.
    idleTimeout: 120,
  });
  console.log(`OrcFlix server listening on ${server.url} (Bun.serve)`);
} else {
  const ends = new WeakMap<Request, () => void>();
  const server = await serveNode({
    port: config.port,
    hostname: config.host,
    fetch: (req, env) => app.fetch(req, env),
    onStart: (req) => {
      if (isMediaPath(new URL(req.url).pathname)) ends.set(req, activity.begin());
    },
    onEnd: (info, req) => {
      ends.get(req)?.();
      if (isMediaPath(info.path)) logMedia(info, req);
    },
  });
  console.log(`OrcFlix server listening on ${server.url}`);
}

// Warm the library index on startup (requests made meanwhile wait for this same scan).
const started = Date.now();
catalog
  .rescan()
  .then((snap) =>
    console.log(`library scanned: ${snap.all.length} items in ${Date.now() - started} ms`),
  )
  .catch((err) => console.error('initial library scan failed', err));

// Do not leave live transcodes (ffmpeg) running when the server stops.
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    transcoder.killAll();
    cacheBudget.close();
    process.exit(0);
  });
}
