import path from 'node:path';
import { corsOrigins } from './cors.js';
import { DEFAULT_ROOT_FOLDER_NAME } from './drive/source.js';
import { DEFAULT_CACHE_MAX_BYTES } from './media/cache-budget.js';

/** The server package directory (this file lives in src/). */
export const serverRoot = path.resolve(import.meta.dir, '..');

/** Environment variables as a plain map (Bun.env / process.env, or a test object). */
export type Env = Record<string, string | undefined>;

export type MediaSourceKind = 'local' | 'drive';

/** SERVER_ENGINE: node (node:http in Bun, keeps Content-Length on streams) or bun (Bun.serve). */
export type ServerEngine = 'node' | 'bun';

export interface Config {
  port: number;
  /** SERVER_ENGINE (default node): see server/src/serve.ts for why. */
  serverEngine: ServerEngine;
  /** MEDIA_SOURCE: where media comes from (default local). */
  mediaSource: MediaSourceKind;
  host: string;
  /** Absolute path of the local media library, or undefined when not configured. */
  mediaRoot: string | undefined;
  /** Absolute path for caches (posters, probe cache). */
  dataDir: string;
  /** Absolute path of the default category settings (used when there is no database). */
  categoriesFile: string;
  /** DATABASE_URL: Postgres with the category_settings table. Secret; never logged. */
  databaseUrl: string | undefined;
  /** CATEGORIES_TTL_SEC: reload the category settings from the database this often. */
  categoriesTtlSec: number;
  ffmpegPath: string;
  ffprobePath: string;
  /** Rescan the library in the background when the last scan is older than this. 0 = never. */
  scanTtlSec: number;
  /** Max concurrent ffmpeg/ffprobe jobs (probes, posters). */
  ffmpegConcurrency: number;
  /** Max concurrent live transcodes (separate from ffmpegConcurrency). */
  transcodeConcurrency: number;
  /**
   * STREAM_CACHE_MB: disk cap of the stream cache (first/last bytes of remote videos, in
   * DATA_DIR/stream-cache). 0 turns it off. Default 4096.
   */
  streamCacheMb: number;
  /**
   * MEDIA_CACHE_GB: disk cap of the media cache (whole copies of remote videos, in
   * DATA_DIR/media-cache, GiB). 0 turns it off. Default 400.
   */
  mediaCacheGb: number;
  /** ORCFLIX_CACHE_MAX_BYTES: combined cap of media-cache, renditions and stream-cache. */
  cacheMaxBytes?: number;
  /** MEDIA_CACHE_PREFETCH: copy every remote video in the background (default off). */
  mediaCachePrefetch?: boolean;
  /**
   * RENDITION_MIN_MBIT: videos at or above this average bitrate get a 1080p TV version in
   * DATA_DIR/renditions (made from the media cache's copy). 0 turns it off. Default 20.
   */
  renditionMinMbit: number;
  /** RENDITION_THREADS: x264 threads for the TV versions (run under nice 19). Default 12. */
  renditionThreads: number;
  /**
   * READAHEAD_MIN_MBIT: remote videos at or above this average bitrate (Mbit/s) are read on
   * two Drive connections. 0 turns it off. Default 32 (GoPro 4K/2.7K at 60 Mbit/s qualify).
   */
  readAheadMinMbit: number;
  /** CORS_ORIGINS: origins allowed to call /api cross-origin (the TV app, the dev server). */
  corsOrigins: string[];
  /** Google Drive (MEDIA_SOURCE=drive). Secrets stay in server/.env, never in the repo. */
  drive: {
    clientId: string | undefined;
    clientSecret: string | undefined;
    /** Root folder by id (wins) or by name (DRIVE_ROOT_FOLDER_NAME, default 'My Videos'). */
    rootFolderId: string | undefined;
    rootFolderName: string;
    /** Max concurrent Drive metadata calls during a scan. */
    apiConcurrency: number;
  };
}

/** Relative paths are resolved against the server package directory, not the cwd. */
function resolvePath(value: string): string {
  return path.resolve(serverRoot, value);
}

function positiveInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function cacheMaxBytes(value: string | undefined): number {
  const raw = value?.trim();
  if (!raw) return DEFAULT_CACHE_MAX_BYTES;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n)) {
    throw new Error('ORCFLIX_CACHE_MAX_BYTES must be a non-negative whole number of bytes');
  }
  return n;
}

function mediaSourceKind(value: string | undefined): MediaSourceKind {
  const v = (value ?? 'local').trim().toLowerCase();
  if (v === 'local' || v === '') return 'local';
  if (v === 'drive') return 'drive';
  throw new Error(`MEDIA_SOURCE must be 'local' or 'drive', got '${value}'`);
}

/** Bun loads `.env` from the working directory (server/ under `bun run dev`) into Bun.env. */
export function loadConfig(env: Env = Bun.env): Config {
  return {
    port: Number(env.PORT ?? 3001),
    serverEngine: env.SERVER_ENGINE?.trim().toLowerCase() === 'bun' ? 'bun' : 'node',
    mediaSource: mediaSourceKind(env.MEDIA_SOURCE),
    host: env.HOST ?? '0.0.0.0',
    mediaRoot: env.MEDIA_ROOT ? resolvePath(env.MEDIA_ROOT) : undefined,
    dataDir: resolvePath(env.DATA_DIR ?? './.data'),
    categoriesFile: resolvePath(env.CATEGORIES_FILE ?? './categories.json'),
    databaseUrl: env.DATABASE_URL?.trim() || undefined,
    categoriesTtlSec: positiveInt(env.CATEGORIES_TTL_SEC, 30),
    ffmpegPath: env.FFMPEG_PATH ?? 'ffmpeg',
    ffprobePath: env.FFPROBE_PATH ?? 'ffprobe',
    scanTtlSec: positiveInt(env.SCAN_TTL_SEC, 600),
    ffmpegConcurrency: Math.max(1, positiveInt(env.FFMPEG_CONCURRENCY, 4)),
    transcodeConcurrency: Math.max(1, positiveInt(env.TRANSCODE_CONCURRENCY, 2)),
    streamCacheMb: positiveInt(env.STREAM_CACHE_MB, 4096),
    mediaCacheGb: positiveInt(env.MEDIA_CACHE_GB, 400),
    cacheMaxBytes: cacheMaxBytes(env.ORCFLIX_CACHE_MAX_BYTES),
    mediaCachePrefetch: /^(1|true|yes|on)$/i.test(env.MEDIA_CACHE_PREFETCH?.trim() ?? ''),
    renditionMinMbit: positiveInt(env.RENDITION_MIN_MBIT, 20),
    renditionThreads: Math.max(1, positiveInt(env.RENDITION_THREADS, 12)),
    readAheadMinMbit: positiveInt(env.READAHEAD_MIN_MBIT, 32),
    corsOrigins: corsOrigins(env),
    drive: {
      clientId: env.DRIVE_CLIENT_ID || undefined,
      clientSecret: env.DRIVE_CLIENT_SECRET || undefined,
      rootFolderId: env.DRIVE_ROOT_FOLDER_ID || undefined,
      rootFolderName: env.DRIVE_ROOT_FOLDER_NAME?.trim() || DEFAULT_ROOT_FOLDER_NAME,
      apiConcurrency: Math.max(1, positiveInt(env.DRIVE_API_CONCURRENCY, 4)),
    },
  };
}
