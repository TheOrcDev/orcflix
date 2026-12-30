import path from 'node:path';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { logger as requestLogger } from 'hono/logger';
import type { ApiError } from '@orcflix/shared';
import type { CategoryOverrides } from './categories.js';
import { CategorySettings, createCategorySettings } from './category-settings.js';
import type { Config } from './config.js';
import { ClientLog, clientLogBody } from './client-log.js';
import { apiCors } from './cors.js';
import { createDriveSource } from './drive/index.js';
import { Catalog } from './media/catalog.js';
import { isMediaPath, MediaActivity } from './media/activity.js';
import {
  CacheBudget,
  CacheScope,
  DEFAULT_CACHE_MAX_BYTES,
  newCacheScope,
  outsideCacheScope,
  releaseWithResponse,
  withCachedInputs,
} from './media/cache-budget.js';
import { CachedSource } from './media/cached-source.js';
import { keyframeOffset, keyframeTime, Limiter, type FfmpegTools } from './media/ffmpeg.js';
import { MediaCache, type MediaCacheOptions } from './media/media-cache.js';
import { RenditionService, type RenditionOptions } from './media/renditions.js';
import { LocalFolderSource } from './media/local-source.js';
import { PosterService } from './media/posters.js';
import type { MediaSource } from './media/source.js';
import { ReadAhead, type ReadAheadOptions } from './media/read-ahead.js';
import { StreamCache, type StreamCacheOptions } from './media/stream-cache.js';
import { Transcoder } from './media/transcode.js';
import { ProgressStore } from './progress.js';
import { mediaRoutes, remoteFileOf, resumeSecOf, type MediaDeps } from './routes/media.js';

export interface AppOptions {
  /** Log each request (on for the real server, off in tests). */
  logger?: boolean;
  /**
   * Override the media source (default: MEDIA_SOURCE=drive -> DriveSource, else
   * LocalFolderSource at MEDIA_ROOT, or none).
   */
  source?: MediaSource | null;
  /** Fixed category settings (tests). Wins over `categories`. */
  overrides?: CategoryOverrides;
  /**
   * Category settings (default: the database when DATABASE_URL is set, else
   * config.categoriesFile; see category-settings.ts).
   */
  categories?: CategorySettings;
  /** Stream cache settings (tests: smaller heads, a tiny cap, a busy switch). */
  /** Read-ahead settings (tests: small chunks and buffers). */
  readAhead?: ReadAheadOptions;
  /** Where client diagnostics go (tests: a recorder). */
  clientLog?: ClientLog;
  /** Whether something is playing (tests: a fake clock). */
  activity?: MediaActivity;
  /** TV rendition settings (tests: a low bitrate threshold, a fast preset). */
  renditions?: Partial<Pick<RenditionOptions, 'minBytesPerSec' | 'preset' | 'threads' | 'nice'>>;
  /** How often to enforce the combined cache cap (tests). */
  cacheIntervalMs?: number;
  /** Media cache settings (tests: small requests, a fast poll, a busy switch). */
  mediaCache?: Partial<Pick<MediaCacheOptions, 'maxBytes' | 'pollMs' | 'requestBytes' | 'isBusy'>>;
  streamCache?: Partial<
    Pick<
      StreamCacheOptions,
      'headBytes' | 'headSeconds' | 'maxBytes' | 'isBusy' | 'quietMs' | 'resumeDelayMs'
    >
  >;
}

/**
 * All API routes, chained so Hono RPC can infer them. Keep every route in this chain
 * (or in a chained sub-app mounted with .route()) or it disappears from AppType.
 */
export function createRoutes(deps: MediaDeps, clientLog = new ClientLog()) {
  return (
    new Hono()
      .get('/api/health', (c) => c.json({ status: 'ok' as const, uptime: process.uptime() }))
      // Diagnostics from clients (the TV build): one line in the server log per entry.
      .post('/api/client-log', clientLogBody, (c) => {
        clientLog.log(c.req.valid('json'), clientAddress(c.env, c.req.raw));
        return c.body(null, 204);
      })
      .route('/api', mediaRoutes(deps))
  );
}

/** The peer address under Bun.serve (the proxy's, behind vite preview), else undefined. */
function clientAddress(env: unknown, req: Request): string | undefined {
  const server = env as { requestIP?: (req: Request) => { address: string } | null } | undefined;
  try {
    return server?.requestIP?.(req)?.address;
  } catch {
    return undefined;
  }
}

/** The API's type for Hono RPC (`hc<AppType>`). */
export type AppType = ReturnType<typeof createRoutes>;

export interface OrcflixApp extends MediaDeps {
  /** Per-folder category settings (database or defaults). */
  categories: CategorySettings;
  /** The Hono app: `serveNode({ fetch: app.fetch })` (index.ts), or `app.request(url)` in tests. */
  app: Hono;
  /** Media requests and responses in flight: background downloads wait while it is active. */
  activity: MediaActivity;
  /** Remote sources: whole copies of the videos on disk (null when off or local). */
  mediaCache: MediaCache | null;
  cacheBudget: CacheBudget;
  /** TV versions of high-bitrate videos (null when off). */
  renditions: RenditionService | null;
}

function defaultSource(config: Config): MediaSource | null {
  if (config.mediaSource === 'drive') return createDriveSource(config);
  return config.mediaRoot ? new LocalFolderSource(config.mediaRoot) : null;
}

export function buildApp(config: Config, opts: AppOptions = {}): OrcflixApp {
  const original = opts.source !== undefined ? opts.source : defaultSource(config);
  if (!original && opts.logger) console.warn('MEDIA_ROOT is not set; there are no categories');
  if (original && opts.logger) console.log(`media source: ${original.kind}`);

  const activity = opts.activity ?? new MediaActivity();
  // One cap for whole copies, TV versions and stream segments together.
  const cacheBudget = new CacheBudget({
    dataDir: config.dataDir,
    maxBytes: config.cacheMaxBytes ?? DEFAULT_CACHE_MAX_BYTES,
    intervalMs: opts.cacheIntervalMs,
  });
  // Remote sources: whole copies of videos someone played, downloaded while nothing plays.
  const sourceRange = original?.openRange?.bind(original);
  const mediaCacheBytes = opts.mediaCache?.maxBytes ?? config.mediaCacheGb * 1024 ** 3;
  // Assigned below; a finished copy starts its TV rendition.
  let renditions: RenditionService | null = null;
  const mediaCache =
    original && sourceRange && mediaCacheBytes > 0
      ? new MediaCache({
          dir: path.join(config.dataDir, 'media-cache'),
          open: sourceRange,
          isBusy: () => activity.active,
          onCopied: (ref) => renditions?.prioritize(ref),
          ...opts.mediaCache,
          maxBytes: mediaCacheBytes,
          budget: cacheBudget,
          onDemand: !config.mediaCachePrefetch,
        })
      : null;
  const source = original && mediaCache ? new CachedSource(original, mediaCache) : original;
  const minBytesPerSec = opts.renditions?.minBytesPerSec ?? (config.renditionMinMbit * 1e6) / 8;
  renditions =
    source && minBytesPerSec > 0
      ? new RenditionService({
          dir: path.join(config.dataDir, 'renditions'),
          ffmpegPath: config.ffmpegPath,
          ffprobePath: config.ffprobePath,
          threads: config.renditionThreads,
          // Local files (MEDIA_SOURCE=local) or the media cache's copy.
          localInput: (ref) => source.ffmpegInput(ref),
          budget: cacheBudget,
          onDemand: source.kind !== 'local' && !config.mediaCachePrefetch,
          ...opts.renditions,
          minBytesPerSec,
        })
      : null;

  // One limiter shared by ffprobe (scans) and ffmpeg (posters).
  const tools: FfmpegTools = {
    ffmpegPath: config.ffmpegPath,
    ffprobePath: config.ffprobePath,
    limiter: new Limiter(config.ffmpegConcurrency),
  };
  // Remote sources: the first/last bytes of every video on disk (see StreamCache). Fills
  // yield to posters and probes (the shared ffmpeg limiter) and to plays starting.
  const openRange = source?.openRange?.bind(source);
  const posters = new PosterService(config.dataDir, source, tools);
  const progress = new ProgressStore(config.dataDir);
  const streamCache = openRange
    ? new StreamCache({
        dir: path.join(config.dataDir, 'stream-cache'),
        maxBytes: config.streamCacheMb * 1024 * 1024,
        open: openRange,
        isBusy: () => tools.limiter.busy || posters.busy,
        keyframeOffset: async (ref, sec) =>
          withCachedInputs(async () => {
            const input = await source?.ffmpegInput(ref);
            if (!input) return null;
            return tools.limiter.run(() => keyframeOffset(tools.ffprobePath, input, sec));
          }),
        ...opts.streamCache,
        budget: cacheBudget,
      })
    : null;
  // High-bitrate remote videos: two Drive connections (no second one while posters render).
  const readAhead =
    openRange && config.readAheadMinMbit > 0
      ? new ReadAhead({ isBusy: () => posters.busy, ...opts.readAhead })
      : null;
  const categories = opts.overrides
    ? CategorySettings.fixed(opts.overrides)
    : (opts.categories ?? createCategorySettings(config));
  if (opts.logger) {
    console.log(`category settings: ${config.databaseUrl ? 'database' : 'defaults file'}`);
  }
  const catalog = new Catalog({
    source,
    overrides: () => categories.get(),
    tools,
    dataDir: config.dataDir,
    scanTtlSec: config.scanTtlSec,
    // Remote files probe slowly: publish the catalog first, fill in codecs in the background.
    deferProbes: source?.kind === 'drive',
    onError: (err) => console.error('library scan failed', err),
    onScanned: (videos) =>
      outsideCacheScope(() => {
        // Each starts at once (the stream cache's sync first, as before), independently.
        if (streamCache) {
          void (async () => {
            await streamCache.sync(videos);
            // Saved positions: cache the bytes there (finished ones were never cached).
            for (const p of await progress.all()) {
              const entry = await catalog.entry(p.itemId);
              if (entry?.item.kind !== 'video') continue;
              streamCache.setResume(remoteFileOf(entry), resumeSecOf(p), 0);
            }
          })().catch((err) => console.warn('stream cache sync failed', err));
        }
        if (!renditions && !mediaCache) return;
        // Videos being watched (a saved position, not finished) go first in both queues.
        const watched = (async () => {
          const watching = new Set<string>();
          for (const p of await progress.all()) {
            const entry = p.finished ? undefined : await catalog.entry(p.itemId);
            if (entry) watching.add(entry.ref);
          }
          return watching;
        })();
        const service = renditions;
        if (service) {
          // At once (item.tv is set here), then the watched videos are moved to the front.
          const synced = service.sync(videos);
          Promise.all([synced, watched])
            .then(([, watching]) => {
              for (const ref of [...watching].reverse()) service.prioritize(ref);
            })
            .catch((err) => console.warn('renditions sync failed', err));
        }
        if (mediaCache) {
          void (async () => {
            // Then the highest bitrates (GoPro clips need it most).
            const watching = await watched;
            const rate = (v: { size: number; durationSec?: number }) =>
              v.durationSec ? v.size / v.durationSec : 0;
            await mediaCache.sync(
              [...videos].sort(
                (a, b) =>
                  Number(watching.has(b.ref)) - Number(watching.has(a.ref)) || rate(b) - rate(a),
              ),
            );
          })().catch((err) => console.warn('media cache sync failed', err));
        }
      }),
  });
  const transcoder = new Transcoder({
    ffmpegPath: config.ffmpegPath,
    concurrency: config.transcodeConcurrency,
  });

  // A changed row in the category settings: scan again (the old snapshot serves meanwhile).
  categories.onChange(() => {
    if (opts.logger) console.log('category settings changed: rescanning');
    catalog.rescan().catch((err) => console.error('library scan failed', err));
  });

  const app = new Hono();
  if (opts.logger) app.use(requestLogger());
  // Cached files stay on disk until the response that reads them has ended.
  app.use('/api/*', (c, next) => {
    const scope = new CacheScope();
    return newCacheScope(scope, async () => {
      try {
        await next();
      } catch (err) {
        scope.close();
        throw err;
      }
      if (scope.active) {
        c.res = releaseWithResponse(c.res, scope, c.req.method, c.req.raw.signal);
      } else scope.close();
    });
  });
  app.use('/api/*', async (c, next) => {
    // Settings older than CATEGORIES_TTL_SEC reload in the background; a rescan reloads first.
    if (c.req.method === 'POST' && c.req.path === '/api/rescan') await categories.refresh();
    else categories.poke();
    await next();
  });
  app.use('/api/items/*', async (c, next) => {
    if (isMediaPath(c.req.path)) {
      activity.touch();
      // A video someone plays is copied to disk next (once the play is over), and its TV
      // version made next (from that copy).
      if (mediaCache || renditions) {
        const entry = await catalog.entry(decodeURIComponent(c.req.path.split('/')[3] ?? ''));
        if (entry?.item.kind === 'video' && c.req.method !== 'HEAD') {
          // The TV version already satisfies TV playback: don't download a second copy.
          const hasTv = !!renditions?.file(entry.item, entry.version);
          if (!(hasTv && c.req.path.endsWith('/tv'))) mediaCache?.prioritize(entry.ref);
          renditions?.prioritize(entry.ref);
        }
      }
    }
    await next();
  });
  // The TV app (file://) calls the API, streams and posters from another origin.
  app.use('/api/*', apiCors(config.corsOrigins));
  app.route(
    '/',
    createRoutes(
      {
        catalog,
        posters,
        source,
        transcoder,
        progress,
        streamCache,
        readAhead,
        readAheadMinBytesPerSec: (config.readAheadMinMbit * 1e6) / 8,
        renditions,
        // A player waiting to seek: not queued behind scans and posters (the shared limiter).
        keyframeTime: async (ref, sec, minSec) =>
          withCachedInputs(async () => {
            const input = await source?.ffmpegInput(ref);
            return input ? keyframeTime(config.ffprobePath, input, sec, minSec) : null;
          }),
      },
      opts.clientLog,
    ),
  );
  app.notFound((c) => c.json({ error: 'route not found' } satisfies ApiError, 404));
  app.onError((err, c) => {
    // Hono's own 4xx (e.g. malformed JSON in a validated body) keep their status.
    if (err instanceof HTTPException && err.status < 500) {
      return c.json({ error: err.message } satisfies ApiError, err.status);
    }
    console.error(`${c.req.method} ${c.req.path} failed`, err);
    return c.json({ error: 'internal server error' } satisfies ApiError, 500);
  });

  return {
    app,
    categories,
    activity,
    mediaCache,
    cacheBudget,
    renditions,
    catalog,
    posters,
    source,
    transcoder,
    progress,
    streamCache,
    readAhead,
  };
}
