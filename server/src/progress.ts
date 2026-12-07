import { rename } from 'node:fs/promises';
import path from 'node:path';
import type { PlaybackProgress } from '@orcflix/shared';

/**
 * Finished = at 95% or more, or (for videos over 20 minutes) in the last 2 minutes,
 * where end credits usually start. Short clips only use the 95% rule.
 */
export function isFinished(positionSec: number, durationSec: number): boolean {
  if (durationSec <= 0) return false;
  if (positionSec >= durationSec * 0.95) return true;
  return durationSec > 20 * 60 && durationSec - positionSec <= 120;
}

/**
 * Resume positions in DATA_DIR/progress.json ({ [itemId]: PlaybackProgress }).
 * Loaded once, kept in memory, written atomically (temp file + rename) after each change;
 * writes are serialized and coalesced so frequent PUTs from a player stay cheap.
 */
export class ProgressStore {
  private readonly file: string;
  private entries: Map<string, PlaybackProgress> | null = null;
  private loading: Promise<Map<string, PlaybackProgress>> | null = null;
  private writing: Promise<void> | null = null;
  private dirty = false;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'progress.json');
  }

  private async load(): Promise<Map<string, PlaybackProgress>> {
    if (this.entries) return this.entries;
    this.loading ??= (async () => {
      const map = new Map<string, PlaybackProgress>();
      try {
        const raw = (await Bun.file(this.file).json()) as Record<string, PlaybackProgress>;
        for (const [id, p] of Object.entries(raw)) map.set(id, p);
      } catch {
        // no file yet (or unreadable: start empty rather than failing playback)
      }
      this.entries = map;
      return map;
    })();
    return this.loading;
  }

  async get(itemId: string): Promise<PlaybackProgress | undefined> {
    return (await this.load()).get(itemId);
  }

  /** All entries, most recently updated first. */
  async all(): Promise<PlaybackProgress[]> {
    return [...(await this.load()).values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async set(itemId: string, positionSec: number, durationSec: number): Promise<PlaybackProgress> {
    const map = await this.load();
    const pos = Math.min(Math.max(0, positionSec), durationSec);
    const entry: PlaybackProgress = {
      itemId,
      positionSec: Math.round(pos * 10) / 10,
      durationSec: Math.round(durationSec * 10) / 10,
      finished: isFinished(pos, durationSec),
      updatedAt: new Date().toISOString(),
    };
    map.set(itemId, entry);
    await this.save();
    return entry;
  }

  /** Resolves once the current state is on disk. */
  private save(): Promise<void> {
    this.dirty = true;
    this.writing ??= (async () => {
      try {
        while (this.dirty) {
          this.dirty = false;
          const data = JSON.stringify(Object.fromEntries(this.entries ?? []));
          const tmp = `${this.file}.${process.pid}.tmp`;
          await Bun.write(tmp, data); // creates DATA_DIR if needed
          await rename(tmp, this.file);
        }
      } finally {
        this.writing = null;
      }
    })();
    return this.writing;
  }
}
