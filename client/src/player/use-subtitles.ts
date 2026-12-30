import { useCallback, useEffect, useMemo, useState } from 'react';
import type { MediaItem } from '@orcflix/shared';
import type { OrcflixApi } from '../data/api';
import {
  defaultTrack,
  isSubtitlesOff,
  loadSubtitleChoice,
  OFF,
  saveSubtitleChoice,
  setSubtitlesOff,
  shiftWebVtt,
  type SubtitleTrack,
} from './subtitles';

const NO_TRACKS: SubtitleTrack[] = [];

// The item's sidecar tracks, which one is on, and a same-origin `data:` URL per loaded track
// (pre-shifted to the stream's `offset` so <track> never needs in-place cue mutation).
// Fetching the WebVTT ourselves (the route has open CORS) lets <track> load it from the packaged
// TV app without crossorigin on the <video>, whose stream routes don't send CORS headers.
function isSameOriginUrl(url: string): boolean {
  if (url.startsWith('/')) return true;
  if (
    typeof window === 'undefined' ||
    !window.location?.origin ||
    window.location.origin === 'null'
  ) {
    return false;
  }
  try {
    return new URL(url, window.location.href).origin === window.location.origin;
  } catch {
    return false;
  }
}

// The server shifts the cues by the stream's offset (to the millisecond: a remux's offset is
// the keyframe it starts at, see PlaybackController.snapRemux).
function directSubtitleUrl(url: string, offsetSec: number): string {
  if (!(offsetSec > 0)) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}shift=${Math.round(offsetSec * 1000) / 1000}`;
}

export function useSubtitles(
  item: MediaItem,
  api: Pick<OrcflixApi, 'subtitleText'> & Partial<Pick<OrcflixApi, 'source'>>,
  offset = 0,
) {
  const tracks = item.subtitles ?? NO_TRACKS;
  const [selected, setSelected] = useState(
    () => defaultTrack(tracks, loadSubtitleChoice(), isSubtitlesOff(item.id))?.id ?? OFF,
  );
  const [rawTexts, setRawTexts] = useState<Record<string, string>>({});
  const useDirectUrl = api.source === 'http';

  useEffect(() => {
    const track = tracks.find((t) => t.id === selected);
    if (!track) return;
    if (useDirectUrl && isSameOriginUrl(track.url)) return;
    if (rawTexts[track.id] !== undefined) return;
    let cancelled = false;
    api
      .subtitleText(item, track)
      .then((text) => {
        if (cancelled) return;
        setRawTexts((current) => ({ ...current, [track.id]: text }));
      })
      .catch((error: unknown) => console.warn('[orcflix] loading subtitles failed', error));
    return () => {
      cancelled = true;
    };
  }, [api, item, tracks, selected, rawTexts, useDirectUrl]);

  const sources = useMemo(() => {
    const out: Record<string, string> = {};
    for (const track of tracks) {
      if (useDirectUrl && isSameOriginUrl(track.url) && track.id === selected) {
        out[track.id] = directSubtitleUrl(track.url, offset);
      } else if (rawTexts[track.id] !== undefined) {
        const shifted = offset > 0 ? shiftWebVtt(rawTexts[track.id], offset) : rawTexts[track.id];
        out[track.id] = `data:text/vtt;charset=utf-8,${encodeURIComponent(shifted)}`;
      }
    }
    return out;
  }, [tracks, selected, rawTexts, offset, useDirectUrl]);

  const choose = useCallback(
    (id: string) => {
      const track = tracks.find((t) => t.id === id);
      setSelected(track ? track.id : OFF);
      // Off is remembered for this video only; a track also sets the language for the others.
      setSubtitlesOff(item.id, !track);
      if (track) saveSubtitleChoice(track.lang);
    },
    [item.id, tracks],
  );

  return { tracks, selected, sources, choose };
}
