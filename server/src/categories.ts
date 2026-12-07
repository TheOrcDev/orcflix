import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { CategoryKind, PosterShape } from '@orcflix/shared';

/**
 * Optional per-folder settings, keyed by the folder's name: from the category_settings table
 * (DATABASE_URL), else from categories.json (neutral defaults; see category-settings.ts):
 * `{ "Movies": { "icon": "film" }, "GoProVideos": { "label": "GoPro", "kind": "media" } }`.
 * Every direct subfolder of the root is a category with or without one.
 */
export interface CategoryOverride {
  label?: string;
  icon?: string;
  posterShape?: PosterShape;
  /** Sidebar position: categories with an order come first (ascending), then by name. */
  order?: number;
  /** Wins over the automatic movies/media detection. */
  kind?: CategoryKind;
  /** Not a category: the folder is never scanned (old backups, documents ...). */
  hidden?: boolean;
}

export type CategoryOverrides = Record<string, CategoryOverride>;

/** A category as the catalog sees it: one direct subfolder of the root. */
export interface CategoryConfig {
  id: string;
  label: string;
  icon: string;
  posterShape: PosterShape;
  /** The folder's name as it is on disk / on Drive. */
  folderName: string;
  /** Source ref of the folder (local: path under MEDIA_ROOT, Drive: folder id). */
  folderRef: string;
  /** From the override, else undefined (decided from the folder's content). */
  kind?: CategoryKind;
  order?: number;
}

const OVERRIDE_KEYS = new Set(['label', 'icon', 'posterShape', 'order', 'kind', 'hidden']);

export function parseOverrides(
  raw: unknown,
  warn: (message: string) => void = (m) => console.warn(m),
  where = 'categories',
): CategoryOverrides {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${where} must be an object keyed by folder name`);
  }
  const out: CategoryOverrides = {};
  for (const [folder, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${where}["${folder}"] must be an object`);
    }
    const v = value as Record<string, unknown>;
    const o: CategoryOverride = {};
    for (const key of Object.keys(v)) {
      if (!OVERRIDE_KEYS.has(key)) warn(`${where}["${folder}"]: unknown key '${key}' ignored`);
    }
    for (const key of ['label', 'icon'] as const) {
      if (v[key] === undefined) continue;
      if (typeof v[key] !== 'string' || !v[key].trim()) {
        throw new Error(`${where}["${folder}"].${key} must be a non-empty string`);
      }
      o[key] = v[key].trim();
    }
    if (v.posterShape !== undefined) {
      if (v.posterShape !== 'wide' && v.posterShape !== 'tall') {
        throw new Error(`${where}["${folder}"].posterShape must be 'wide' or 'tall'`);
      }
      o.posterShape = v.posterShape;
    }
    if (v.kind !== undefined) {
      if (v.kind !== 'movies' && v.kind !== 'media') {
        throw new Error(`${where}["${folder}"].kind must be 'movies' or 'media'`);
      }
      o.kind = v.kind;
    }
    if (v.hidden !== undefined) {
      if (typeof v.hidden !== 'boolean') {
        throw new Error(`${where}["${folder}"].hidden must be true or false`);
      }
      if (v.hidden) o.hidden = true;
    }
    if (v.order !== undefined) {
      if (typeof v.order !== 'number' || !Number.isFinite(v.order)) {
        throw new Error(`${where}["${folder}"].order must be a number`);
      }
      o.order = v.order;
    }
    out[folder] = o;
  }
  return out;
}

/** The overrides file; a missing file means no overrides. A broken one is an error. */
export function loadOverrides(file: string): CategoryOverrides {
  if (!existsSync(file)) return {};
  return parseOverrides(JSON.parse(readFileSync(file, 'utf8')), undefined, path.basename(file));
}

/** Ids the client uses for its own sidebar entries. */
const RESERVED_IDS = new Set(['home']);

/** 'Movies' -> 'movies', 'Home Videos' -> 'home-videos', 'Crtani Čarobnjak' -> 'crtani-carobnjak'. */
export function slugify(name: string): string {
  const slug = name
    .replace(/[đĐ]/g, 'd')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return slug || 'folder';
}

const byName = (a: string, b: string) =>
  a.toLowerCase().localeCompare(b.toLowerCase()) || (a < b ? -1 : a > b ? 1 : 0);

const MOVIE_NAMES = /\b(movies?|films?|filmovi|cartoons?|crtani|crtaci|shows?|series|serije|tv)\b/i;
const MEDIA_NAMES =
  /\b(photos?|pictures?|pics|images?|slike|fotografije|gopro\w*|camera|videos?|clips?)\b/i;

/** Kind from the folder name alone ('Movies' -> movies, 'GoProVideos' -> media), if it says. */
export function kindFromName(name: string): CategoryKind | undefined {
  if (MOVIE_NAMES.test(name)) return 'movies';
  if (MEDIA_NAMES.test(name)) return 'media';
  return undefined;
}

/** Default icon from the folder name, else from the kind. */
export function defaultIcon(name: string, kind: CategoryKind): string {
  if (/\b(cartoons?|crtani|crtaci|anim\w*)\b/i.test(name)) return 'smile';
  if (/\b(shows?|series|serije|tv)\b/i.test(name)) return 'tv';
  if (/\b(movies?|films?|filmovi)\b/i.test(name)) return 'film';
  if (/\b(gopro\w*|camera|videos?|clips?)\b/i.test(name)) return 'camera';
  if (/\b(photos?|pictures?|pics|images?|slike|fotografije)\b/i.test(name)) return 'image';
  return kind === 'movies' ? 'film' : 'folder';
}

function overrideFor(overrides: CategoryOverrides, name: string): CategoryOverride {
  if (overrides[name]) return overrides[name];
  const lower = name.toLowerCase();
  const key = Object.keys(overrides).find((k) => k.toLowerCase() === lower);
  return key ? overrides[key] : {};
}

/**
 * The root's direct subfolders as categories, in sidebar order: those with an `order`
 * override first (ascending), then by name, case-insensitive. Ids are slugs of the folder
 * name, made unique with -2, -3 ... in name order (so they do not depend on overrides).
 * The icon is left empty when no override sets it (filled in once the kind is known).
 * Folders with `hidden: true` are left out (and so never scanned).
 */
export function buildCategories(
  folders: Array<{ name: string; ref: string }>,
  overrides: CategoryOverrides,
): CategoryConfig[] {
  const sorted = folders
    .filter((f) => !overrideFor(overrides, f.name).hidden)
    .sort((a, b) => byName(a.name, b.name));
  const used = new Set(RESERVED_IDS);
  const out = sorted.map((folder): CategoryConfig => {
    const base = slugify(folder.name);
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    const o = overrideFor(overrides, folder.name);
    return {
      id,
      label: o.label ?? folder.name,
      icon: o.icon ?? '',
      posterShape: o.posterShape ?? 'wide',
      folderName: folder.name,
      folderRef: folder.ref,
      ...(o.kind ? { kind: o.kind } : {}),
      ...(o.order !== undefined ? { order: o.order } : {}),
    };
  });
  const rank = (c: CategoryConfig) => c.order ?? Number.POSITIVE_INFINITY;
  // Array.prototype.sort is stable: equal ranks keep the name order.
  return out.sort((a, b) => (rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0));
}
