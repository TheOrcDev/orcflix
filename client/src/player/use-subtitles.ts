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
export function useSubtitles(item: MediaItem, api: Pick<OrcflixApi, 'subtitleText'>, offset = 0) {
  const tracks = item.subtitles ?? NO_TRACKS;
  const [selected, setSelected] = useState(
    () => defaultTrack(tracks, loadSubtitleChoice(), isSubtitlesOff(item.id))?.id ?? OFF,
  );
  const [rawTexts, setRawTexts] = useState<Record<string, string>>({});

  useEffect(() => {
    const track = tracks.find((t) => t.id === selected);
    if (!track || rawTexts[track.id] !== undefined) return;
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
  }, [api, item, tracks, selected, rawTexts]);

  const sources = useMemo(() => {
    const out: Record<string, string> = {};
    for (const [id, text] of Object.entries(rawTexts)) {
      const shifted = offset > 0 ? shiftWebVtt(text, offset) : text;
      out[id] = `data:text/vtt;charset=utf-8,${encodeURIComponent(shifted)}`;
    }
    return out;
  }, [rawTexts, offset]);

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
