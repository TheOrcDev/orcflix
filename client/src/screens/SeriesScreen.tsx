import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import type { Category, MediaItem, Series } from '@orcflix/shared';
import { usePart, usePrimitive } from '@ui-sdk/react/primitive';
import { formatDuration } from '../components/format';
import { seriesCounts } from '../components/Hero';
import { Icon } from '../components/Icon';
import { useSeries } from '../data/resources';
import { useFocusZones, useZone } from '../nav/focus-zones';
import { hasModifier, isBackKey } from '../nav/keys';
import { resumeAt, shortLabel } from './episodes';
import { seriesNav, type SeriesNavLayout } from './series-nav';

interface SeriesScreenProps {
  seriesId: string;
  // Bumped after playback, to reload progress and what plays next.
  version: number;
  categories: Category[];
  onPlay: (item: MediaItem, startSec: number) => void;
  onBack: () => void;
}

const episodeKey = (id: string) => `episode:${id}`;
// By label, not position: a season that turns up in a later scan does not move the selection.
const seasonKey = (label: string) => `season:${label}`;

// Focus memory: `series:<id>` is the last focused key (an action, a season or an episode).
export function SeriesScreen({ seriesId, version, categories, onPlay, onBack }: SeriesScreenProps) {
  const series = useSeries(seriesId, version);
  const category = categories.find((c) => c.id === series.categoryId);
  const zones = useFocusZones();
  const scope = `series:${seriesId}`;

  const seasonOf = useMemo(() => {
    const map = new Map<string, string>();
    series.seasons.forEach((s) => s.episodes.forEach((e) => map.set(episodeKey(e.id), s.label)));
    return map;
  }, [series]);
  const itemOf = useMemo(
    () => new Map(series.seasons.flatMap((s) => s.episodes).map((e) => [episodeKey(e.id), e])),
    [series],
  );
  const upNext = series.upNext ? itemOf.get(episodeKey(series.upNext.itemId)) : undefined;
  const resumable = upNext !== undefined && (series.upNext?.positionSec ?? 0) > 0;

  const [selected, setSelected] = useState(() => {
    const remembered = zones.recall(scope) ?? '';
    if (remembered.startsWith('season:')) return remembered.slice(7);
    return seasonOf.get(remembered) ?? (upNext ? seasonOf.get(episodeKey(upNext.id)) : '') ?? '';
  });
  const seasonIndex = Math.max(
    0,
    series.seasons.findIndex((s) => s.label === selected),
  );
  const season = series.seasons[seasonIndex];
  const tabs = series.seasons.length > 1;

  const layout = useMemo<SeriesNavLayout>(
    () => ({
      actions: upNext ? (resumable ? ['action:play', 'action:restart'] : ['action:play']) : [],
      seasons: tabs ? series.seasons.map((s) => seasonKey(s.label)) : [],
      episodes: season?.episodes.map((e) => episodeKey(e.id)) ?? [],
      season: tabs && season ? seasonKey(season.label) : null,
    }),
    [upNext, resumable, tabs, series, season],
  );

  const pending = useRef<string | null>(null);
  const handle = usePrimitive(seriesNav, {
    layout,
    onPress: (key) => {
      if (key === 'action:play' && upNext) onPlay(upNext, series.upNext?.positionSec ?? 0);
      else if (key === 'action:restart' && upNext) onPlay(upNext, 0);
      else {
        const item = itemOf.get(key);
        if (item) onPlay(item, resumeAt(series, item));
      }
    },
    onFocusKey: (key) => {
      zones.remember(scope, key);
      if (key.startsWith('season:')) setSelected(key.slice(7));
      if (key.startsWith('episode:')) {
        (document.activeElement as HTMLElement | null)?.scrollIntoView?.({ block: 'nearest' });
      }
    },
    onExit: () => zones.focus('sidebar'),
  });
  const nav = handle.api;

  // An episode of another season is focused once that season's episodes are on screen.
  const focusKey = useCallback(
    (key: string | undefined): boolean => {
      const other = key ? seasonOf.get(key) : undefined;
      if (key && other !== undefined && other !== season?.label) {
        pending.current = key;
        setSelected(other);
        return true;
      }
      if (key && nav.focus(key)) return true;
      return nav.focus(layout.actions[0] ?? layout.episodes[0] ?? '');
    },
    [nav, seasonOf, season, layout],
  );
  useEffect(() => {
    if (pending.current && nav.focus(pending.current)) pending.current = null;
  }, [nav, seasonIndex]);

  useZone(
    'content',
    useMemo(() => ({ focus: () => focusKey(zones.recall(scope)) }), [focusKey, zones, scope]),
  );

  const onKeyDown = (event: KeyboardEvent) => {
    if (hasModifier(event.nativeEvent) || !isBackKey(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation(); // not to the shell, which would go to the sidebar
    onBack();
  };

  const shape = category?.posterShape ?? 'tall';
  const meta = [category?.label, series.year, seriesCounts(series)].filter(Boolean);

  return (
    <div className="screen-series" data-shape={shape} onKeyDown={onKeyDown}>
      <img className="series-backdrop" src={series.posterUrl} alt="" draggable={false} />
      {usePart(
        handle,
        'root',
        {},
        {
          className: 'series-body',
          children: (
            <>
              <header className="series-header">
                <img className="series-poster" src={series.posterUrl} alt="" draggable={false} />
                <div className="series-info">
                  <h1 className="series-title">{series.title}</h1>
                  <p className="hero-meta">
                    {meta.map((part) => (
                      <span key={part}>{part}</span>
                    ))}
                  </p>
                  {upNext && (
                    <div className="hero-actions" role="group" aria-label={`Play ${series.title}`}>
                      <NavButton value="action:play" className="hero-action">
                        <Icon name={resumable ? 'resume' : 'play'} className="hero-action-icon" />
                        <span>
                          {resumable ? 'Resume' : 'Play'} {shortLabel(upNext)}
                        </span>
                      </NavButton>
                      {resumable && (
                        <NavButton value="action:restart" className="hero-action">
                          <Icon name="play" className="hero-action-icon" />
                          <span>Play from start</span>
                        </NavButton>
                      )}
                    </div>
                  )}
                </div>
              </header>
              {tabs && (
                <div className="series-seasons" role="group" aria-label="Seasons">
                  {series.seasons.map((s, i) => (
                    <NavButton
                      key={seasonKey(s.label)}
                      value={seasonKey(s.label)}
                      className="series-season"
                      pressed={i === seasonIndex}
                    >
                      {s.label}
                    </NavButton>
                  ))}
                </div>
              )}
              <ol className="series-episodes" aria-label={`${season?.label ?? ''} episodes`}>
                {season?.episodes.map((item) => (
                  <li key={item.id}>
                    <EpisodeButton item={item} series={series} />
                  </li>
                ))}
              </ol>
            </>
          ),
        },
        'div',
      )}
    </div>
  );
}

function NavButton({
  value,
  className,
  pressed,
  label,
  children,
}: {
  value: string;
  className: string;
  pressed?: boolean;
  label?: string;
  children: ReactNode;
}) {
  return usePart(
    seriesNav,
    'item',
    { value },
    {
      className,
      'aria-pressed': pressed,
      'aria-label': label,
      children,
    },
    'button',
  );
}

function EpisodeButton({ item, series }: { item: MediaItem; series: Series }) {
  const p = series.progress[item.id];
  const fraction =
    p && !p.finished && p.durationSec > 0 ? Math.min(1, p.positionSec / p.durationSec) : 0;
  const label = item.episode?.label ?? item.title;
  const details = [
    item.durationSec ? formatDuration(item.durationSec) : null,
    p?.finished
      ? 'Watched'
      : fraction > 0
        ? `${formatDuration((p?.durationSec ?? 0) - (p?.positionSec ?? 0))} left`
        : null,
  ].filter(Boolean);
  return (
    <NavButton
      value={episodeKey(item.id)}
      className="series-episode"
      label={[label, ...details].join(', ')}
    >
      <span className="series-episode-thumb">
        <img src={item.posterUrl} alt="" loading="lazy" decoding="async" draggable={false} />
        {fraction > 0 && (
          <span className="poster-progress" aria-hidden="true">
            <span style={{ width: `${Math.round(fraction * 100)}%` }} />
          </span>
        )}
        {p?.finished && (
          <span className="series-episode-watched" aria-hidden="true">
            <Icon name="check" className="poster-badge-icon" />
          </span>
        )}
      </span>
      <span className="series-episode-text">
        <span className="series-episode-label">{label}</span>
        {details.length > 0 && <span className="series-episode-meta">{details.join(' · ')}</span>}
      </span>
    </NavButton>
  );
}
