import { useEffect } from 'react';
import type { LibraryTile, PosterShape, SeriesSummary } from '@orcflix/shared';
import { usePart, usePrimitive, type PrimitiveHandle } from '@ui-sdk/react/primitive';
import { formatAdded, formatDuration } from './format';
import { heroActions } from './hero-actions';
import { Icon } from './Icon';

export type HeroApi = PrimitiveHandle<typeof heroActions>['api'];
export type HeroAction = 'play' | 'resume' | 'episodes';

interface HeroProps {
  item: LibraryTile;
  shape: PosterShape;
  categoryLabel?: string;
  positionSec?: number;
  register: (api: HeroApi) => () => void;
  onAction: (action: HeroAction) => void;
  onFocus: () => void;
  onExit: () => void;
  onDown: () => void;
}

export function Hero({
  item,
  shape,
  categoryLabel,
  positionSec,
  register,
  onAction,
  onFocus,
  onExit,
  onDown,
}: HeroProps) {
  const handle = usePrimitive(heroActions, {
    onPress: (action) => onAction(action as HeroAction),
    onExit,
    onDown,
  });
  useEffect(() => register(handle.api), [register, handle.api]);

  const resumable = item.kind !== 'series' && positionSec !== undefined && positionSec > 0;
  const meta =
    item.kind === 'series'
      ? [categoryLabel, seriesCounts(item), formatAdded(item.addedAt)]
      : [
          categoryLabel,
          item.kind === 'photo'
            ? 'Photo'
            : item.durationSec
              ? formatDuration(item.durationSec)
              : null,
          resumable && item.durationSec
            ? `${formatDuration(item.durationSec - positionSec)} left`
            : formatAdded(item.addedAt),
        ];

  return (
    <section className="hero" aria-label="Featured" data-shape={shape}>
      <img key={item.id} className="hero-backdrop" src={item.posterUrl} alt="" draggable={false} />
      {shape === 'tall' && (
        <img
          key={`${item.id}-poster`}
          className="hero-poster"
          src={item.posterUrl}
          alt=""
          draggable={false}
        />
      )}
      <div className="hero-body">
        <h1 className="hero-title">{item.title}</h1>
        <p className="hero-meta">
          {meta.filter(Boolean).map((part) => (
            <span key={part}>{part}</span>
          ))}
        </p>
        {usePart(
          handle,
          'root',
          {},
          {
            className: 'hero-actions',
            role: 'group',
            'aria-label': `Play ${item.title}`,
            onFocus,
            children: (
              <>
                {item.kind === 'series' ? (
                  <HeroButton action="episodes" label="Episodes" icon="episodes" />
                ) : (
                  <>
                    {resumable && <HeroButton action="resume" label="Resume" icon="resume" />}
                    <HeroButton
                      action="play"
                      label={
                        item.kind === 'photo' ? 'View' : resumable ? 'Play from start' : 'Play'
                      }
                      icon="play"
                    />
                  </>
                )}
              </>
            ),
          },
          'div',
        )}
      </div>
    </section>
  );
}

// '4 seasons', '136 episodes'.
export function seriesCounts(series: Pick<SeriesSummary, 'seasonCount' | 'episodeCount'>): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  return series.seasonCount > 1
    ? `${plural(series.seasonCount, 'season')} · ${plural(series.episodeCount, 'episode')}`
    : plural(series.episodeCount, 'episode');
}

function HeroButton({ action, label, icon }: { action: HeroAction; label: string; icon: string }) {
  return usePart(
    heroActions,
    'action',
    { value: action },
    {
      className: 'hero-action',
      children: (
        <>
          <Icon name={icon} className="hero-action-icon" />
          <span>{label}</span>
        </>
      ),
    },
    'button',
  );
}
