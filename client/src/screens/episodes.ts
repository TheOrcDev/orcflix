import type { MediaItem, Series } from '@orcflix/shared';

// Saved positions under this were only opened: such an episode plays from the start.
const RESUME_MIN_SEC = 10;

export interface NextEpisode {
  item: MediaItem;
  startSec: number;
}

// 'S1 E3 · The Princess' -> 'S1 E3', for buttons.
export const shortLabel = (item: MediaItem) => (item.episode?.label ?? item.title).split(' · ')[0];

// Where an episode starts: its saved position if it was being watched, else 0.
export function resumeAt(series: Series, item: MediaItem): number {
  const p = series.progress[item.id];
  return p && !p.finished && p.positionSec >= RESUME_MIN_SEC ? p.positionSec : 0;
}

// The episode after `itemId` in play order: across numbered seasons, but not from a season
// into Specials (or other named groups), nor out of one.
export function nextEpisode(series: Series, itemId: string): NextEpisode | null {
  const seasons = series.seasons;
  for (let s = 0; s < seasons.length; s++) {
    const i = seasons[s].episodes.findIndex((e) => e.id === itemId);
    if (i < 0) continue;
    let item: MediaItem | undefined = seasons[s].episodes[i + 1];
    const following = seasons[s + 1];
    if (!item && following && seasons[s].number !== undefined && following.number !== undefined) {
      item = following.episodes[0];
    }
    return item ? { item, startSec: resumeAt(series, item) } : null;
  }
  return null;
}
