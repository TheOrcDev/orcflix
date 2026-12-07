import { use, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { MediaItem } from '@orcflix/shared';
import type { OrcflixApi } from '../data/api';
import { hasModifier, isBackKey } from '../nav/keys';

interface PhotoViewerProps {
  item: MediaItem;
  // The photo's category, for Left/Right.
  items: Promise<MediaItem[]>;
  api: Pick<OrcflixApi, 'photoUrl'>;
  onClose: () => void;
}

export function PhotoViewer({ item, items, api, onClose }: PhotoViewerProps) {
  const all = use(items);
  const photos = useMemo(() => {
    const list = all.filter((entry) => entry.kind === 'photo');
    return list.some((entry) => entry.id === item.id) ? list : [item];
  }, [all, item]);
  const [index, setIndex] = useState(() =>
    Math.max(
      0,
      photos.findIndex((entry) => entry.id === item.id),
    ),
  );
  const [failed, setFailed] = useState<string | null>(null);
  const root = useRef<HTMLElement>(null);
  const photo = photos[index] ?? item;

  useEffect(() => {
    root.current?.focus();
  }, []);

  // Fetch the next and previous photo while this one is on screen.
  useEffect(() => {
    for (const near of [photos[index + 1], photos[index - 1]]) {
      if (near) new Image().src = api.photoUrl(near);
    }
  }, [photos, index, api]);

  const onKeyDown = (event: KeyboardEvent) => {
    const native = event.nativeEvent;
    if (isBackKey(native) || native.keyCode === 413 || event.key === 'MediaStop') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (hasModifier(native)) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      event.stopPropagation();
      setIndex((i) =>
        Math.min(photos.length - 1, Math.max(0, i + (event.key === 'ArrowRight' ? 1 : -1))),
      );
      return;
    }
    if (/^(Arrow|Enter)/.test(event.key)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  return (
    <section
      ref={root}
      className="photo-viewer"
      aria-label={`Photo ${photo.title}`}
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <img
        key={photo.id}
        className="photo-viewer-image"
        src={api.photoUrl(photo)}
        alt={photo.title}
        draggable={false}
        onError={() => setFailed(photo.id)}
      />
      {failed === photo.id && (
        <p className="player-error" role="alert">
          Couldn’t load {photo.title}. Press Back to return.
        </p>
      )}
      <footer className="photo-viewer-bar">
        <span className="photo-viewer-title">{photo.title}</span>
        <span className="photo-viewer-count">
          {index + 1} / {photos.length}
        </span>
      </footer>
    </section>
  );
}
