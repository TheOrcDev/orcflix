import {
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import type { Category, MediaItem } from '@orcflix/shared';
import { Icon } from '../components/Icon';
import { PosterGrid } from '../components/PosterGrid';
import { useAlbum } from '../data/resources';
import { useFocusZones } from '../nav/focus-zones';
import { hasModifier, isBackKey } from '../nav/keys';
import type { ActivateOptions } from './HomeScreen';

// One tile in a media grid: an album (subfolder) or a photo/video.
type Tile =
  | { id: string; title: string; posterUrl: string; type: 'album'; albumId: string; count: number }
  | { id: string; title: string; posterUrl: string; type: 'item'; item: MediaItem };

interface MediaScreenProps {
  category: Category;
  onActivate: (item: MediaItem, options?: ActivateOptions) => void;
}

// A media category (photos and personal clips): albums (subfolders) and the folder's own photos
// and videos in one grid. Enter opens an album, a photo (viewer, Left/Right within the album) or
// a video (player); Back goes up one album, and from the top back to the sidebar.
export function MediaScreen({ category, onActivate }: MediaScreenProps) {
  const [albumId, setAlbumId] = useState('');
  // Set when the user moved between albums, so the new grid takes focus once it renders.
  const focusNextRef = useRef(false);
  const zones = useFocusZones();

  const go = (id: string, focusTile?: string) => {
    if (focusTile) zones.remember(scopeOf(category.id, id), focusTile);
    focusNextRef.current = true;
    setAlbumId(id);
  };

  return (
    <div className="screen-category screen-media">
      <Suspense fallback={<p className="screen-loading">Loading…</p>}>
        <AlbumView
          key={albumId}
          category={category}
          albumId={albumId}
          focusNextRef={focusNextRef}
          onOpenAlbum={(id) => go(id)}
          onUp={(parentId) => go(parentId, `album:${albumId}`)}
          onActivate={onActivate}
        />
      </Suspense>
    </div>
  );
}

const scopeOf = (categoryId: string, albumId: string) => `media:${categoryId}:${albumId}`;

function AlbumView({
  category,
  albumId,
  focusNextRef,
  onOpenAlbum,
  onUp,
  onActivate,
}: {
  category: Category;
  albumId: string;
  focusNextRef: RefObject<boolean>;
  onOpenAlbum: (id: string) => void;
  onUp: (parentId: string) => void;
  onActivate: (item: MediaItem, options?: ActivateOptions) => void;
}) {
  const album = useAlbum(category.id, albumId);
  const zones = useFocusZones();
  const scope = scopeOf(category.id, albumId);
  const tiles = useMemo<Tile[]>(
    () => [
      ...album.albums.map((a): Tile => ({
        id: `album:${a.id}`,
        title: a.name,
        posterUrl: a.coverUrl,
        type: 'album',
        albumId: a.id,
        count: a.itemCount,
      })),
      ...album.items.map((item): Tile => ({
        id: item.id,
        title: item.title,
        posterUrl: item.posterUrl,
        type: 'item',
        item,
      })),
    ],
    [album],
  );
  const photos = useMemo(() => album.items.filter((i) => i.kind === 'photo'), [album]);
  const parent = album.breadcrumb.at(-2);

  // Children's effects run first, so the grid has registered its focus zone by now.
  useEffect(() => {
    if (!focusNextRef.current) return;
    focusNextRef.current = false;
    if (!zones.focus('content')) zones.focus('sidebar');
  }, [focusNextRef, zones]);

  const onKeyDown = (event: KeyboardEvent) => {
    if (!parent || hasModifier(event.nativeEvent) || !isBackKey(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation(); // not to the shell, which would go to the sidebar
    onUp(parent.id);
  };

  const counts = [
    album.albums.length &&
      `${album.albums.length} ${album.albums.length === 1 ? 'album' : 'albums'}`,
    album.items.length && `${album.items.length} ${album.items.length === 1 ? 'item' : 'items'}`,
  ].filter(Boolean);

  return (
    <div className="album-view" onKeyDown={onKeyDown}>
      <header className="screen-header album-header">
        <div className="album-heading">
          {album.breadcrumb.length > 1 && (
            <nav className="breadcrumb" aria-label="Breadcrumb">
              <ol>
                {album.breadcrumb.map((crumb, i) => (
                  <li
                    key={crumb.id}
                    aria-current={i === album.breadcrumb.length - 1 ? 'location' : undefined}
                  >
                    {crumb.name}
                  </li>
                ))}
              </ol>
            </nav>
          )}
          <h1>{album.name}</h1>
        </div>
        <p className="screen-count">{counts.join(' · ')}</p>
      </header>
      {tiles.length === 0 ? (
        <p className="screen-empty">Nothing here yet.</p>
      ) : (
        <PosterGrid<Tile>
          label={album.name}
          items={tiles}
          shape={category.posterShape}
          defaultFocused={zones.recall(scope)}
          onActivate={(tile) => {
            if (tile.type === 'album') onOpenAlbum(tile.albumId);
            else if (tile.item.kind === 'photo') onActivate(tile.item, { photos });
            else onActivate(tile.item);
          }}
          onFocusItem={(id) => zones.remember(scope, id)}
          onExit={() => zones.focus('sidebar')}
          tileKind={(tile) => (tile.type === 'album' ? 'album' : tile.item.kind)}
          badge={(tile) =>
            tile.type === 'album' ? (
              <span className="poster-badge poster-badge-album">
                <Icon name="folder" className="poster-badge-icon" />
                {tile.count}
              </span>
            ) : tile.item.kind === 'video' ? (
              <span className="poster-badge" aria-hidden="true">
                <Icon name="play" className="poster-badge-icon" />
              </span>
            ) : null
          }
        />
      )}
    </div>
  );
}
