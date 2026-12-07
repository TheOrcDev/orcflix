import { useCallback, useEffect, useRef, useState } from 'react';
import { usePart, usePrimitive } from '@ui-sdk/react/primitive';
import { heroActions } from '../components/hero-actions';
import { Icon } from '../components/Icon';
import type { NextEpisode } from '../screens/episodes';

export const UP_NEXT_SEC = 10;

interface UpNextProps {
  next: NextEpisode;
  onPlay: () => void;
  onClose: () => void;
}

// Shown when an episode ends: the next one starts after a countdown, or at once on Enter.
// Close (or Back, handled by the player) leaves the player.
export function UpNext({ next, onPlay, onClose }: UpNextProps) {
  const [left, setLeft] = useState(UP_NEXT_SEC);
  // Once: the panel stays up until the next episode's player replaces this one.
  const started = useRef(false);
  const start = useCallback(() => {
    if (started.current) return;
    started.current = true;
    onPlay();
  }, [onPlay]);
  const handle = usePrimitive(heroActions, {
    onPress: (action) => {
      if (action === 'play') return start();
      started.current = true; // no countdown start while the player closes
      onClose();
    },
  });
  const { api } = handle;

  useEffect(() => {
    api.enter();
  }, [api]);

  useEffect(() => {
    const timer = setInterval(() => setLeft((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (left === 0) start();
  }, [left, start]);

  const { item } = next;
  const label = item.episode?.label ?? item.title;
  return (
    <section className="player-upnext" aria-label="Up next">
      <img className="player-upnext-thumb" src={item.posterUrl} alt="" draggable={false} />
      <div className="player-upnext-body">
        <p className="player-upnext-kicker">Next episode in {left} s</p>
        <h2 className="player-upnext-title">{label}</h2>
        {item.episode && <p className="player-upnext-series">{item.episode.seriesTitle}</p>}
        {usePart(
          handle,
          'root',
          {},
          {
            className: 'hero-actions',
            role: 'group',
            'aria-label': 'Up next',
            children: (
              <>
                <UpNextButton action="play" label="Play next episode" icon="next" />
                <UpNextButton action="close" label="Close" icon="episodes" />
              </>
            ),
          },
          'div',
        )}
      </div>
    </section>
  );
}

function UpNextButton({ action, label, icon }: { action: string; label: string; icon: string }) {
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
