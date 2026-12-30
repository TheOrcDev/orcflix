import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { MediaItem } from '@orcflix/shared';
import { usePart, usePrimitive } from '@ui-sdk/react/primitive';
import { Icon } from '../components/Icon';
import { formatClock } from '../components/format';
import type { OrcflixApi } from '../data/api';
import { isBackKey, mediaKey } from '../nav/keys';
import { watchPlayback } from '../platform/diagnostics';
import type { CanPlayType } from './capabilities';
import { MODE_LABELS, PlaybackController, type PlaybackFailure } from './playback';
import { playerControls } from './player-controls';
import { createSeekAccelerator } from './seek';
import { SubtitlePicker } from './SubtitlePicker';
import { liftCues, liftsCuesWithCss, srcLang } from './subtitles';
import { UpNext } from './UpNext';
import { useSubtitles } from './use-subtitles';
import type { NextEpisode } from '../screens/episodes';

export const CONTROLS_HIDE_MS = 4000;

type Control = 'play' | 'rewind' | 'forward' | 'subtitles' | 'next';

interface VideoPlayerProps {
  item: MediaItem;
  startSec: number;
  api: Pick<OrcflixApi, 'streamUrl' | 'transcodeUrl' | 'saveProgress' | 'subtitleText'> &
    Partial<Pick<OrcflixApi, 'tvUrl' | 'remuxStart'>>;
  // Gets a promise that settles once the final position is saved.
  onClose: (saved: Promise<void>) => void;
  // Episodes: the one after this (null at the end of a season or series).
  next?: Promise<NextEpisode | null>;
  // Plays `next` instead of this one (after the countdown at the end, or Next episode).
  onNext?: (next: NextEpisode, saved: Promise<void>) => void;
  // This player's codec check (tests; default: a <video>'s canPlayType).
  canPlay?: CanPlayType | null;
}

export function VideoPlayer({
  item,
  startSec,
  api,
  onClose,
  next,
  onNext,
  canPlay,
}: VideoPlayerProps) {
  const [controller] = useState(() => new PlaybackController({ item, startSec, api, canPlay }));
  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [visible, setVisible] = useState(true);
  const visibleRef = useRef(true);
  const revealedByKey = useRef(false);
  const subtitles = useSubtitles(item, api, state.offset);
  const [picking, setPicking] = useState(false);
  const trackEls = useRef(new Map<string, HTMLTrackElement>());
  const [hint, setHint] = useState<string | null>(null);
  const [accelerator] = useState(() => createSeekAccelerator());

  const close = useCallback(() => onClose(controller.close()), [controller, onClose]);
  const [upNext, setUpNext] = useState<NextEpisode | null>(null);
  const [ended, setEnded] = useState(false);
  useEffect(() => {
    let live = true;
    next?.then(
      (episode) => live && setUpNext(episode),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [next]);
  const canPlayNext = upNext !== null && onNext !== undefined;
  const playNext = useCallback(() => {
    if (upNext && onNext) onNext(upNext, controller.close());
  }, [upNext, onNext, controller]);
  // At the end of an episode with another after it, the Up next panel stays up instead.
  useEffect(
    () => controller.whenEnded(canPlayNext ? () => setEnded(true) : close),
    [controller, close, canPlayNext],
  );

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    // The TV build logs what the picture does (see watchPlayback).
    const unwatch = watchPlayback(video, () => {
      const { mode, offset } = controller.getState();
      return { item: item.id, mode, offset };
    });
    const detach = controller.attach(video);
    return () => {
      detach();
      unwatch();
    };
  }, [controller, item.id]);

  const seek = (direction: 1 | -1, repeat: boolean) => {
    controller.seekBy(accelerator.next(direction, repeat));
  };

  const handle = usePrimitive(playerControls, {
    onPress: (control) => {
      switch (control as Control) {
        case 'play':
          controller.togglePlay();
          break;
        case 'rewind':
          seek(-1, false);
          break;
        case 'forward':
          seek(1, false);
          break;
        case 'subtitles':
          if (subtitles.tracks.length === 0) setHint('No subtitles for this video');
          else setPicking(true);
          break;
        case 'next':
          playNext();
          break;
      }
    },
    onSeek: seek,
    onReveal: () => revealedByKey.current,
  });
  const controls = handle.api;

  useEffect(() => {
    controls.focus('play');
  }, [controls]);

  // Show the chosen track and, where CSS can't, lift cues over the controls while those show.
  // Cues are pre-shifted to `state.offset` in useSubtitles and each <track> is keyed by
  // mode + offset so Chromium always gets a clean TextTrack without stale/duplicate cues.
  const { selected, sources } = subtitles;
  const offset = state.offset;
  const [liftByLine] = useState(() => !liftsCuesWithCss());
  const lifted = liftByLine && visible;
  useEffect(() => {
    const apply = () => {
      for (const [id, el] of trackEls.current) {
        if (!el.track) continue;
        el.track.mode = id === selected ? 'showing' : 'disabled';
        if (liftByLine) liftCues(el, lifted);
      }
    };
    apply();
    const video = videoRef.current;
    if (!video) return;
    video.addEventListener('loadedmetadata', apply);
    video.addEventListener('canplay', apply);
    return () => {
      video.removeEventListener('loadedmetadata', apply);
      video.removeEventListener('canplay', apply);
    };
  }, [selected, sources, offset, state.mode, liftByLine, lifted]);
  const selectedRef = useRef(selected);
  const liftedRef = useRef(lifted);
  useEffect(() => {
    selectedRef.current = selected;
    liftedRef.current = lifted;
  }, [selected, lifted]);
  const trackRef = useCallback((id: string, el: HTMLTrackElement | null) => {
    if (!el) {
      trackEls.current.delete(id);
      return;
    }
    trackEls.current.set(id, el);
    const onLoad = () => {
      if (el.track) el.track.mode = id === selectedRef.current ? 'showing' : 'disabled';
      if (liftedRef.current) liftCues(el, true);
    };
    el.addEventListener('load', onLoad);
    // React 19 calls this instead of ref(null) when the element goes.
    return () => {
      el.removeEventListener('load', onLoad);
      if (el.track) el.track.mode = 'disabled';
      if (trackEls.current.get(id) === el) trackEls.current.delete(id);
    };
  }, []);
  const closePicker = useCallback(() => {
    setPicking(false);
    controls.focus('subtitles');
  }, [controls]);

  useEffect(() => {
    if (!hint) return;
    const timer = setTimeout(() => setHint(null), 2500);
    return () => clearTimeout(timer);
  }, [hint]);

  const show = useCallback(() => {
    visibleRef.current = true;
    setVisible(true);
  }, []);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.hidden) controller.pauseAndSave();
      else show();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('webOSRelaunch', show);
    if (document.hidden) onVisibilityChange();
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('webOSRelaunch', show);
    };
  }, [controller, show]);

  const [keyTick, setKeyTick] = useState(0);
  const autoHide = !state.paused && !state.error && !picking;
  useEffect(() => {
    if (!visible || !autoHide) return;
    const timer = setTimeout(() => {
      visibleRef.current = false;
      setVisible(false);
      // Hidden controls keep focus on Play/Pause, so Enter always toggles playback.
      controls.focus('play');
    }, CONTROLS_HIDE_MS);
    return () => clearTimeout(timer);
  }, [visible, autoHide, keyTick, controls]);

  // Every key shows the controls; Up/Down while they were hidden do nothing else.
  const onKeyDownCapture = () => {
    revealedByKey.current = !visibleRef.current;
    show();
    setKeyTick((tick) => tick + 1);
  };

  const onKeyDown = (event: ReactKeyboardEvent) => {
    const native = event.nativeEvent;
    if (isBackKey(native)) {
      event.preventDefault();
      event.stopPropagation();
      if (picking) closePicker();
      else close();
      return;
    }
    const media = mediaKey(native);
    if (!media) return;
    event.preventDefault();
    event.stopPropagation();
    switch (media) {
      case 'play':
        controller.play();
        break;
      case 'pause':
        controller.pause();
        break;
      case 'playpause':
        controller.togglePlay();
        break;
      case 'stop':
        close();
        break;
      case 'rewind':
      case 'fastforward':
        seek(media === 'rewind' ? -1 : 1, native.repeat);
        break;
    }
  };

  // The remote has no Tab, so focus only leaves the controls if a click moves it.
  useEffect(() => {
    const onWindowKey = (event: KeyboardEvent) => {
      if (document.activeElement === document.body) controls.focus('play');
      if (isBackKey(event)) {
        event.preventDefault();
        close();
      }
    };
    window.addEventListener('keydown', onWindowKey);
    return () => window.removeEventListener('keydown', onWindowKey);
  }, [controls, close]);

  const progress = state.duration > 0 ? Math.min(1, state.position / state.duration) : 0;
  const activeTrack = subtitles.tracks.find((track) => track.id === selected);
  const loadedTracks = subtitles.tracks.filter((track) => sources[track.id]);

  return (
    <section
      className="player"
      aria-label={`Playing ${item.title}`}
      data-controls={visible ? '' : undefined}
      data-paused={state.paused ? '' : undefined}
      data-mode={state.mode}
      data-error={state.error ? '' : undefined}
      data-upnext={ended ? '' : undefined}
      onKeyDownCapture={onKeyDownCapture}
      onKeyDown={onKeyDown}
    >
      <video ref={videoRef} className="player-video" playsInline>
        {/* A <track> is only added once its WebVTT is here, with its src from the start:
            Firefox marks a track shown without a src as failed and never loads a src set
            on it later. */}
        {loadedTracks.map((track) => (
          <SubtitleTrackElement
            key={`${track.id}:${state.mode}:${offset}`}
            id={track.id}
            attach={trackRef}
            src={sources[track.id]}
            srcLang={srcLang(track)}
            label={track.label}
            selected={track.id === selected}
          />
        ))}
      </video>

      {state.buffering && !state.error && (
        <div className="player-spinner" role="status" aria-label="Loading" />
      )}
      {/* Under the spinner while a fallback source loads (see PlaybackController.fail). */}
      {state.failures.length > 0 && !state.error && state.buffering && (
        <p className="player-fallback" role="status">
          Didn’t play here, trying again: {MODE_LABELS[state.mode].toLowerCase()}
        </p>
      )}

      {state.error && (
        <PlayerError
          title={item.title}
          reason={state.error}
          failures={state.failures}
          onBack={close}
          onRetry={() => controller.retry()}
        />
      )}

      <header className="player-top">
        <h1 className="player-title">{item.title}</h1>
      </header>

      <div className="player-bottom">
        <div className="player-timeline">
          <span className="player-time" data-testid="player-position">
            {formatClock(state.position)}
          </span>
          <div className="player-bar" aria-hidden="true">
            <span style={{ width: `${progress * 100}%` }} />
          </div>
          <span className="player-time" data-testid="player-duration">
            {state.duration > 0 ? formatClock(state.duration) : '--:--'}
          </span>
        </div>
        {usePart(
          handle,
          'root',
          {},
          {
            className: 'player-controls',
            role: 'group',
            'aria-label': 'Player controls',
            children: (
              <>
                <ControlButton
                  control="play"
                  label={state.paused ? 'Play' : 'Pause'}
                  icon={state.paused ? 'play' : 'pause'}
                />
                <ControlButton control="rewind" label="Back 10 seconds" icon="rewind" />
                <ControlButton control="forward" label="Forward 10 seconds" icon="forward" />
                <ControlButton
                  control="subtitles"
                  label={`Subtitles: ${activeTrack?.label ?? 'Off'}`}
                  expanded={picking}
                  icon="subtitles"
                />
                {canPlayNext && <ControlButton control="next" label="Next episode" icon="next" />}
              </>
            ),
          },
          'div',
        )}
        {picking && (
          <SubtitlePicker
            tracks={subtitles.tracks}
            selected={selected}
            onChoose={subtitles.choose}
            onDone={closePicker}
          />
        )}
        {hint && (
          <p className="player-hint" role="status">
            {hint}
          </p>
        )}
      </div>
      {ended && upNext && <UpNext next={upNext} onPlay={playNext} onClose={close} />}
    </section>
  );
}

function ControlButton({
  control,
  label,
  icon,
  expanded,
}: {
  control: Control;
  label: string;
  icon: string;
  expanded?: boolean;
}) {
  return usePart(
    playerControls,
    'control',
    { value: control },
    {
      className: 'player-control',
      'aria-label': label,
      'aria-expanded': expanded,
      children: <Icon name={icon} className="player-control-icon" />,
    },
    'button',
  );
}

// Shown when every way of playing failed: what failed, and Back / Try again on the remote
// (Back is focused; Left/Right between the two, Enter presses, the Back key closes).
function PlayerError({
  title,
  reason,
  failures,
  onBack,
  onRetry,
}: {
  title: string;
  reason: string;
  failures: PlaybackFailure[];
  onBack: () => void;
  onRetry: () => void;
}) {
  const backRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    backRef.current?.focus();
  }, []);
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    event.stopPropagation();
    const buttons = [...event.currentTarget.querySelectorAll('button')];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const to =
      event.key === 'ArrowRight' ? Math.min(buttons.length - 1, at + 1) : Math.max(0, at - 1);
    buttons[to]?.focus();
  };
  return (
    <div className="player-error" role="alert" onKeyDown={onKeyDown}>
      <h2>Couldn’t play {title}</h2>
      <p>{reason}</p>
      {failures.length > 1 && (
        <ul className="player-error-tried" aria-label="What was tried">
          {failures.map((failure, i) => (
            <li key={i}>
              {MODE_LABELS[failure.mode]}: {failure.reason}
            </li>
          ))}
        </ul>
      )}
      <div className="player-error-actions">
        <button ref={backRef} type="button" className="player-error-button" onClick={onBack}>
          Back
        </button>
        <button type="button" className="player-error-button" onClick={onRetry}>
          Try again
        </button>
      </div>
      <p className="player-error-hint">Press Back to return.</p>
    </div>
  );
}

// One <track>, with a ref callback that stays the same while it lives. A new function on every
// render (an inline ref) made React run the old one's cleanup, which turns the track off, each
// time the player re-rendered: subtitles went off a moment after they came on (LG TV, 2026-12-20).
function SubtitleTrackElement({
  id,
  attach,
  src,
  srcLang,
  label,
  selected,
}: {
  id: string;
  attach: (id: string, el: HTMLTrackElement | null) => (() => void) | undefined;
  src: string | undefined;
  srcLang: string | undefined;
  label: string;
  selected: boolean;
}) {
  const ref = useCallback((el: HTMLTrackElement | null) => attach(id, el), [attach, id]);
  return (
    <track
      ref={ref}
      kind="subtitles"
      src={src}
      srcLang={srcLang}
      label={label}
      default={selected}
      data-track={id}
    />
  );
}
