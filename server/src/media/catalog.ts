import { createHash } from 'node:crypto';
import { rename } from 'node:fs/promises';
import path from 'node:path';
import type {
  Album,
  Category,
  CategoryKind,
  LibraryTile,
  MediaItem,
  PosterShape,
  SeriesSummary,
  SubtitleTrack,
} from '@orcflix/shared';
import {
  buildCategories,
  defaultIcon,
  type CategoryConfig,
  type CategoryOverrides,
} from '../categories.js';
import type { FfmpegTools } from './ffmpeg.js';
import { withCachedInputs } from './cache-budget.js';
import { kindOf } from './kinds.js';
import {
  detectKind,
  planCategory,
  type PlannedItem,
  type PlannedSeries,
  type PlannedSubtitle,
} from './layout.js';
import { posterUrlFor } from './posters.js';
import { PROBE_VERSION, playbackFor, probeFrameRate, probeMedia, type ProbeInfo } from './probe.js';
import type { MediaSource, SourceFile, SourceFolder } from './source.js';
import { readHead, SubtitleLanguages } from './subtitle-language.js';
import { normalizeLanguage, numberLabels } from './subtitles.js';

/** A MediaItem plus the server-only bits needed to find the file again. */
export interface CatalogEntry {
  item: MediaItem;
  ref: string;
  /** File name with extension (for the Content-Type). */
  name: string;
  version: string;
  /** Matched sidecar subtitles (item.subtitles plus the source ref to read them). */
  subtitles: Array<SubtitleTrack & { ref: string; base: string; name: string }>;
  /** The image the poster is made from (a movie folder's poster.jpg ...); else a frame. */
  poster?: { ref: string; name: string; version: string };
  /** Folder names from the category folder down to the file's folder. */
  path: string[];
  /** The poster's shape when not the category's (episodes: wide frames). */
  posterShape?: PosterShape;
}

/** A series after the scan: its tile, its seasons, and what its poster is made from. */
export interface SeriesEntry {
  summary: SeriesSummary;
  seasons: Array<{ number?: number; label: string; entries: CatalogEntry[] }>;
  /** Every episode in play order. */
  episodes: CatalogEntry[];
  /**
   * The poster's source under the series id: the series folder's image, else a frame of the
   * first episode (so posterVersion and the poster cache work as for items).
   */
  posterEntry: CatalogEntry;
}

/** A folder of a media category with items somewhere under it. */
interface AlbumNode {
  id: string;
  name: string;
  parent: AlbumNode | null;
  children: Map<string, AlbumNode>;
  entries: CatalogEntry[];
  count: number;
}

/** Names with numbers in them sort as people expect: 'Day 2' before 'Day 10'. */
const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

function albumIdFor(categoryId: string, path: string[]): string {
  return createHash('sha256')
    .update([categoryId, ...path].join('\0'))
    .digest('base64url')
    .slice(0, 12);
}

/** The album tree of one category (movie categories: everything at the top, no albums). */
function buildAlbums(
  categoryId: string,
  label: string,
  kind: CategoryKind,
  entries: CatalogEntry[],
): Map<string, AlbumNode> {
  const top: AlbumNode = {
    id: '',
    name: label,
    parent: null,
    children: new Map(),
    entries: [],
    count: 0,
  };
  const byId = new Map([['', top]]);
  for (const entry of entries) {
    let node = top;
    node.count++;
    for (let i = 0; kind === 'media' && i < entry.path.length; i++) {
      const name = entry.path[i];
      let child = node.children.get(name);
      if (!child) {
        const id = albumIdFor(categoryId, entry.path.slice(0, i + 1));
        child = { id, name, parent: node, children: new Map(), entries: [], count: 0 };
        node.children.set(name, child);
        byId.set(id, child);
      }
      node = child;
      node.count++;
    }
    node.entries.push(entry);
  }
  if (kind === 'media') {
    for (const node of byId.values()) {
      node.entries.sort((a, b) => natural.compare(a.name, b.name));
    }
  }
  return byId;
}

function firstItem(node: AlbumNode): CatalogEntry | undefined {
  if (node.entries[0]) return node.entries[0];
  for (const child of [...node.children.values()].sort((a, b) => natural.compare(a.name, b.name))) {
    const hit = firstItem(child);
    if (hit) return hit;
  }
  return undefined;
}

/** A category after the scan: its kind and icon are decided. */
export interface ScannedCategory extends CategoryConfig {
  kind: CategoryKind;
}

/** Copy ffprobe's findings onto an item (a known duration stays if ffprobe has none). */
function applyProbe(item: MediaItem, info: ProbeInfo | null): void {
  if (info?.durationSec !== undefined) item.durationSec = info.durationSec;
  item.playback = playbackFor(info);
  if (info?.container) item.container = info.container;
  if (info?.videoCodec) item.videoCodec = info.videoCodec;
  if (info?.audioCodec) item.audioCodec = info.audioCodec;
  if (info?.videoProfile) item.videoProfile = info.videoProfile;
  if (info?.pixFmt) item.pixFmt = info.pixFmt;
}

/** Opaque, URL-safe and stable: hash of the source kind and the file's ref. */
export function itemIdFor(sourceKind: string, ref: string): string {
  return createHash('sha256').update(`${sourceKind}:${ref}`).digest('base64url').slice(0, 16);
}

const byNewest = (a: CatalogEntry, b: CatalogEntry) =>
  b.item.addedAt.localeCompare(a.item.addedAt) || a.item.title.localeCompare(b.item.title);

const movieTitles = new Intl.Collator('sr-Latn', { numeric: true, sensitivity: 'accent' });

type Titled = Pick<LibraryTile, 'id' | 'title' | 'year'>;

function byTitle(a: Titled, b: Titled): number {
  const yearA = a.year ?? Number.MAX_SAFE_INTEGER;
  const yearB = b.year ?? Number.MAX_SAFE_INTEGER;
  return (
    movieTitles.compare(a.title, b.title) ||
    yearA - yearB ||
    Number(a.id > b.id) - Number(a.id < b.id)
  );
}

const byMovieTitle = (a: CatalogEntry, b: CatalogEntry) => byTitle(a.item, b.item);

/** A series' id: like an item's, from the series folder's ref (Drive: the folder id). */
export function seriesIdFor(sourceKind: string, folderRef: string): string {
  return itemIdFor(sourceKind, `series:${folderRef}`);
}

/** The series of each episode, as one SeriesEntry per series folder. */
function buildSeries(
  categoryId: string,
  shape: PosterShape,
  episodes: Array<{ entry: CatalogEntry; series: PlannedSeries }>,
): SeriesEntry[] {
  const groups = new Map<PlannedSeries, CatalogEntry[]>();
  for (const { entry, series } of episodes) {
    const list = groups.get(series) ?? [];
    list.push(entry);
    groups.set(series, list);
  }
  return [...groups].map(([planned, entries]) => {
    const first = entries[0];
    const id = first.item.episode!.seriesId;
    const seasons: SeriesEntry['seasons'] = [];
    for (const entry of entries) {
      const ep = entry.item.episode!;
      let season = seasons.at(-1);
      if (!season || season.label !== ep.seasonLabel || season.number !== ep.season) {
        season = {
          ...(ep.season === undefined ? {} : { number: ep.season }),
          label: ep.seasonLabel,
          entries: [],
        };
        seasons.push(season);
      }
      season.entries.push(entry);
    }
    const addedAt = entries.map((e) => e.item.addedAt).reduce((a, b) => (a > b ? a : b));
    const posterEntry: CatalogEntry = {
      item: {
        id,
        categoryId,
        title: planned.title,
        kind: 'video',
        posterUrl: '',
        sizeBytes: first.item.sizeBytes,
        addedAt,
        // A frame grab needs the first episode's duration, which a background probe may add.
        get durationSec() {
          return first.item.durationSec;
        },
      },
      ref: first.ref,
      name: first.name,
      version: first.version,
      subtitles: [],
      path: first.path,
    };
    if (planned.poster) {
      const { ref, name, version } = planned.poster;
      posterEntry.poster = { ref, name, version };
    }
    const summary: SeriesSummary = {
      kind: 'series',
      id,
      categoryId,
      title: planned.title,
      ...(planned.year === undefined ? {} : { year: planned.year }),
      posterUrl: posterUrlFor(posterEntry, shape),
      posterShape: shape,
      addedAt,
      seasonCount: seasons.length,
      episodeCount: entries.length,
    };
    return { summary, seasons, episodes: entries, posterEntry };
  });
}

interface Snapshot {
  categories: ScannedCategory[];
  /** Per category: album id ('' = top) -> folder node. */
  albums: Map<string, Map<string, AlbumNode>>;
  byCategory: Map<string, CatalogEntry[]>;
  /** Per category: movies and series as tiles, A to Z (movie categories), else the items. */
  tiles: Map<string, LibraryTile[]>;
  byId: Map<string, CatalogEntry>;
  series: Map<string, SeriesEntry>;
  all: CatalogEntry[];
  scannedAt: number;
}

export interface CatalogOptions {
  source: MediaSource | null;
  /**
   * Optional label/icon/posterShape/order/kind/hidden per folder name (the category settings),
   * read at the start of every scan.
   */
  overrides: CategoryOverrides | (() => Promise<CategoryOverrides>);
  tools: FfmpegTools;
  /** Where the ffprobe cache is persisted (survives restarts). */
  dataDir: string;
  scanTtlSec: number;
  /**
   * Publish a scan without waiting for ffprobe on new videos; probe them afterwards in the
   * background (2 at a time) and fill the items in. For remote sources, where a first scan
   * would otherwise wait for every file to be probed over the network.
   */
  deferProbes?: boolean;
  /**
   * Probe a file that failed again after this long (default 1 h). Over the network a
   * failure is often transient (a slow or dropped read), so it is not kept forever.
   */
  probeRetryMs?: number;
  onError?: (err: unknown) => void;
  /** After every scan: the videos now in the library (to fill and prune the stream cache). */
  onScanned?: (
    videos: Array<{
      item: MediaItem;
      ref: string;
      name: string;
      version: string;
      size: number;
      durationSec?: number;
    }>,
  ) => void;
}

/** Background probes at once (each also takes a slot of the shared ffmpeg limiter). */
const BACKGROUND_PROBES = 2;
const PROBE_RETRY_MS = 3_600_000;

/**
 * In-memory index of all categories' items. Scans on first use, again in the
 * background when older than the TTL (serving the old snapshot meanwhile), or on rescan().
 */
export class Catalog {
  private snapshot: Snapshot | null = null;
  private scanning: Promise<Snapshot> | null = null;
  /** ffprobe results by `<source>:<ref>@<version>`; null = unreadable. */
  private probes = new Map<string, ProbeInfo | null>();
  /** When a null probe failed (epoch ms; 0 = before this was tracked: retry). */
  private failedAt = new Map<string, number>();
  private probesLoaded = false;
  /** Probe keys whose frame rate was looked up on its own (found or not). */
  private readonly fpsTried = new Set<string>();
  private readonly probesFile: string;
  private readonly probing = new Map<string, Promise<ProbeInfo | null>>();
  private saving: Promise<void> = Promise.resolve();
  private background: Promise<void> = Promise.resolve();
  /** Languages read from untagged subtitle files ('Movie.srt'), cached by file version. */
  private readonly languages: SubtitleLanguages;

  constructor(private readonly opts: CatalogOptions) {
    this.probesFile = path.join(opts.dataDir, 'probe-cache.json');
    this.languages = new SubtitleLanguages(opts.dataDir);
  }

  /** A category from the current scan, or undefined. */
  async category(id: string): Promise<ScannedCategory | undefined> {
    return (await this.current()).categories.find((c) => c.id === id);
  }

  /** Force a fresh scan (joins one already running). */
  rescan(): Promise<Snapshot> {
    if (!this.scanning) {
      this.scanning = this.scan().finally(() => {
        this.scanning = null;
      });
    }
    return this.scanning;
  }

  private async current(): Promise<Snapshot> {
    if (!this.snapshot) return this.rescan();
    const ttlMs = this.opts.scanTtlSec * 1000;
    if (ttlMs > 0 && Date.now() - this.snapshot.scannedAt > ttlMs && !this.scanning) {
      this.rescan().catch((err) => this.opts.onError?.(err));
    }
    return this.snapshot;
  }

  async categories(): Promise<Category[]> {
    const snap = await this.current();
    return snap.categories.map((c) => ({
      id: c.id,
      label: c.label,
      kind: c.kind,
      icon: c.icon,
      posterShape: c.posterShape,
      itemCount: snap.byCategory.get(c.id)?.length ?? 0,
    }));
  }

  /** Movies by display title, media newest first, or undefined for an unknown category. */
  async items(categoryId: string): Promise<MediaItem[] | undefined> {
    const snap = await this.current();
    const list = snap.byCategory.get(categoryId);
    return list?.map((e) => e.item);
  }

  /** One level of a category: subfolders (media categories) and own items; undefined = 404. */
  async album(categoryId: string, albumId = ''): Promise<Album | undefined> {
    const node = (await this.current()).albums.get(categoryId)?.get(albumId);
    if (!node) return undefined;
    const breadcrumb: Album['breadcrumb'] = [];
    for (let n: AlbumNode | null = node; n; n = n.parent) {
      breadcrumb.unshift({ id: n.id, name: n.name });
    }
    return {
      id: node.id,
      categoryId,
      name: node.name,
      breadcrumb,
      albums: [...node.children.values()]
        .sort((a, b) => natural.compare(a.name, b.name))
        .map((child) => ({
          id: child.id,
          name: child.name,
          itemCount: child.count,
          coverUrl: firstItem(child)?.item.posterUrl ?? '',
        })),
      items: node.entries.map((e) => e.item),
    };
  }

  async entry(id: string): Promise<CatalogEntry | undefined> {
    return (await this.current()).byId.get(id);
  }

  /** Movies and series as tiles (one per series), A to Z; undefined for an unknown category. */
  async tiles(categoryId: string): Promise<LibraryTile[] | undefined> {
    return (await this.current()).tiles.get(categoryId);
  }

  async series(id: string): Promise<SeriesEntry | undefined> {
    return (await this.current()).series.get(id);
  }

  /** What /api/items/:id/poster renders: an item, or a series (by its series id). */
  async posterEntry(id: string): Promise<CatalogEntry | undefined> {
    const snap = await this.current();
    return snap.byId.get(id) ?? snap.series.get(id)?.posterEntry;
  }

  async recent(limit: number): Promise<MediaItem[]> {
    return (await this.current()).all.slice(0, limit).map((e) => e.item);
  }

  /** Newest first, a series once (as its tile, where its newest episode would be). */
  async recentTiles(limit: number): Promise<LibraryTile[]> {
    const snap = await this.current();
    const out: LibraryTile[] = [];
    const seen = new Set<string>();
    for (const { item } of snap.all) {
      if (out.length >= limit) break;
      const seriesId = item.episode?.seriesId;
      if (!seriesId) out.push(item);
      else if (!seen.has(seriesId)) {
        seen.add(seriesId);
        const series = snap.series.get(seriesId);
        if (series) out.push(series.summary);
      }
    }
    return out;
  }

  private async scan(): Promise<Snapshot> {
    const { source } = this.opts;
    await this.loadProbes();
    const { overrides } = this.opts;
    const configs = buildCategories(
      source ? await source.listRootFolders() : [],
      typeof overrides === 'function' ? await overrides() : overrides,
    );
    const categories: ScannedCategory[] = [];
    const albums = new Map<string, Map<string, AlbumNode>>();
    const byCategory = new Map<string, CatalogEntry[]>();
    const tiles = new Map<string, LibraryTile[]>();
    const seriesById = new Map<string, SeriesEntry>();
    const byId = new Map<string, CatalogEntry>();
    const usedKeys = new Set<string>();
    const deferred: Array<() => Promise<void>> = [];
    // Subtitle language detection goes before background probes: it is quick and visible.
    const deferredLanguages: Array<() => Promise<void>> = [];
    const usedSubtitleKeys = new Set<string>();
    await this.languages.load();

    for (const config of configs) {
      if (!source) break;
      const folder = await source.scanFolder(config.folderRef, config.folderName);
      const keyOf = (f: SourceFile) => `${source.kind}:${f.ref}@${f.version}`;
      if (!this.opts.deferProbes) {
        // Local: probe first (every video is an item anyway), so the kind can use durations.
        const videos = allFiles(folder).filter((f) => kindOf(f.name) === 'video');
        await Promise.all(videos.map((v) => this.probe(source, keyOf(v), v.ref, v.name)));
      }
      const durationOf = (f: SourceFile) =>
        f.durationSec ??
        (this.hasProbe(keyOf(f)) ? this.probes.get(keyOf(f))?.durationSec : undefined);
      const kind = config.kind ?? detectKind(folder, durationOf);
      categories.push({
        ...config,
        kind,
        icon: config.icon || defaultIcon(config.folderName, kind),
      });

      const plans: PlannedItem[] = planCategory(folder, kind, durationOf);
      const entries = await Promise.all(
        plans.map(async (plan): Promise<CatalogEntry | null> => {
          const { file } = plan;
          const id = itemIdFor(source.kind, file.ref);
          const item: MediaItem = {
            id,
            categoryId: config.id,
            title: plan.title,
            ...(plan.year === undefined ? {} : { year: plan.year }),
            kind: plan.kind,
            posterUrl: '', // set below, from the entry (the poster's source version)
            sizeBytes: file.sizeBytes,
            addedAt: file.addedAt.toISOString(),
          };
          if (plan.episode) {
            const { series, season, seasonLabel, number, episodeTitle, label } = plan.episode;
            item.episode = {
              seriesId: seriesIdFor(source.kind, series.ref),
              seriesTitle: series.title,
              ...(season === undefined ? {} : { season }),
              seasonLabel,
              ...(number === undefined ? {} : { number }),
              ...(episodeTitle === undefined ? {} : { episodeTitle }),
              label,
            };
          }
          const subtitles: CatalogEntry['subtitles'] = numberLabels(
            plan.subtitles.map((m) => ({
              id: m.id,
              lang: m.lang,
              label: m.label,
              base: m.label,
              format: m.format,
              url: `/api/items/${id}/subtitles/${m.id}.vtt`,
              ref: m.ref,
              name: m.name,
            })),
          );
          if (plan.kind === 'video') {
            item.subtitles = subtitles.map((t) => ({
              id: t.id,
              lang: t.lang,
              label: t.label,
              format: t.format,
              url: t.url,
            }));
            const key = keyOf(file);
            usedKeys.add(key);
            if (file.durationSec) item.durationSec = file.durationSec;
            const probeIt = async () =>
              applyProbe(item, await this.probe(source, key, file.ref, file.name));
            if (this.opts.deferProbes && !this.hasProbe(key)) deferred.push(probeIt);
            else await probeIt();
          }
          const entry: CatalogEntry = {
            item,
            ref: file.ref,
            name: file.name,
            version: file.version,
            subtitles,
            path: plan.path,
          };
          if (plan.poster) {
            const { ref, name, version } = plan.poster;
            entry.poster = { ref, name, version };
          }
          // Episodes are listed under a series as 16:9 frames, whatever the category's shape.
          if (plan.episode) entry.posterShape = 'wide';
          item.posterShape = entry.posterShape ?? config.posterShape;
          item.posterUrl = posterUrlFor(entry, item.posterShape);
          const untagged =
            plan.kind === 'video' ? plan.subtitles.filter((m) => m.lang === 'und') : [];
          if (untagged.length) {
            const subKey = (m: PlannedSubtitle) => `${source.kind}:${m.ref}@${m.version}`;
            for (const m of untagged) usedSubtitleKeys.add(subKey(m));
            const detectIt = () => this.detectLanguages(source, entry, untagged, subKey);
            const known = untagged.every((m) => this.languages.has(subKey(m)));
            if (this.opts.deferProbes && !known) deferredLanguages.push(detectIt);
            else await detectIt();
          }
          return entry;
        }),
      );
      const list: CatalogEntry[] = [];
      const episodes: Array<{ entry: CatalogEntry; series: PlannedSeries }> = [];
      const movieTiles: LibraryTile[] = [];
      entries.forEach((e, i) => {
        if (!e || byId.has(e.item.id)) return;
        byId.set(e.item.id, e);
        list.push(e);
        const series = plans[i].episode?.series;
        if (series) episodes.push({ entry: e, series });
        else movieTiles.push(e.item);
      });
      list.sort(kind === 'movies' ? byMovieTitle : byNewest);
      byCategory.set(config.id, list);
      for (const s of buildSeries(config.id, config.posterShape, episodes)) {
        seriesById.set(s.summary.id, s);
        movieTiles.push(s.summary);
      }
      tiles.set(config.id, kind === 'movies' ? movieTiles.sort(byTitle) : list.map((e) => e.item));
      albums.set(config.id, buildAlbums(config.id, config.label, kind, list));
    }

    // Drop probes for files that are gone or changed so the cache does not grow forever.
    for (const key of this.probes.keys()) {
      if (usedKeys.has(key)) continue;
      this.probes.delete(key);
      this.failedAt.delete(key);
    }
    await this.queueSave();
    await this.languages.save(usedSubtitleKeys);
    const all = [...byId.values()].sort(byNewest);
    this.snapshot = {
      categories,
      albums,
      byCategory,
      tiles,
      byId,
      series: seriesById,
      all,
      scannedAt: Date.now(),
    };
    if (deferred.length || deferredLanguages.length) {
      this.background = this.runDeferred([...deferredLanguages, ...deferred]);
    }
    this.opts.onScanned?.(
      all
        .filter((e) => e.item.kind === 'video')
        .map((e) => ({
          item: e.item,
          ref: e.ref,
          name: e.name,
          version: e.version,
          size: e.item.sizeBytes,
          // Read when used: a background probe may fill it in after the scan.
          get durationSec() {
            return e.item.durationSec;
          },
        })),
    );
    return this.snapshot;
  }

  /** Resolves when background probes from the last scan are done (tests, diagnostics). */
  async probesSettled(): Promise<void> {
    let seen: Promise<void>;
    do {
      seen = this.background;
      await seen;
    } while (seen !== this.background);
  }

  private async runDeferred(jobs: Array<() => Promise<void>>): Promise<void> {
    let next = 0;
    let done = 0;
    const worker = async () => {
      while (next < jobs.length) {
        await jobs[next++]().catch((err) => this.opts.onError?.(err));
        if (++done % 25 === 0) await this.queueSave();
      }
    };
    await Promise.all(Array.from({ length: BACKGROUND_PROBES }, worker));
    await this.queueSave();
    await this.languages.save();
  }

  /**
   * Untagged subtitle files ('Movie.srt', label 'Default') get the language their text is in
   * ('Serbian', 'English'); the item's tracks are then sorted again (known languages first).
   */
  private async detectLanguages(
    source: MediaSource,
    entry: CatalogEntry,
    untagged: PlannedSubtitle[],
    keyOf: (m: PlannedSubtitle) => string,
  ): Promise<void> {
    let fresh = false;
    for (const m of untagged) {
      fresh ||= !this.languages.has(keyOf(m));
      const tag = await this.languages.detect(keyOf(m), () => readHead(source, m.ref, m.sizeBytes));
      const named = tag ? normalizeLanguage(tag) : null;
      const track = entry.subtitles.find((t) => t.id === m.id);
      if (!named || !track) continue;
      track.lang = named.code;
      track.base = track.base.replace(/^Default/, named.label);
    }
    entry.subtitles.sort(
      (a, b) =>
        Number(b.lang !== 'und') - Number(a.lang !== 'und') ||
        a.base.localeCompare(b.base) ||
        a.id.localeCompare(b.id),
    );
    numberLabels(entry.subtitles);
    // Keep what was read even if the background probes after it take long.
    if (fresh && this.opts.deferProbes) void this.languages.save();
    if (entry.item.kind === 'video') {
      entry.item.subtitles = entry.subtitles.map(({ id, lang, label, format, url }) => ({
        id,
        lang,
        label,
        format,
        url,
      }));
    }
  }

  /** Persist the probe cache; writes are serialized (scan and background probes both save). */
  private queueSave(): Promise<void> {
    this.saving = this.saving
      .then(() => this.saveProbes())
      .catch((err) => this.opts.onError?.(err));
    return this.saving;
  }

  /**
   * The video's frame rate (for MicroDVD subtitles): from its probe, else (probes cached
   * before frame rates were kept) one small ffprobe whose answer joins the cached probe.
   */
  async frameRate(entry: CatalogEntry): Promise<number | undefined> {
    const source = this.opts.source;
    if (!source || entry.item.kind !== 'video') return undefined;
    await this.loadProbes();
    const key = `${source.kind}:${entry.ref}@${entry.version}`;
    const info = this.hasProbe(key)
      ? this.probes.get(key)
      : await this.probe(source, key, entry.ref, entry.name);
    if (info?.fps) return info.fps;
    if (!info || this.fpsTried.has(key)) return undefined;
    this.fpsTried.add(key);
    const fps = await withCachedInputs(async () => {
      const input = await source.ffmpegInput(entry.ref);
      return input ? await probeFrameRate(this.opts.tools, input) : undefined;
    });
    if (fps) {
      info.fps = fps;
      void this.queueSave();
    }
    return fps;
  }

  /** A cached probe result, unless it is a failure old enough to try again. */
  private hasProbe(key: string): boolean {
    if (!this.probes.has(key)) return false;
    if (this.probes.get(key) !== null) return true;
    const retryMs = this.opts.probeRetryMs ?? PROBE_RETRY_MS;
    return Date.now() - (this.failedAt.get(key) ?? 0) < retryMs;
  }

  private async probe(
    source: MediaSource,
    key: string,
    ref: string,
    name: string,
  ): Promise<ProbeInfo | null> {
    if (this.hasProbe(key)) return this.probes.get(key) ?? null;
    let job = this.probing.get(key);
    if (!job) {
      job = (async () => {
        const info = await withCachedInputs(async () => {
          const input = await source.ffmpegInput(ref);
          return input ? await probeMedia(this.opts.tools, input, name) : null;
        });
        this.probes.set(key, info);
        if (info) this.failedAt.delete(key);
        else this.failedAt.set(key, Date.now());
        return info;
      })().finally(() => this.probing.delete(key));
      this.probing.set(key, job);
    }
    return job;
  }

  private async loadProbes(): Promise<void> {
    if (this.probesLoaded) return;
    this.probesLoaded = true;
    try {
      const raw = (await Bun.file(this.probesFile).json()) as Record<string, unknown>;
      for (const [k, v] of Object.entries(raw)) {
        // Older entries (bare durations, or fewer fields): probe those again.
        // A failure is { failedAt }; a bare null (older caches) is retried at once.
        if (v === null) this.setFailed(k, 0);
        else if (
          typeof v === 'object' &&
          typeof (v as { failedAt?: unknown }).failedAt === 'number'
        ) {
          this.setFailed(k, (v as { failedAt: number }).failedAt);
        } else if (typeof v === 'object' && (v as { v?: number }).v === PROBE_VERSION) {
          const info = { ...(v as ProbeInfo & { v?: number }) };
          delete info.v;
          this.probes.set(k, info);
        }
      }
    } catch {
      // no cache yet
    }
  }

  private setFailed(key: string, at: number): void {
    this.probes.set(key, null);
    this.failedAt.set(key, at);
  }

  private async saveProbes(): Promise<void> {
    if (!this.opts.source) return;
    const live = Object.fromEntries(
      [...this.probes].map(([k, v]) => [
        k,
        v ? { ...v, v: PROBE_VERSION } : { failedAt: this.failedAt.get(k) ?? 0 },
      ]),
    );
    const tmp = `${this.probesFile}.${process.pid}.tmp`;
    await Bun.write(tmp, JSON.stringify(live)); // creates dataDir if needed
    await rename(tmp, this.probesFile);
  }
}

/** Every file in a folder and its subfolders. */
function allFiles(folder: SourceFolder): SourceFile[] {
  return [...folder.files, ...folder.folders.flatMap(allFiles)];
}
