import { useEffect, useRef, useState } from 'react';
import type { MediaItem } from '@orcflix/shared';
import type { OrcflixApi } from '../data/api';
import { countFrames } from '../player/frames';
import { defaultSend, describeVideo, type DiagnosticsSend } from './diagnostics';

// The TV check (open /#tv-check in the TV's browser): plays the same scene as a few kinds of
// stream, one after another, each under a big number, and logs what the <video> says about each
// (tv-check events in the server log). Whoever watches the TV notes which numbers showed a
// picture: the LG TV reports a running clock and the stream's size whether or not it shows one.

export const TV_CHECK_HASH = '#tv-check';
export const TV_CHECK_STEP_MS = 8000;
const TEARDOWN_MS = 300;
// Into the film, past studio logos and black openings.
const SCENE_SEC = 120;
const BASELINE_SEC = 60;

export interface TvCheckStep {
  label: string;
  url: string;
  // Direct play: seek here once the metadata is in.
  seekSec?: number;
}

type CheckApi = Pick<
  OrcflixApi,
  'continueWatching' | 'recent' | 'streamUrl' | 'transcodeUrl' | 'remuxStart'
>;

const isRemuxable = (item: MediaItem) =>
  item.kind === 'video' &&
  item.playback === 'transcode' &&
  (item.videoCodec === 'h264' || item.videoCodec === 'hevc');
const isDirect = (item: MediaItem) => item.kind === 'video' && item.playback === 'direct';

// The film to check (the last one watched that plays through a remux) and a film that plays as
// a file (the baseline), from Continue Watching, then the newest items.
export async function tvCheckSteps(api: CheckApi): Promise<TvCheckStep[]> {
  const watched = (await api.continueWatching().catch(() => [])).map((entry) => entry.item);
  const recent = await api.recent(60).catch(() => []);
  const all = [...watched, ...recent];
  const film = all.find(isRemuxable);
  const file = all.find(isDirect);
  const steps: TvCheckStep[] = [];
  if (file) {
    const seekSec = Math.min(BASELINE_SEC, (file.durationSec ?? 0) / 3);
    steps.push({ label: `File, as it is (${file.title})`, url: api.streamUrl(file), seekSec });
  }
  if (film) {
    const at = Math.min(SCENE_SEC, (film.durationSec ?? 0) / 3);
    const start = await api
      .remuxStart(film, at)
      .then((answer) => answer.startSec)
      .catch(() => at);
    steps.push(
      { label: `Remux, MP4 (${film.title})`, url: api.transcodeUrl(film, start, true) },
      { label: `Converted, MP4 (${film.title})`, url: api.transcodeUrl(film, start, false) },
      { label: `Remux, TS (${film.title})`, url: api.transcodeUrl(film, start, true, 'ts') },
      { label: `Converted, TS (${film.title})`, url: api.transcodeUrl(film, start, false, 'ts') },
    );
  }
  return steps;
}

export function TvCheck({ api, send = defaultSend }: { api: CheckApi; send?: DiagnosticsSend }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [steps, setSteps] = useState<TvCheckStep[] | null>(null);
  const [step, setStep] = useState(-1);
  const [run, setRun] = useState(0);

  useEffect(() => {
    document.documentElement.removeAttribute('data-booting');
    let live = true;
    void tvCheckSteps(api).then((list) => {
      if (!live) return;
      setSteps(list);
      setStep(0);
    });
    return () => {
      live = false;
    };
  }, [api]);

  // Enter starts the check again.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' || !steps?.length) return;
      setRun((n) => n + 1);
      setStep(0);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [steps]);

  useEffect(() => {
    const video = videoRef.current;
    const current = steps?.[step];
    if (!video || !steps || !current) return;
    const frames = countFrames(video);
    const report = (event: string) =>
      send(event, {
        step: step + 1,
        label: current.label,
        src: current.url.replace(/^[a-z]+:\/\/[^/]+/i, '').slice(0, 120),
        ...describeVideo(video),
        presented: frames.read().presented,
      });
    const onMeta = () => {
      if (current.seekSec) video.currentTime = current.seekSec;
    };
    const onError = () => report('tv-check-error');
    video.addEventListener('loadedmetadata', onMeta);
    video.addEventListener('error', onError);
    // Like the player: let go of the last stream before the next one (see STREAM_TEARDOWN_MS).
    video.pause();
    video.removeAttribute('src');
    video.load();
    const timers = [
      setTimeout(() => {
        video.src = current.url;
        video.play()?.catch(() => {});
      }, TEARDOWN_MS),
      setTimeout(() => report('tv-check'), TV_CHECK_STEP_MS - 500),
      setTimeout(() => setStep((n) => n + 1), TV_CHECK_STEP_MS),
    ];
    return () => {
      timers.forEach(clearTimeout);
      frames.stop();
      video.removeEventListener('loadedmetadata', onMeta);
      video.removeEventListener('error', onError);
    };
  }, [steps, step, run, send]);

  const done = steps !== null && step >= steps.length;
  useEffect(() => {
    const video = videoRef.current;
    if (!done || !video) return;
    video.pause();
    video.removeAttribute('src');
    video.load();
  }, [done]);

  const current = steps?.[step];
  return (
    <div className="tv-check" data-step={current ? step + 1 : undefined}>
      <video ref={videoRef} className="tv-check-video" playsInline />
      <div className="tv-check-label" role="status">
        {steps === null && 'Getting ready…'}
        {steps?.length === 0 && 'Nothing to check: play a film first.'}
        {current && (
          <>
            <strong>{step + 1}</strong>
            <span>{current.label}</span>
          </>
        )}
        {done && steps.length > 0 && (
          <span>Done. Which numbers showed a picture? Press OK to watch them again.</span>
        )}
      </div>
    </div>
  );
}
