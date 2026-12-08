import { memo, useEffect, useMemo, useRef, useSyncExternalStore, type CSSProperties } from 'react';
import type { LibraryTile } from '@orcflix/shared';
import { usePart, usePrimitive, type PrimitiveHandle } from '@ui-sdk/react/primitive';
import type { HomeRow } from '../screens/home-rows';
import { focusScale, ROW_GAP_X, ROW_INSET, rowTileSizes } from './layout';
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
  const sizes = useMemo(() => rowTileSizes(row.shapes), [row.shapes]);
  const handle = usePrimitive(posterRow, {
    ids,
    widths: sizes.widths,
    gap: ROW_GAP_X,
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
  // The virtualizer keeps its layout while the count stays the same: lay it out again when the
  // posters' widths change (a reload with other items or shapes).
  const laidOut = useRef(sizes.widths);
  useEffect(() => {
    if (laidOut.current === sizes.widths) return;
    laidOut.current = sizes.widths;
    virtual.refresh();
  }, [virtual, sizes.widths]);

  const style = { '--poster-height': `${sizes.height}px` } as CSSProperties;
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
                    data-shape={row.shapes[cell.index]}
                    style={
                      {
                        transform: `translateX(${ROW_INSET + cell.start}px)`,
                        '--poster-width': `${sizes.widths[cell.index]}px`,
                        '--focus-scale': focusScale(sizes.widths[cell.index]),
                      } as CSSProperties
                    }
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
