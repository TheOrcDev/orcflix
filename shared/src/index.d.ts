// OrcFlix API contract v1. Types only: import with `import type { ... } from '@orcflix/shared'`.

/** wide = 16:9 (default, poster 640x360), tall = 2:3 (poster 400x600). */
export type PosterShape = 'wide' | 'tall';

export type MediaKind = 'video' | 'photo';

/**
 * movies: films and shows (movie folders, posters from the folder, images are never items).
 * media: photos and personal clips (images and videos are both items).
 */
export type CategoryKind = 'movies' | 'media';

/** One direct subfolder of the library root (MEDIA_ROOT, or the Drive root folder). */
export interface Category {
  /** Slug of the folder name: 'Movies' -> 'movies', 'holiday pics' -> 'holiday-pics'. */
  id: string;
  /** The folder name, or the label from categories.json. */
  label: string;
  kind: CategoryKind;
  /** Icon name the client maps to an SVG, e.g. 'film', 'tv', 'smile', 'camera', 'image'. */
  icon: string;
  posterShape: PosterShape;
  itemCount: number;
}

export interface MediaItem {
  /** Opaque, URL-safe, stable across restarts (later a Drive file id). */
  id: string;
  categoryId: string;
  /**
   * Display title. Movie categories: the movie folder's or file's name without release junk
   * ('The.Goblin.Code.1999.1080p.BluRay.x264-GROUP' -> 'The Goblin Code'). Media categories: the file
   * name without its extension, dots/underscores as spaces.
   */
  title: string;
  /** Movie categories: release year from the name (1999), for sorting; never in `title`. */
  year?: number;
  kind: MediaKind;
  /** '/api/items/<id>/poster' */
  posterUrl: string;
  /**
   * The shape of the image at `posterUrl`: the category's, except episodes, which are 16:9
   * frames ('wide'). Rows that mix categories size each tile by it. Older servers leave it out:
   * then use the category's posterShape ('wide' for episodes).
   */
  posterShape?: PosterShape;
  /** Videos only, from ffprobe. */
  durationSec?: number;
  sizeBytes: number;
  /** ISO date (file mtime for local, createdTime for Drive). */
  addedAt: string;
  /**
   * Videos only. 'direct': play `/api/items/<id>/stream` (HTTP range, native seeking).
   * 'transcode': play `/api/items/<id>/transcode?start=<sec>` (live fMP4; seek by restarting).
   */
  playback?: Playback;
  /** Videos only, from ffprobe: 'mp4', 'm4v', 'mov', '3gp', 'mkv', 'webm', 'avi', 'mpeg', ... */
  container?: string;
  /** Videos only, ffprobe codec name: 'h264', 'hevc', 'vp9', 'mpeg4', ... */
  videoCodec?: string;
  /** Videos only, ffprobe profile: 'High', 'High 10', 'Main', 'Main 10', ... */
  videoProfile?: string;
  /** Videos only, ffprobe pixel format: 'yuv420p', 'yuv420p10le', ... (10-bit H.264 -> transcode) */
  pixFmt?: string;
  /** Videos only: sidecar subtitles next to the file (Movie.srt, Movie.en.srt, Movie.sr.vtt). */
  subtitles?: SubtitleTrack[];
  /** Videos with audio only, ffprobe codec name: 'aac', 'ac3', 'eac3', 'mp3', 'opus', ... */
  audioCodec?: string;
  /**
   * A TV version of the file once it is made: a plain MP4 (H.264 + stereo AAC, moov at the
   * front, the file's duration) served with HTTP ranges at `url`. Videos above
   * RENDITION_MIN_MBIT (GoPro clips) get a 1080p one at most 10 Mbit/s; files that are not an
   * MP4 the TV plays (`playback: 'transcode'`, or H.264 in MKV/AVI or with AC3/DTS sound) get
   * one with their H.264 copied as it is (else encoded) and AAC sound. Players try it first;
   * the file stays the fallback.
   */
  tv?: TvRendition;
  /**
   * Episodes of a series only. `title` is then '<series> – <label>' ('Moss Knight – S1 E2 ·
   * The Princess'); show `episode.label` where the series is already on screen.
   */
  episode?: EpisodeInfo;
}

/** Where an episode belongs (MediaItem.episode). */
export interface EpisodeInfo {
  seriesId: string;
  seriesTitle: string;
  /** Season number ('Season 2' folder, or S02E01 in the name); none for series without seasons. */
  season?: number;
  /** The season's label: 'Season 2', 'Volume 1', 'Specials', a folder name, or 'Episodes'. */
  seasonLabel: string;
  /** Episode number in its season, when the name has one. */
  number?: number;
  /** The episode's own title (no series name, numbers or release junk), when there is one. */
  episodeTitle?: string;
  /** 'S1 E2 · The Princess', 'S1 E2', 'E1 · Title', 'Episode 1', 'Volume 3', or the title. */
  label: string;
}

/**
 * A series as one tile in a movie category (GET /api/categories/:id/tiles, /api/recent/tiles). Open it with
 * GET /api/series/:id. Its poster is the series folder's poster.jpg (folder/cover, or the only
 * image), else a frame of its first episode.
 */
export interface SeriesSummary {
  kind: 'series';
  id: string;
  categoryId: string;
  /** The series folder's name, cleaned like a movie title. */
  title: string;
  year?: number;
  /** '/api/items/<seriesId>/poster?shape=<shape>&v=<format>.<hash>' (same scheme as items). */
  posterUrl: string;
  /** The poster's shape: the category's. Older servers leave it out (use the category's). */
  posterShape?: PosterShape;
  /** ISO date of the newest episode. */
  addedAt: string;
  seasonCount: number;
  episodeCount: number;
}

/** A movie, photo or clip (MediaItem) or a series (SeriesSummary): one tile in a grid or row. */
export type LibraryTile = MediaItem | SeriesSummary;

export interface Season {
  /** None for 'Specials', other named groups and series without seasons. */
  number?: number;
  label: string;
  /** In play order. */
  episodes: MediaItem[];
}

/** Where an episode stopped (Series.progress). */
export interface EpisodeProgress {
  positionSec: number;
  durationSec: number;
  finished: boolean;
}

/** GET /api/series/:id: the series with its seasons, episodes and what to play next. */
export interface Series extends SeriesSummary {
  /** Numbered seasons in order, then Specials and other groups. */
  seasons: Season[];
  /** Saved positions by episode id (episodes never played are left out). */
  progress: Record<string, EpisodeProgress>;
  /**
   * The episode to play from the series screen: the one being watched (at its position), the
   * one after the last finished one, else the first (positionSec 0).
   */
  upNext: { itemId: string; positionSec: number } | null;
}

/** 'sub' is MicroDVD text; '.srt' files holding MicroDVD are told by content and stay 'srt'. */
export type SubtitleFormat = 'srt' | 'vtt' | 'sub';

/** A sidecar subtitle file, always served as WebVTT at `url`. */
export interface SubtitleTrack {
  /** Stable, URL-safe id (from the sidecar's file name). */
  id: string;
  /** Short language code ('en', 'sr'), the raw tag when unknown, 'und' when the name has none. */
  lang: string;
  /** Picker label: 'English', 'Serbian', 'Serbian (forced)', 'Default', or the raw tag. */
  label: string;
  /** The sidecar's own format; the server always sends WebVTT. */
  format: SubtitleFormat;
  /** '/api/items/<itemId>/subtitles/<id>.vtt' (use as `<track src>`; CORS-enabled). */
  url: string;
}

/** A subfolder of a media category (a trip, a day), as a tile in its parent album. */
export interface AlbumSummary {
  /** Opaque, URL-safe; pass as `?album=` to GET /api/categories/:id/album. */
  id: string;
  /** The folder name. */
  name: string;
  /** Photos and videos inside, at any depth. */
  itemCount: number;
  /** Poster URL of the album's first item ('/api/items/<id>/poster'). */
  coverUrl: string;
}

/**
 * One level of a media category (GET /api/categories/:id/album?album=<id>): its subfolders
 * and its own photos and videos. Without `album`, the category's top level (id '').
 * Movie categories have one level: every item, no albums.
 */
export interface Album {
  id: string;
  categoryId: string;
  /** The folder name; the category label at the top. */
  name: string;
  /** From the top (id '', the category label) down to this album, inclusive. */
  breadcrumb: Array<{ id: string; name: string }>;
  /** Subfolders with anything in them, by name (numbers in names sort as numbers). */
  albums: AlbumSummary[];
  /** Photos and videos directly in this folder, by file name (camera order). */
  items: MediaItem[];
}

/** How the TV should play a video (see MediaItem.playback). */
export type Playback = 'direct' | 'transcode';

/** A saved resume position (GET/PUT /api/items/:id/progress). */
export interface PlaybackProgress {
  itemId: string;
  positionSec: number;
  durationSec: number;
  /** At 95%+ (or, for videos over 20 min, in the last 2 min). Left out of Continue Watching. */
  finished: boolean;
  /** ISO date of the last save. */
  updatedAt: string;
}

/** Body of PUT /api/items/:id/progress. */
export interface ProgressUpdate {
  positionSec: number;
  durationSec: number;
}

/**
 * GET /api/items/:id/remux-start?at=<sec>[&min=<sec>]: where a remux (/transcode?video=copy)
 * asked to start at `at` really starts, the time of a video keyframe (a copied video can only
 * start at one). Pass it as the remux's `start` and use it as the stream's offset. `at` itself
 * when the item is not remuxed or no keyframe was found (`exact` false).
 */
export interface RemuxStart {
  startSec: number;
  exact: boolean;
}

/**
 * Container of a /api/items/:id/transcode stream (?container=): fragmented MP4 (the default)
 * or MPEG-TS (`ts`, video/mp2t).
 */
export type StreamContainer = 'mp4' | 'ts';

/** One Continue Watching entry (GET /api/progress): the progress plus its item. */
export interface ContinueWatching extends PlaybackProgress {
  item: MediaItem;
  /**
   * A series' next episode after a finished one (positionSec 0, never played). A series shows
   * once: its latest episode, or this.
   */
  upNext?: boolean;
}

/** Error body for 4xx/5xx responses. */
export interface ApiError {
  error: string;
}

/**
 * POST /api/client-log: one diagnostics event from a client (the TV build sends its viewport,
 * focus state and first keys), written to the server log as one line. Answered with 204.
 */
export interface ClientLogEntry {
  /** A short name: letters, digits, `_`, `.`, `:` and `-`. */
  event: string;
  /** Flat fields; strings are cut to 300 characters, at most 40 fields. */
  data?: Record<string, string | number | boolean | null>;
}

/** A TV version of a video: a plain MP4 (`MediaItem.tv`). */
export interface TvRendition {
  /** '/api/items/<id>/tv?v=<version>' (ranges, a real length; seek with currentTime). */
  url: string;
  width: number;
  height: number;
  /** Average bitrate of the rendition (video + audio), in kbit/s. */
  bitrateKbps: number;
}
