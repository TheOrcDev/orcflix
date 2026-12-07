import { useMemo, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import type { PosterShape } from '@orcflix/shared';
import { usePart, usePrimitive } from '@ui-sdk/react/primitive';
import { useZone } from '../nav/focus-zones';
import { GRID_COLUMNS, GRID_GAP, GRID_WIDTH, posterSize } from './layout';
import { posterGrid } from './poster-grid';

// Anything with a poster: a MediaItem, or an album tile in a media category.
export interface GridTile {
  id: string;
  title: string;
  posterUrl: string;
}

interface PosterGridProps<T extends GridTile> {
  label: string;
  items: T[];
  shape: PosterShape;
  defaultFocused?: string;
  onActivate: (item: T) => void;
  onFocusItem: (id: string) => void;
  onExit: () => void;
  // Extra markup over the poster (album item counts, a play mark on videos).
  badge?: (item: T) => ReactNode;
  // A class for styling: 'album', 'video', 'photo' -> poster-album ...
  tileKind?: (item: T) => string | undefined;
}

export function PosterGrid<T extends GridTile>({
  label,
  items,
  shape,
  defaultFocused,
  onActivate,
  onFocusItem,
  onExit,
  badge,
  tileKind,
}: PosterGridProps<T>) {
  const ids = useMemo(() => items.map((item) => item.id), [items]);
  const byId = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
  const size = posterSize(shape);
  const handle = usePrimitive(posterGrid, {
    ids,
    columns: GRID_COLUMNS,
    rowHeight: size.rowHeight,
    defaultFocused,
    onActivate: (id) => {
      const item = byId.get(id);
      if (item) onActivate(item);
    },
    onFocusItem,
    onExit,
  });
  const { virtual } = handle.api;
  const rows = useSyncExternalStore(virtual.subscribe, virtual.items, virtual.items);
  useZone(
    'content',
    useMemo(() => ({ focus: () => handle.api.enter() }), [handle.api]),
  );

  const style = {
    '--poster-width': `${size.width}px`,
    '--poster-height': `${size.height}px`,
    '--grid-gap': `${GRID_GAP}px`,
    '--grid-width': `${GRID_WIDTH}px`,
  } as CSSProperties;

  return usePart(
    handle,
    'root',
    {},
    {
      className: 'poster-grid',
      'aria-label': label,
      style,
      children: (
        <div className="poster-grid-body" style={{ height: virtual.size() }}>
          {rows.map((row) => (
            <div key={row.key} className="poster-row" style={{ top: row.start, height: row.size }}>
              {ids.slice(row.index * GRID_COLUMNS, (row.index + 1) * GRID_COLUMNS).map((id) => (
                <Poster
                  key={id}
                  item={byId.get(id)!}
                  badge={badge?.(byId.get(id)!)}
                  kind={tileKind?.(byId.get(id)!)}
                />
              ))}
            </div>
          ))}
        </div>
      ),
    },
    'section',
  );
}

function Poster({ item, badge, kind }: { item: GridTile; badge?: ReactNode; kind?: string }) {
  return usePart(
    posterGrid,
    'item',
    { value: item.id },
    {
      className: kind ? `poster poster-${kind}` : 'poster',
      'aria-label': item.title,
      children: (
        <>
          <span className="poster-frame">
            {item.posterUrl && (
              <img src={item.posterUrl} alt="" loading="lazy" decoding="async" draggable={false} />
            )}
            {badge}
          </span>
          <span className="poster-title">{item.title}</span>
        </>
      ),
    },
    'button',
  );
}
