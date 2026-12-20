import { Hono, type Env } from 'hono';
import { createMiddleware } from 'hono/factory';
import { validator } from 'hono/validator';
import type {
  ApiError,
  ContinueWatching,
  EpisodeProgress,
  PlaybackProgress,
  ProgressUpdate,
  RemuxStart,
  Series,
  StreamContainer,
} from '@orcflix/shared';
import type { Catalog, CatalogEntry, SeriesEntry } from '../media/catalog.js';
import { CONTINUE_MIN_SEC, upNextFor } from '../media/up-next.js';
import type { Poster, PosterService } from '../media/posters.js';
import { contentTypeFor, etagFor, rangeResponse, type ByteRange } from '../media/range.js';
import { proxyRangeResponse } from '../media/remote-range.js';
import type { ReadAhead } from '../media/read-ahead.js';
import type { RenditionService } from '../media/renditions.js';
import type { RemoteFile, StreamCache } from '../media/stream-cache.js';
import { convertSubtitle, shiftWebVtt } from '../media/subtitles.js';
import type { MediaSource } from '../media/source.js';
import {
  CONTAINER_TYPES,
  COPYABLE_VIDEO,
  type Transcoder,
  type VideoMode,
} from '../media/transcode.js';
import type { ProgressStore } from '../progress.js';

export interface MediaDeps {
  catalog: Catalog;
  posters: PosterService;
  source: MediaSource | null;
  transcoder: Transcoder;
  progress: ProgressStore;
  /** Remote sources: the first/last bytes of videos, held locally (see StreamCache). */
  streamCache?: StreamCache | null;
  /** Remote sources: two-connection reads for videos of at least this many bytes/s. */
  readAhead?: ReadAhead | null;
  readAheadMinBytesPerSec?: number;
  /** TV versions of high-bitrate videos (GET /items/:id/tv). */
  renditions?: RenditionService | null;
  /**
   * The video keyframe a remux of `ref` from `sec` starts at (see keyframeTime in
   * media/ffmpeg.ts); null if unknown. Without it, GET /items/:id/remux-start echoes `at`.
   */
  keyframeTime?: ((ref: string, sec: number, minSec?: number) => Promise<number | null>) | null;
}

/**
 * Bun.serve closes connections idle for `idleTimeout` (120 s). A paused <video> stops
 * reading, so a long-lived media response would be cut; turn the timeout off for it.
 * `c.env` is the Bun server when served by Bun.serve (undefined under app.request()).
 */
export function disableIdleTimeout(env: unknown, req: Request): void {
  const server = env as { timeout?: (req: Request, seconds: number) => void } | undefined;
  server?.timeout?.(req, 0);
}

/**
 * Identifies the client requesting a transcode of `itemId`, so a seek from the same device
 * immediately kills its previous ffmpeg instead of piling up overlapping streams.
 * Returns undefined when the client cannot be identified (e.g. direct app.request() in tests).
 */
export function transcodeClientKey(env: unknown, req: Request, itemId: string): string | undefined {
  try {
    const cid = new URL(req.url).searchParams.get('cid')?.trim();
    if (cid) return `cid:${cid}:${itemId}`;
  } catch {
    // Fall through to IP-based key.
  }
  const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  if (forwarded) return `${forwarded}:${itemId}`;
  const server = env as { requestIP?: (req: Request) => { address?: string } | null } | undefined;
  const ip = server?.requestIP?.(req)?.address;
  return ip ? `${ip}:${itemId}` : undefined;
}

export { CONTINUE_MIN_SEC };

/** A catalog entry as the stream cache sees it (the duration is read when used). */
export function remoteFileOf(entry: CatalogEntry): RemoteFile {
  return {
    ref: entry.ref,
    version: entry.version,
    size: entry.item.sizeBytes,
    get durationSec() {
      return entry.item.durationSec;
    },
  };
}

/** The position worth caching for Resume, or null (finished, or not in Continue Watching). */
export function resumeSecOf(p: Pick<PlaybackProgress, 'positionSec' | 'finished'>): number | null {
  return p.finished || p.positionSec < CONTINUE_MIN_SEC ? null : p.positionSec;
}

const notFound = (what: string): ApiError => ({ error: `${what} not found` });

/** Declares the optional ?limit= for RPC; never rejects (see recentLimit). */
const recentQuery = validator('query', (q): { limit?: string } => ({
  limit: typeof q.limit === 'string' ? q.limit : undefined,
}));

/**
 * Declares an optional query for RPC without changing anything at runtime. Unlike
 * validator('query'), `query` stays optional in the client's arguments, so adding it to an
 * existing route does not break callers that pass only `param`.
 */
function optionalQuery<Q extends Record<string, string | undefined>>() {
  return createMiddleware<Env, string, { in: { query?: Q }; out: { query: Partial<Q> } }>(
    async (_c, next) => next(),
  );
}
const pageQuery = optionalQuery<{ limit?: string; offset?: string }>();
const albumQuery = optionalQuery<{ album?: string }>();

/** Lenient paging: no/invalid limit = everything; invalid offset = 0. */
function page<T>(list: T[], q: { limit?: string; offset?: string }): T[] {
  const off = Number(q.offset ?? 0);
  const lim = Number(q.limit);
  const start = Number.isInteger(off) && off > 0 ? off : 0;
  const end = q.limit !== undefined && Number.isInteger(lim) && lim > 0 ? start + lim : undefined;
  return start || end !== undefined ? list.slice(start, end) : list;
}

/**
 * Declares the optional ?start= (seconds), ?video=copy (remux: keep the file's H.264/HEVC,
 * convert only the audio) and ?container=ts (MPEG-TS instead of fragmented MP4) for RPC;
 * never rejects (see startSec; any other video = encode, any other container = mp4).
 */
const transcodeQuery = validator(
  'query',
  (q): { start?: string; video?: string; container?: string; cid?: string } => ({
    start: typeof q.start === 'string' ? q.start : undefined,
    video: typeof q.video === 'string' ? q.video : undefined,
    container: typeof q.container === 'string' ? q.container : undefined,
    cid: typeof q.cid === 'string' ? q.cid : undefined,
  }),
);

/** Declares ?at= and the optional ?min= (seconds) of GET /items/:id/remux-start; never rejects. */
const remuxStartQuery = validator('query', (q): { at: string; min?: string } => ({
  at: typeof q.at === 'string' ? q.at : '0',
  min: typeof q.min === 'string' ? q.min : undefined,
}));

/** Lenient: a non-negative number of seconds, clamped to the duration; else 0. */
function startSec(raw: string | undefined, durationSec: number | undefined): number {
  const n = Number(raw ?? 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return durationSec ? Math.min(n, Math.max(0, durationSec - 1)) : n;
}

/** Subtitle files bigger than this are refused (a real one is well under 1 MB). */
const MAX_SUBTITLE_BYTES = 5 * 1024 * 1024;

/** A whole small file's bytes, local (Blob) or remote (openRange); null if unavailable. */
async function readSmallFile(
  source: MediaSource,
  ref: string,
  sizeBytes: number,
): Promise<Uint8Array | null> {
  if (sizeBytes > MAX_SUBTITLE_BYTES) return null;
  const blob = source.file(ref);
  if (blob) return new Uint8Array(await blob.arrayBuffer());
  const res = await source.openRange?.(ref, null, AbortSignal.timeout(30_000));
  if (!res) return null;
  if (res.status !== 200 && res.status !== 206) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  return new Uint8Array(await res.arrayBuffer());
}

const isSeconds = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** PUT /items/:id/progress body: { positionSec >= 0, durationSec > 0 }, else 400. */
const progressBody = validator('json', (body, c) => {
  const b = body as Partial<ProgressUpdate> | null;
  if (!b || !isSeconds(b.positionSec) || b.positionSec < 0) {
    return c.json({ error: 'positionSec must be a number >= 0' } satisfies ApiError, 400);
  }
  if (!isSeconds(b.durationSec) || b.durationSec <= 0) {
    return c.json({ error: 'durationSec must be a number > 0' } satisfies ApiError, 400);
  }
  return { positionSec: b.positionSec, durationSec: b.durationSec } satisfies ProgressUpdate;
});

/** Lenient: anything but a positive integer means the default (20); capped at 200. */
function recentLimit(raw: string | undefined): number {
  const n = Number(raw ?? 20);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 200) : 20;
}

/** GET /api/series/:id: the series with its seasons, saved positions and next episode. */
async function seriesBody(series: SeriesEntry, progress: ProgressStore): Promise<Series> {
  const saved = new Map<string, PlaybackProgress>();
  for (const e of series.episodes) {
    const p = await progress.get(e.item.id);
    if (p) saved.set(e.item.id, p);
  }
  const next = upNextFor(
    series.episodes.map((e) => e.item),
    (id) => saved.get(id),
  );
  return {
    ...series.summary,
    seasons: series.seasons.map((s) => ({
      ...(s.number === undefined ? {} : { number: s.number }),
      label: s.label,
      episodes: s.entries.map((e) => e.item),
    })),
    progress: Object.fromEntries(
      [...saved].map(([id, p]): [string, EpisodeProgress] => [
        id,
        { positionSec: p.positionSec, durationSec: p.durationSec, finished: p.finished },
      ]),
    ),
    upNext: next && { itemId: next.item.id, positionSec: next.positionSec },
  };
}

/**
 * Continue Watching: unfinished positions of 10 s or more, newest first. A series shows once:
 * its episode being watched, or the episode after a finished one (`upNext`, from 0).
 */
async function continueWatching(catalog: Catalog, progress: ProgressStore) {
  const out: ContinueWatching[] = [];
  const all = await progress.all();
  const byId = new Map(all.map((p) => [p.itemId, p]));
  const seen = new Set<string>();
  for (const p of all) {
    const entry = await catalog.entry(p.itemId);
    if (!entry) continue;
    const seriesId = entry.item.episode?.seriesId;
    const series = seriesId ? await catalog.series(seriesId) : undefined;
    if (!series) {
      if (!p.finished && p.positionSec >= CONTINUE_MIN_SEC) out.push({ ...p, item: entry.item });
      continue;
    }
    if (seen.has(series.summary.id)) continue;
    seen.add(series.summary.id);
    const next = upNextFor(
      series.episodes.map((e) => e.item),
      (id) => byId.get(id),
    );
    if (!next || (next.reason !== 'resume' && next.reason !== 'next')) continue;
    const own = byId.get(next.item.id);
    if (next.reason === 'resume' && own) {
      out.push({ ...own, item: next.item });
    } else {
      out.push({
        itemId: next.item.id,
        positionSec: next.positionSec,
        durationSec: next.item.durationSec ?? own?.durationSec ?? 0,
        finished: false,
        updatedAt: p.updatedAt,
        item: next.item,
        upNext: true,
      });
    }
  }
  return out;
}

/** /api/... media routes (mounted under /api). Chained so Hono RPC can infer them. */
export function mediaRoutes({
  catalog,
  posters,
  source,
  transcoder,
  progress,
  streamCache,
  readAhead,
  readAheadMinBytesPerSec = Infinity,
  renditions,
  keyframeTime,
}: MediaDeps) {
  /** Subtitle file versions already warned about (one warning per empty file). */
  const emptySubtitles = new Set<string>();
  return (
    new Hono()
      .get('/categories', async (c) => c.json(await catalog.categories(), 200))

      // Page the ordered category list (no params: the whole category). Every episode of a
      // series is an item here; /tiles has one tile per series.
      .get('/categories/:id/items', pageQuery, async (c) => {
        const items = await catalog.items(c.req.param('id'));
        if (!items) return c.json(notFound('category'), 404);
        return c.json(page(items, c.req.query()), 200);
      })

      // The category as tiles: movies and one SeriesSummary per series, A to Z (paged alike).
      .get('/categories/:id/tiles', pageQuery, async (c) => {
        const tiles = await catalog.tiles(c.req.param('id'));
        if (!tiles) return c.json(notFound('category'), 404);
        return c.json(page(tiles, c.req.query()), 200);
      })

      .get('/series/:id', async (c) => {
        const series = await catalog.series(c.req.param('id'));
        if (!series) return c.json(notFound('series'), 404);
        return c.json(await seriesBody(series, progress), 200);
      })

      // One level of a category: its albums (subfolders, media categories) and own items.
      .get('/categories/:id/album', albumQuery, async (c) => {
        const album = await catalog.album(c.req.param('id'), c.req.query('album') ?? '');
        if (!album) return c.json(notFound('album'), 404);
        return c.json(album, 200);
      })

      .get('/items/:id', async (c) => {
        const entry = await catalog.entry(c.req.param('id'));
        if (!entry) return c.json(notFound('item'), 404);
        return c.json(entry.item, 200);
      })

      // An item's poster, or a series' (by its series id).
      .get('/items/:id/poster', async (c) => {
        const entry = await catalog.posterEntry(c.req.param('id'));
        if (!entry) return c.json(notFound('item'), 404);
        const shape =
          entry.posterShape ??
          (await catalog.category(entry.item.categoryId))?.posterShape ??
          'wide';
        let poster: Poster;
        try {
          poster = await posters.get(entry, shape);
        } catch (err) {
          console.warn(`poster generation failed for ${entry.item.id}:`, (err as Error).message);
          return c.json({ error: 'poster generation failed' } satisfies ApiError, 500, {
            'cache-control': 'no-store',
          });
        }
        // Stand-ins: never cached. A good poster under its current version (the item's
        // posterUrl): cached for good, since a new source gives a new URL. Any other URL
        // (an old `v`, none): revalidated every time against the ETag.
        const etag = `"${poster.version}"`;
        const headers: Record<string, string> = { 'content-type': 'image/jpeg' };
        if (poster.provisional) headers['cache-control'] = 'no-store';
        else if (c.req.query('v') === poster.version) {
          headers['cache-control'] = 'public, max-age=31536000, immutable';
          headers.etag = etag;
        } else {
          headers['cache-control'] = 'no-cache';
          headers.etag = etag;
          const inm = c.req.header('if-none-match');
          if (inm && inm.split(',').some((t) => t.trim() === etag)) {
            return new Response(null, { status: 304, headers });
          }
        }
        // A Bun.file() body is sent straight from disk (sendfile).
        return new Response(Bun.file(poster.file), { headers });
      })

      // Direct play: the file's bytes with HTTP range (seeking). HEAD is answered by this
      // GET handler too (Hono drops the body), with the same headers.
      .get('/items/:id/stream', async (c) => {
        const entry = await catalog.entry(c.req.param('id'));
        if (!entry || !source) return c.json(notFound('item'), 404);
        const st = await source.stat(entry.ref);
        if (!st) return c.json(notFound('file'), 404);
        const rangeOpts = {
          contentType: contentTypeFor(entry.name),
          etag: etagFor(st.version),
          lastModified: st.addedAt,
        };
        const blob = source.file(entry.ref);
        if (blob) {
          disableIdleTimeout(c.env, c.req.raw);
          return rangeResponse(c.req.raw, blob, rangeOpts);
        }
        // Remote (Drive): pass the range upstream and stream the answer through.
        const { openRange } = source;
        if (!openRange) return c.json(notFound('file'), 404);
        disableIdleTimeout(c.env, c.req.raw);
        const file = {
          ref: entry.ref,
          version: st.version,
          size: st.sizeBytes,
          durationSec: entry.item.durationSec,
        };
        const cache = entry.item.kind === 'video' ? streamCache : null;
        const d = entry.item.durationSec ?? 0;
        const fast = d > 0 && st.sizeBytes / d >= readAheadMinBytesPerSec;
        const local = cache
          ? {
              lookup: (range: ByteRange) => cache.lookup(file, range),
              // A player opening the file at 0 asks for the end next: start reading it now.
              onRequest: (range: ByteRange | null) => cache.onRequest(file, range),
              ...(fast && readAhead ? { readAhead } : {}),
            }
          : undefined;
        return proxyRangeResponse(
          c.req.raw,
          st.sizeBytes,
          rangeOpts,
          (range, signal) => openRange.call(source, entry.ref, range, signal),
          local,
        );
      })

      // The TV version of a high-bitrate video (item.tv), from disk with HTTP ranges. 404 until
      // it is made; `?v=` in item.tv.url only changes the URL when the file does.
      .get('/items/:id/tv', async (c) => {
        const entry = await catalog.entry(c.req.param('id'));
        const tv = entry && renditions?.file(entry.item, entry.version);
        if (!entry || !tv) return c.json(notFound('TV version'), 404);
        disableIdleTimeout(c.env, c.req.raw);
        return rangeResponse(c.req.raw, Bun.file(tv.path), {
          contentType: 'video/mp4',
          etag: etagFor(tv.name),
        });
      })

      // Fallback playback: live fragmented MP4 (H.264 + AAC) from ?start=<sec>. No ranges:
      // to seek, the player requests again with a new start. The stream's own timeline
      // starts at 0, so the real position is start + video.currentTime. ?video=copy keeps
      // an H.264/HEVC video stream as it is (a remux; for any other codec it is encoded).
      // ?container=ts sends the same streams as MPEG-TS (video/mp2t).
      .get('/items/:id/transcode', transcodeQuery, async (c) => {
        const entry = await catalog.entry(c.req.param('id'));
        if (!entry || !source || entry.item.kind !== 'video') return c.json(notFound('video'), 404);
        const query = c.req.valid('query');
        const start = startSec(query.start, entry.item.durationSec);
        const codec = entry.item.videoCodec;
        const mode: VideoMode =
          query.video === 'copy' && codec && COPYABLE_VIDEO.has(codec) ? 'copy' : 'encode';
        const container: StreamContainer = query.container === 'ts' ? 'ts' : 'mp4';
        const headers = {
          'content-type': CONTAINER_TYPES[container],
          'accept-ranges': 'none',
          'cache-control': 'no-store',
          'x-transcode-start': String(start),
          'x-transcode-video': mode,
        };
        // HEAD: describe the stream without starting ffmpeg.
        if (c.req.method === 'HEAD') return new Response(null, { status: 200, headers });
        const input = await source.ffmpegInput(entry.ref);
        if (!input) return c.json(notFound('file'), 404);
        const clientKey = transcodeClientKey(c.env, c.req.raw, entry.item.id);
        const result = await transcoder.start(
          input,
          start,
          c.req.raw.signal,
          { mode, codec, container },
          clientKey,
        );
        if (!result.ok) {
          if (result.status === 500) console.warn(`transcode ${entry.item.id}: ${result.error}`);
          const retry = result.status === 503 ? { 'retry-after': '2' } : undefined;
          return c.json({ error: result.error } satisfies ApiError, result.status, retry);
        }
        disableIdleTimeout(c.env, c.req.raw);
        return new Response(result.body, { status: 200, headers });
      })

      // Where a remux (/transcode?video=copy) asked to start at ?at= really starts: a copied
      // video starts at a keyframe, so the player uses this as the remux's start and as its
      // offset (position, subtitles). ?min= (a forward seek) moves it to the first keyframe at
      // or after min when the one at or before `at` is earlier. RemuxStart.
      .get('/items/:id/remux-start', remuxStartQuery, async (c) => {
        const entry = await catalog.entry(c.req.param('id'));
        if (!entry || entry.item.kind !== 'video') return c.json(notFound('video'), 404);
        const query = c.req.valid('query');
        const at = startSec(query.at, entry.item.durationSec);
        const rawMin = query.min === undefined ? Number.NaN : Number(query.min);
        const min = Number.isFinite(rawMin) && rawMin > 0 ? rawMin : undefined;
        const codec = entry.item.videoCodec;
        const copyable = !!codec && COPYABLE_VIDEO.has(codec);
        const keyframe =
          at > 0 && copyable && keyframeTime
            ? await keyframeTime(entry.ref, at, min).catch(() => null)
            : null;
        if (at > 0 && copyable && keyframe === null) {
          console.warn(`remux-start ${entry.item.id}: no keyframe found near ${at} s`);
        }
        const body: RemuxStart =
          keyframe === null
            ? { startSec: at, exact: at === 0 }
            : { startSec: Math.round(keyframe * 1000) / 1000, exact: true };
        return c.json(body, 200);
      })

      // A sidecar subtitle as WebVTT (SRT and MicroDVD converted, legacy encodings decoded to
      // UTF-8). A file with no cues is served empty with one warning in the log.
      // `file` is '<subtitleId>.vtt'; use the track's `url` from the item. CORS (for the
      // packaged TV app's origin) comes from the /api middleware in app.ts.
      .get('/items/:id/subtitles/:file', async (c) => {
        const entry = await catalog.entry(c.req.param('id'));
        const file = c.req.param('file');
        const subId = file.endsWith('.vtt') ? file.slice(0, -4) : null;
        const track = subId ? entry?.subtitles.find((t) => t.id === subId) : undefined;
        if (!entry || !track || !source) return c.json(notFound('subtitle'), 404);
        const st = await source.stat(track.ref);
        if (!st) return c.json(notFound('subtitle'), 404);
        const rawShift = Number(c.req.query('shift') ?? 0);
        const shift = Number.isFinite(rawShift) && rawShift > 0 ? rawShift : 0;
        const etag = etagFor(`${st.version}-${track.id}${shift > 0 ? `-s${shift}` : ''}`);
        const headers = {
          'content-type': 'text/vtt; charset=utf-8',
          'cache-control': 'public, max-age=3600, must-revalidate',
          etag,
        };
        const inm = c.req.header('if-none-match');
        if (inm && inm.split(',').some((t) => t.trim() === etag)) {
          return new Response(null, { status: 304, headers });
        }
        const bytes = await readSmallFile(source, track.ref, st.sizeBytes);
        if (!bytes) return c.json(notFound('subtitle'), 404);
        const {
          vtt,
          cues,
          source: kind,
        } = await convertSubtitle(bytes, track.format, {
          lang: track.lang,
          videoFps: () => catalog.frameRate(entry),
        });
        if (cues === 0 && !emptySubtitles.has(`${track.ref}@${st.version}`)) {
          emptySubtitles.add(`${track.ref}@${st.version}`);
          console.warn(
            `subtitles ${entry.item.id} "${entry.item.title}": ${track.name} has no cues (${kind}), serving an empty track`,
          );
        }
        const body = shift > 0 ? shiftWebVtt(vtt, shift) : vtt;
        return new Response(body, { status: 200, headers });
      })

      // Continue Watching (see continueWatching); positions for items no longer in the
      // library are skipped.
      .get('/progress', async (c) => c.json(await continueWatching(catalog, progress), 200))

      // The item's resume position, or null if it was never played.
      .get('/items/:id/progress', async (c) => {
        const id = c.req.param('id');
        if (!(await catalog.entry(id))) return c.json(notFound('item'), 404);
        const p: PlaybackProgress | null = (await progress.get(id)) ?? null;
        return c.json(p, 200);
      })

      .put('/items/:id/progress', progressBody, async (c) => {
        const id = c.req.param('id');
        if (!(await catalog.entry(id))) return c.json(notFound('item'), 404);
        const { positionSec, durationSec } = c.req.valid('json');
        const saved = await progress.set(id, positionSec, durationSec);
        // Cache the bytes at the new position for Resume (after the saves stop).
        const entry = await catalog.entry(id);
        if (streamCache && entry?.item.kind === 'video') {
          streamCache.setResume(remoteFileOf(entry), resumeSecOf(saved));
        }
        return c.json(saved, 200);
      })

      .get('/recent', recentQuery, async (c) => {
        const limit = recentLimit(c.req.valid('query').limit);
        return c.json(await catalog.recent(limit), 200);
      })

      // Newest first as tiles: a series once, where its newest episode would be.
      .get('/recent/tiles', recentQuery, async (c) => {
        const limit = recentLimit(c.req.valid('query').limit);
        return c.json(await catalog.recentTiles(limit), 200);
      })

      .post('/rescan', async (c) => {
        const snap = await catalog.rescan();
        posters.clearFailures();
        return c.json(
          { itemCount: snap.all.length, scannedAt: new Date(snap.scannedAt).toISOString() },
          200,
        );
      })
  );
}
