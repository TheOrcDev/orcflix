import { memo, useEffect, useMemo, useSyncExternalStore, type CSSProperties } from 'react';
import type { LibraryTile } from '@orcflix/shared';
import { usePart, usePrimitive, type PrimitiveHandle } from '@ui-sdk/react/primitive';
import type { HomeRow } from '../screens/home-rows';
import { ROW_INSET, rowPosterSize } from './layout';
import { posterRow, type RowDirection } from './poster-row';

export type PosterRowApi = PrimitiveHandle<typeof posterRow>['api'];

interface PosterRowProps {
  row: HomeRow;
  defaultFocused?: string;
  register: (id: string, api: PosterRowApi) => () => void;
  onActivate: (row: HomeRow, item: LibraryTile) => void;
  onFocusItem: (row: HomeRow, item: LibraryTile) => void;
  onExit: () => void;
  onLeave: (row: HomeRow, direction: RowDirection, x: number) => void;
}

export const PosterRow = memo(function PosterRow({
  row,
  defaultFocused,
  register,
  onActivate,
  onFocusItem,
  onExit,
  onLeave,
}: PosterRowProps) {
  const ids = useMemo(() => row.items.map((item) => item.id), [row.items]);
  const byId = useMemo(() => new Map(row.items.map((item) => [item.id, item])), [row.items]);
  const size = rowPosterSize(row.shape);
  const handle = usePrimitive(posterRow, {
    ids,
    pitch: size.pitch,
    width: size.width,
    inset: ROW_INSET,
    defaultFocused,
    onActivate: (id) => {
      const item = byId.get(id);
      if (item) onActivate(row, item);
    },
    onFocusItem: (id) => {
      const item = byId.get(id);
      if (item) onFocusItem(row, item);
    },
    onExit,
    onLeave: (direction, x) => onLeave(row, direction, x),
  });
  const { virtual } = handle.api;
  const cells = useSyncExternalStore(virtual.subscribe, virtual.items, virtual.items);
  useEffect(() => register(row.id, handle.api), [register, row.id, handle.api]);

  const style = {
    '--poster-width': `${size.width}px`,
    '--poster-height': `${size.height}px`,
  } as CSSProperties;
  const titleId = `home-row-${row.id}`;

  return (
    <section
      className="home-row"
      data-row={row.id}
      data-mixed={row.mixed ? '' : undefined}
      aria-labelledby={titleId}
      style={style}
    >
      <h2 id={titleId} className="home-row-title">
        {row.label}
      </h2>
      {usePart(
        handle,
        'root',
        {},
        {
          className: 'row-strip',
          children: (
            <div className="row-strip-body" style={{ width: virtual.size() + ROW_INSET * 2 }}>
              {cells.map((cell) => {
                const item = byId.get(ids[cell.index]);
                return item ? (
                  <div
                    key={cell.key}
                    className="row-cell"
                    style={{ transform: `translateX(${ROW_INSET + cell.start}px)` }}
                  >
                    <RowPoster item={item} progress={row.progress?.get(item.id)} />
                  </div>
                ) : null;
              })}
            </div>
          ),
        },
        'div',
      )}
    </section>
  );
});

function RowPoster({ item, progress }: { item: LibraryTile; progress?: number }) {
  return usePart(
    posterRow,
    'item',
    { value: item.id },
    {
      className: item.kind === 'series' ? 'poster poster-series' : 'poster',
      'aria-label': item.title,
      children: (
        <>
          <span className="poster-frame">
            <img src={item.posterUrl} alt="" loading="lazy" decoding="async" draggable={false} />
            {progress !== undefined && (
              <span className="poster-progress" aria-hidden="true">
                <span style={{ width: `${Math.round(progress * 100)}%` }} />
              </span>
            )}
          </span>
          <span className="poster-title">{item.title}</span>
        </>
      ),
    },
    'button',
  );
}
