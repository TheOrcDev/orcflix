import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LibraryTile, MediaItem } from '@orcflix/shared';
import { Hero, type HeroAction, type HeroApi } from '../components/Hero';
import { PosterRow, type PosterRowApi } from '../components/PosterRow';
import type { RowDirection } from '../components/poster-row';
import { useHomeData } from '../data/resources';
import { useFocusZones, useZone } from '../nav/focus-zones';
import { buildHomeRows, type HomeRow } from './home-rows';

export const HERO_DELAY_MS = 160;

export interface ActivateOptions {
  resume?: boolean;
  // The saved position, when the caller already has it.
  positionSec?: number;
  // Photos: the ones Left/Right go through (an album); default: the photo's category.
  photos?: MediaItem[];
}

interface HomeScreenProps {
  // Bumped after playback to reload Continue Watching.
  version?: number;
  onActivate: (item: LibraryTile, options?: ActivateOptions) => void;
}

// Focus memory: `home:<rowId>` is the poster each row had, `home:row` the row focus was in last,
// `home:area` whether focus was in the hero or the rows.
export function HomeScreen({ version, onActivate }: HomeScreenProps) {
  const data = useHomeData(version);
  const zones = useFocusZones();
  const rows = useMemo(() => buildHomeRows(data), [data]);
  const categories = useMemo(
    () => new Map(data.categories.map((category) => [category.id, category])),
    [data.categories],
  );
  const positions = useMemo(
    () => new Map(data.continueWatching.map((entry) => [entry.item.id, entry.positionSec])),
    [data.continueWatching],
  );

  const rowApis = useRef(new Map<string, PosterRowApi>());
  const rowEls = useRef(new Map<string, HTMLElement>());
  const heroApi = useRef<HeroApi | null>(null);
  const scroller = useRef<HTMLDivElement>(null);

  const [hero, setHero] = useState<LibraryTile | null>(() => {
    const row = rows.find((r) => r.id === zones.recall('home:row')) ?? rows[0];
    if (!row) return null;
    const remembered = zones.recall(`home:${row.id}`);
    return row.items.find((i) => i.id === remembered) ?? row.items[0];
  });
  const heroTimer = useRef<{ id: ReturnType<typeof setTimeout>; run: () => void } | null>(null);
  const flushHero = useCallback(() => {
    const pending = heroTimer.current;
    if (!pending) return;
    clearTimeout(pending.id);
    heroTimer.current = null;
    pending.run();
  }, []);
  useEffect(() => () => clearTimeout(heroTimer.current?.id), []);

  const enterRow = useCallback(
    (row: HomeRow | undefined, x?: number) =>
      row ? (rowApis.current.get(row.id)?.enter(x) ?? false) : false,
    [],
  );
  const lastRow = useCallback(
    () => rows.find((r) => r.id === zones.recall('home:row')) ?? rows[0],
    [rows, zones],
  );

  useZone(
    'content',
    useMemo(
      () => ({
        focus: () => {
          if (zones.recall('home:area') === 'hero' && heroApi.current?.enter()) return true;
          return enterRow(lastRow());
        },
      }),
      [zones, enterRow, lastRow],
    ),
  );

  const registerRow = useCallback((id: string, api: PosterRowApi) => {
    rowApis.current.set(id, api);
    return () => {
      if (rowApis.current.get(id) === api) rowApis.current.delete(id);
    };
  }, []);
  const registerHero = useCallback((api: HeroApi) => {
    heroApi.current = api;
    return () => {
      if (heroApi.current === api) heroApi.current = null;
    };
  }, []);

  const onFocusItem = useCallback(
    (row: HomeRow, item: LibraryTile) => {
      zones.remember(`home:${row.id}`, item.id);
      zones.remember('home:row', row.id);
      zones.remember('home:area', 'rows');
      const el = rowEls.current.get(row.id);
      if (el) scroller.current?.scrollTo({ top: el.offsetTop, behavior: 'smooth' });
      // Debounced so holding an arrow key doesn't swap the backdrop on every poster.
      clearTimeout(heroTimer.current?.id);
      const run = () => setHero(item);
      const id = setTimeout(() => {
        heroTimer.current = null;
        run();
      }, HERO_DELAY_MS);
      heroTimer.current = { id, run };
    },
    [zones],
  );

  const onLeave = useCallback(
    (row: HomeRow, direction: RowDirection, x: number) => {
      const index = rows.indexOf(row);
      if (direction === 'up' && index === 0) {
        flushHero();
        heroApi.current?.enter();
        return;
      }
      enterRow(rows[direction === 'up' ? index - 1 : index + 1], x);
    },
    [rows, enterRow, flushHero],
  );

  // Continue Watching posters pick up where they stopped; every other poster plays from 0.
  const onActivateItem = useCallback(
    (row: HomeRow, item: LibraryTile) => {
      const positionSec = positions.get(item.id);
      if (row.id === 'continue' && positionSec !== undefined) {
        onActivate(item, { resume: true, positionSec });
      } else {
        onActivate(item);
      }
    },
    [positions, onActivate],
  );

  const toSidebar = useCallback(() => zones.focus('sidebar'), [zones]);

  if (!hero) {
    return <p className="screen-empty">Nothing here yet. Add some media to the library.</p>;
  }

  const featuredCategory = categories.get(hero.categoryId);
  const onHeroAction = (action: HeroAction) => {
    const positionSec = positions.get(hero.id);
    onActivate(hero, action === 'resume' ? { resume: true, positionSec } : undefined);
  };

  return (
    <div className="screen-home">
      <Hero
        item={hero}
        // Episodes have 16:9 frames, whatever their category's shape.
        shape={
          hero.kind !== 'series' && hero.episode
            ? 'wide'
            : (featuredCategory?.posterShape ?? 'wide')
        }
        categoryLabel={featuredCategory?.label}
        positionSec={positions.get(hero.id)}
        register={registerHero}
        onAction={onHeroAction}
        onFocus={() => {
          zones.remember('home:area', 'hero');
          scroller.current?.scrollTo({ top: 0, behavior: 'smooth' });
        }}
        onExit={toSidebar}
        onDown={() => enterRow(lastRow())}
      />
      <div className="home-rows" ref={scroller}>
        {rows.map((row) => (
          <div
            key={row.id}
            ref={(el) => {
              if (el) rowEls.current.set(row.id, el);
              else rowEls.current.delete(row.id);
            }}
          >
            <PosterRow
              row={row}
              defaultFocused={zones.recall(`home:${row.id}`)}
              register={registerRow}
              onActivate={onActivateItem}
              onFocusItem={onFocusItem}
              onExit={toSidebar}
              onLeave={onLeave}
            />
          </div>
        ))}
      </div>
    </div>
  );
}
