import type { MediaItem, PlaybackProgress } from '@orcflix/shared';

/**
 * The episode after episodes[index]: the next one in play order, across missing numbers and
 * missing seasons, but not from a numbered season into Specials (or another named group), nor
 * from one group into another. Same rule as the client's nextEpisode.
 */
export function nextInOrder(episodes: MediaItem[], index: number): MediaItem | undefined {
  const here = episodes[index]?.episode;
  const next = episodes[index + 1];
  if (!here || !next?.episode) return next;
  const there = next.episode;
  if (here.season !== undefined) return there.season !== undefined ? next : undefined;
  return there.seasonLabel === here.seasonLabel ? next : undefined;
}

/** Positions under this were only opened, not watched (as in Continue Watching). */
export const CONTINUE_MIN_SEC = 10;

export interface UpNext {
  item: MediaItem;
  positionSec: number;
  /**
   * resume: the episode being watched; next: the one after the last finished one (or after it,
   * opened but not watched yet); start: nothing watched yet; again: every episode is done.
   */
  reason: 'resume' | 'next' | 'start' | 'again';
  /** The save that decided it (none for 'start'). */
  latest?: PlaybackProgress;
}

/**
 * What a series plays next, from its episodes in play order and their saved positions: the
 * most recently watched episode decides. Unfinished: resume it (from 0 if only opened, or as
 * the next one when an earlier one was finished). Finished: the episode after it, at its own
 * saved position if it has one. Nothing after it: the first again.
 */
export function upNextFor(
  episodes: MediaItem[],
  progressOf: (itemId: string) => PlaybackProgress | undefined,
): UpNext | null {
  if (episodes.length === 0) return null;
  let latest: { p: PlaybackProgress; index: number } | null = null;
  let anyFinished = false;
  episodes.forEach((item, index) => {
    const p = progressOf(item.id);
    if (!p) return;
    if (p.finished) anyFinished = true;
    // Saves in the same millisecond (auto-play to the next one): the later episode wins.
    if (!latest || p.updatedAt >= latest.p.updatedAt) latest = { p, index };
  });
  if (!latest) return { item: episodes[0], positionSec: 0, reason: 'start' };
  const { p, index } = latest as { p: PlaybackProgress; index: number };
  const resumeAt = (q: PlaybackProgress | undefined) =>
    q && !q.finished && q.positionSec >= CONTINUE_MIN_SEC ? q.positionSec : 0;
  if (!p.finished) {
    const positionSec = resumeAt(p);
    const reason = positionSec > 0 ? 'resume' : anyFinished ? 'next' : 'start';
    return { item: episodes[index], positionSec, reason, latest: p };
  }
  const next = nextInOrder(episodes, index);
  if (!next) return { item: episodes[0], positionSec: 0, reason: 'again', latest: p };
  const positionSec = resumeAt(progressOf(next.id));
  return { item: next, positionSec, reason: positionSec > 0 ? 'resume' : 'next', latest: p };
}
