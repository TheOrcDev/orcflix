import { useCallback, useEffect, useState } from 'react';
import type { MediaItem } from '@orcflix/shared';
import type { OrcflixApi } from '../data/api';
import {
  defaultTrack,
  isSubtitlesOff,
  loadSubtitleChoice,
  OFF,
  saveSubtitleChoice,
  setSubtitlesOff,
  type SubtitleTrack,
} from './subtitles';

const NO_TRACKS: SubtitleTrack[] = [];

// The item's sidecar tracks, which one is on, and a same-origin `data:` URL per loaded track.
// Fetching the WebVTT ourselves (the route has open CORS) lets <track> load it from the packaged
// TV app without crossorigin on the <video>, whose stream routes don't send CORS headers.
export function useSubtitles(item: MediaItem, api: Pick<OrcflixApi, 'subtitleText'>) {
  const tracks = item.subtitles ?? NO_TRACKS;
  const [selected, setSelected] = useState(
    () => defaultTrack(tracks, loadSubtitleChoice(), isSubtitlesOff(item.id))?.id ?? OFF,
  );
  const [sources, setSources] = useState<Record<string, string>>({});

  useEffect(() => {
    const track = tracks.find((t) => t.id === selected);
    if (!track || sources[track.id]) return;
    let cancelled = false;
    api
      .subtitleText(item, track)
      .then((text) => {
        if (cancelled) return;
        const url = `data:text/vtt;charset=utf-8,${encodeURIComponent(text)}`;
        setSources((current) => ({ ...current, [track.id]: url }));
      })
      .catch((error: unknown) => console.warn('[orcflix] loading subtitles failed', error));
    return () => {
      cancelled = true;
    };
  }, [api, item, tracks, selected, sources]);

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
