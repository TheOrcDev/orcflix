import path from 'node:path';
import { parseOverrides, type CategoryOverrides } from '../categories.js';
import { serverRoot } from '../config.js';
import type { CategoryStore } from './category-store.js';

/** Your own category settings: gitignored, never committed (see docs/library.md). */
export const localCategoriesFile = path.join(serverRoot, 'categories.local.json');

/** The seed file's settings (same shape as categories.json). A broken file is an error. */
export function parseSeed(text: string, file = 'categories.local.json'): CategoryOverrides {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${(err as Error).message}`, { cause: err });
  }
  return parseOverrides(raw, undefined, file);
}

/** Upsert the seed into the store. Returns the folder names written. */
export async function seed(store: CategoryStore, overrides: CategoryOverrides): Promise<string[]> {
  await store.upsert(overrides);
  return Object.keys(overrides);
}
