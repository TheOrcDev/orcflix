import {
  Component,
  startTransition,
  Suspense,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { LibraryTile, MediaItem } from '@orcflix/shared';
import { Sidebar } from './components/Sidebar';
import { StartScreen, type BootStatus } from './components/StartScreen';
import {
  defaultResources,
  ResourcesContext,
  useCategories,
  type Resources,
} from './data/resources';
import { PhotoViewer } from './player/PhotoViewer';
import { VideoPlayer } from './player/VideoPlayer';
import { FocusZones, FocusZonesContext, useFocusZones } from './nav/focus-zones';
import { isBackKey } from './nav/keys';
import { ensureAppFocus, useRemoteFocus } from './nav/remote-focus';
import { buildSections, type Section } from './nav/sections';
import { exitToSystem } from './platform/webos';
import { CategoryScreen } from './screens/CategoryScreen';
import { HomeScreen, type ActivateOptions } from './screens/HomeScreen';
import { MediaScreen } from './screens/MediaScreen';
import { nextEpisode, type NextEpisode } from './screens/episodes';
import { SeriesScreen } from './screens/SeriesScreen';

export function App({ resources, introMs }: { resources?: Resources; introMs?: number }) {
  const [zones] = useState(() => new FocusZones());
  const boot = useBootStatus(resources ?? defaultResources);
  const tree = (
    <FocusZonesContext value={zones}>
      <div className="tv">
        <ErrorBoundary fallback={(error) => <LoadError error={error} />}>
          {/* The start screen covers the shell while it loads. */}
          <Suspense fallback={null}>
            <Shell />
          </Suspense>
        </ErrorBoundary>
        <StartScreen status={boot} minMs={introMs} onGone={() => ensureAppFocus(zones)} />
      </div>
    </FocusZonesContext>
  );
  return resources ? <ResourcesContext value={resources}>{tree}</ResourcesContext> : tree;
}

function Shell() {
  const categories = useCategories();
  const sections = useMemo(() => buildSections(categories), [categories]);
  const [selected, setSelected] = useState('home');
  const [playing, setPlaying] = useState<{
    item: MediaItem;
    startSec: number;
    // Photos: what Left/Right go through in the viewer.
    photos?: Promise<MediaItem[]>;
    // Episodes: the one to offer at the end.
    next?: Promise<NextEpisode | null>;
  } | null>(null);
  const [homeVersion, setHomeVersion] = useState(0);
  // A series opened from a section's grid or rows, shown in that section's place.
  const [series, setSeries] = useState<{ id: string; section: string } | null>(null);
  const [seriesVersion, setSeriesVersion] = useState(0);
  const resources = use(ResourcesContext);
  const zones = useFocusZones();
  // Where focus goes after the player: the element that opened it, or 'content' (the screen's
  // own memory, when episodes moved on from the one that was opened).
  const returnFocus = useRef<Element | 'content' | null>(null);
  const playingRef = useRef(false);
  useEffect(() => {
    playingRef.current = playing !== null;
    // Lets the full-screen player cover the letterbox bars (styles.css). No toggleAttribute:
    // Chromium 68 (webOS 5) lacks it.
    const root = document.documentElement;
    if (playing) root.setAttribute('data-playing', '');
    else root.removeAttribute('data-playing');
  }, [playing]);
  const section = sections.find((s) => s.id === selected) ?? sections[0];
  const openSeries = series?.section === section.id ? series : null;

  // The next content screen takes focus once it is there (its data may still load). Blurring
  // first: the old screen's focused element goes away with it.
  const handOff = useCallback(() => {
    (document.activeElement as HTMLElement | null)?.blur?.();
    zones.request('content');
  }, [zones]);

  // Initial focus, and the sidebar again whenever the app has none (see remote-focus.ts).
  useRemoteFocus(zones, playingRef);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (playingRef.current || !isBackKey(event)) return;
      event.preventDefault();
      // Back from the content goes to the sidebar; Back in the sidebar (the root screen)
      // leaves the app on webOS and does nothing in a desktop browser.
      if (document.activeElement?.closest('.sidebar')) exitToSystem();
      else zones.focus('sidebar');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [zones]);

  const open = (id: string) => {
    const target = sections.find((s) => s.id === id);
    if (!target) {
      setSelected(id);
      return;
    }
    if (id === selected) {
      zones.focus('content');
    } else {
      zones.request('content');
      setSelected(id);
      setSeries(null);
    }
  };

  // A video, with the next episode looked up (fresh, for its saved position) when it is one.
  const play = useCallback(
    (item: MediaItem, startSec: number) => {
      const seriesId = item.episode?.seriesId;
      const next = seriesId
        ? resources.api
            .series(seriesId)
            .then((series) => nextEpisode(series, item.id))
            .catch(() => null)
        : undefined;
      setPlaying({ item, startSec, ...(next && { next }) });
    },
    [resources],
  );

  // Enter on a poster and Play start at 0; Resume starts at the saved position. A series opens
  // its screen.
  const activate = useCallback(
    (item: LibraryTile, options?: ActivateOptions) => {
      if (item.kind === 'series') {
        handOff();
        setSeries({ id: item.id, section: section.id });
        return;
      }
      returnFocus.current = document.activeElement;
      if (item.kind === 'photo') {
        setPlaying({
          item,
          startSec: 0,
          ...(options?.photos && { photos: Promise.resolve(options.photos) }),
        });
      } else if (!options?.resume) {
        play(item, 0);
      } else if (options.positionSec !== undefined) {
        play(item, options.positionSec);
      } else {
        resources.api
          .progress(item.id)
          .catch(() => null)
          .then((saved) => play(item, saved?.positionSec ?? 0));
      }
    },
    [resources, handOff, section.id, play],
  );

  const playEpisode = useCallback(
    (item: MediaItem, startSec: number) => {
      returnFocus.current = document.activeElement;
      play(item, startSec);
    },
    [play],
  );

  // The next episode replaces the one that ended. Back then lands on it in the series screen.
  const playNext = useCallback(
    (next: NextEpisode, saved: Promise<void>) => {
      const seriesId = next.item.episode?.seriesId;
      if (seriesId) zones.remember(`series:${seriesId}`, `episode:${next.item.id}`);
      const from = returnFocus.current;
      if (from instanceof Element && from.closest('.screen-series'))
        returnFocus.current = 'content';
      void saved.then(() => play(next.item, next.startSec));
    },
    [zones, play],
  );

  const closeSeries = useCallback(() => {
    handOff();
    setSeries(null);
  }, [handOff]);

  const closePlayer = useCallback((saved?: Promise<void>) => {
    setPlaying(null);
    // Reload Home (and an open series) once the last position is stored; the transition keeps
    // the old rows (and focus) on screen until the new ones are ready.
    void saved?.then(() =>
      startTransition(() => {
        setHomeVersion((v) => v + 1);
        setSeriesVersion((v) => v + 1);
      }),
    );
  }, []);

  // Back on the poster (or hero button) that opened the player.
  useEffect(() => {
    if (playing) return;
    const target = returnFocus.current;
    returnFocus.current = null;
    if (target instanceof HTMLElement && target.isConnected) target.focus();
    else if (target) zones.focus('content');
  }, [playing, zones]);

  return (
    <>
      <div className="shell" inert={playing !== null}>
        <Sidebar
          sections={sections}
          selected={section.id}
          onOpen={open}
          onExit={() => zones.focus('content')}
        />
        <main className="content">
          <ErrorBoundary
            key={`${section.id}:${openSeries?.id ?? ''}`}
            fallback={(error) => (
              <p className="screen-empty">
                Couldn’t load {section.label}: {error.message}
              </p>
            )}
          >
            <Suspense fallback={<p className="screen-loading">Loading…</p>}>
              {openSeries ? (
                <SeriesScreen
                  seriesId={openSeries.id}
                  version={seriesVersion}
                  categories={categories}
                  onPlay={playEpisode}
                  onBack={closeSeries}
                />
              ) : (
                <Screen section={section} homeVersion={homeVersion} onActivate={activate} />
              )}
            </Suspense>
          </ErrorBoundary>
        </main>
      </div>
      {playing &&
        (playing.item.kind === 'photo' ? (
          <Suspense fallback={<div className="photo-viewer" aria-busy="true" />}>
            <PhotoViewer
              key={playing.item.id}
              item={playing.item}
              items={playing.photos ?? resources.items(playing.item.categoryId)}
              api={resources.api}
              onClose={closePlayer}
            />
          </Suspense>
        ) : (
          <VideoPlayer
            key={playing.item.id}
            item={playing.item}
            startSec={playing.startSec}
            api={resources.api}
            onClose={closePlayer}
            next={playing.next}
            onNext={playNext}
          />
        ))}
    </>
  );
}

function Screen({
  section,
  homeVersion,
  onActivate,
}: {
  section: Section;
  homeVersion: number;
  onActivate: (item: LibraryTile, options?: ActivateOptions) => void;
}) {
  switch (section.kind) {
    case 'home':
      return <HomeScreen version={homeVersion} onActivate={onActivate} />;
    case 'category':
      return section.category.kind === 'media' ? (
        <MediaScreen category={section.category} onActivate={onActivate} />
      ) : (
        <CategoryScreen category={section.category} onActivate={onActivate} />
      );
  }
}

// The first data Home needs (categories and the Home rows): the start screen stays up until it
// is there, and leaves at once when it fails so the error shows.
function useBootStatus(resources: Resources): BootStatus {
  const [status, setStatus] = useState<BootStatus>('loading');
  useEffect(() => {
    let live = true;
    Promise.all([resources.categories(), resources.home()]).then(
      () => live && setStatus('ready'),
      () => live && setStatus('failed'),
    );
    return () => {
      live = false;
    };
  }, [resources]);
  return status;
}

function LoadError({ error }: { error: Error }) {
  return (
    <div className="splash splash-error" role="alert">
      <span>ORCFLIX</span>
      <p>Couldn’t load the library: {error.message}</p>
    </div>
  );
}

class ErrorBoundary extends Component<
  { children: ReactNode; fallback: (error: Error) => ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    return this.state.error ? this.props.fallback(this.state.error) : this.props.children;
  }
}
