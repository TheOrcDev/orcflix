import type { Category, LibraryTile } from '@orcflix/shared';
import { Icon } from '../components/Icon';
import { PosterGrid } from '../components/PosterGrid';
import { useTiles } from '../data/resources';
import { useFocusZones } from '../nav/focus-zones';

interface CategoryScreenProps {
  category: Category;
  // A movie plays; a series opens its screen.
  onActivate: (tile: LibraryTile) => void;
}

export function CategoryScreen({ category, onActivate }: CategoryScreenProps) {
  const items = useTiles(category.id);
  const zones = useFocusZones();
  const scope = `category:${category.id}`;

  return (
    <div className="screen-category">
      <header className="screen-header">
        <h1>{category.label}</h1>
        <p className="screen-count">
          {items.length} {items.length === 1 ? 'item' : 'items'}
        </p>
      </header>
      {items.length === 0 ? (
        <p className="screen-empty">Nothing here yet.</p>
      ) : (
        <PosterGrid
          label={category.label}
          items={items}
          shape={category.posterShape}
          defaultFocused={zones.recall(scope)}
          onActivate={onActivate}
          onFocusItem={(id) => zones.remember(scope, id)}
          onExit={() => zones.focus('sidebar')}
          tileKind={(tile) => (tile.kind === 'series' ? 'series' : undefined)}
          badge={(tile) =>
            tile.kind === 'series' ? (
              <span className="poster-badge" aria-hidden="true">
                <Icon name="episodes" className="poster-badge-icon" />
                {tile.episodeCount}
              </span>
            ) : null
          }
        />
      )}
    </div>
  );
}
