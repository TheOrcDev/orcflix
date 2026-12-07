import { useEffect, useRef, useState } from 'react';
import logoSvg from '../assets/orcflix-logo.svg?raw';
import { INTRO_SOUND } from './intro-sound';

// The animated start screen. It opens on the frame the webOS launch splash shows
// (webos/art/splash.svg: the logo's red "O" alone, big, centred on the logo's #141414), then the
// "O" slides into its place in the wordmark while the other letters unfold after it, a red glow
// blooms and a sheen crosses the letters. It stays until the first data is loaded and the intro
// has had its minimum time, then fades into Home. Only transform and opacity are animated, which
// Chromium 68 (webOS 5) composites on the GPU.

export const INTRO_MS = 2200;
export const REDUCED_INTRO_MS = 700;
export const EXIT_MS = 500;
const O_LAND_MS = 1150; // 250 ms delay + 900 ms for the start-o animation.

export type BootStatus = 'loading' | 'ready' | 'failed';

const VIEW_W = 640;
const VIEW_H = 244;

// The wordmark's letters (the asset's paths), each with its centre as its transform origin.
const LETTERS = [...logoSvg.matchAll(/<path d="([^"]+)"/g)].map(([, d]) => {
  const n = d.match(/-?\d+(\.\d+)?/g)!.map(Number);
  const xs = n.filter((_, i) => i % 2 === 0);
  const ys = n.filter((_, i) => i % 2 === 1);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  return { d, cx, cy };
});

const pct = (value: number, of: number) => `${((value / of) * 100).toFixed(3)}%`;

// Each letter after the "O" unfolds out of it: it starts at the "O"'s place, small and clear.
// (Per-letter keyframes, not var() in keyframes, which Chromium 68 may not animate.)
const LETTER_KEYFRAMES = LETTERS.slice(1)
  .map(
    (letter, i) =>
      `@keyframes start-letter-${i + 1}{from{opacity:0;transform:translateX(${pct(LETTERS[0].cx - letter.cx, VIEW_W)}) scale(0.6)}` +
      `to{opacity:1;transform:translateX(0) scale(1)}}`,
  )
  .join('');

export function prefersReducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function defaultIntroMs(): number {
  // Tests of the rest of the app should not wait for (or have keys eaten by) the intro.
  if (import.meta.env.MODE === 'test') return 0;
  return prefersReducedMotion() ? REDUCED_INTRO_MS : INTRO_MS;
}

export function StartScreen({
  status,
  minMs,
  onGone,
  sound = INTRO_SOUND,
}: {
  status: BootStatus;
  minMs?: number;
  onGone?: () => void;
  /** The intro sound's URL (default: the optional local file, see intro-sound.ts); none = silent. */
  sound?: string;
}) {
  const [introMs] = useState(() => minMs ?? defaultIntroMs());
  const [reduced] = useState(prefersReducedMotion);
  const [minElapsed, setMinElapsed] = useState(introMs <= 0);
  const [skipped, setSkipped] = useState(false);
  const [gone, setGone] = useState(false);
  const audio = useRef<HTMLAudioElement>(null);
  const leaving = status === 'failed' || (status === 'ready' && (minElapsed || skipped));

  useEffect(() => {
    if (leaving || !sound) return;
    const timer = setTimeout(
      () => {
        // Desktop autoplay policy can reject this before there has been a user gesture.
        void audio.current?.play().catch(() => {});
      },
      reduced ? 0 : O_LAND_MS,
    );
    return () => clearTimeout(timer);
  }, [leaving, reduced, sound]);

  useEffect(() => {
    if (minElapsed) return;
    const timer = setTimeout(() => setMinElapsed(true), introMs);
    return () => clearTimeout(timer);
  }, [minElapsed, introMs]);

  // While the logo is up, keys stop here (Back must not leave the app from behind it); once the
  // data is there, any key skips the rest of the intro.
  useEffect(() => {
    if (leaving) return;
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (status === 'ready') setSkipped(true);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [leaving, status]);

  useEffect(() => {
    if (!leaving) return;
    // The letterbox bars turn from the logo's grey to the stage's colour as Home fades in.
    document.documentElement.removeAttribute('data-booting');
    const timer = setTimeout(() => setGone(true), EXIT_MS);
    return () => clearTimeout(timer);
  }, [leaving]);

  const goneRef = useRef(onGone);
  useEffect(() => {
    goneRef.current = onGone;
  });
  useEffect(() => {
    if (gone) goneRef.current?.();
  }, [gone]);

  const classes = ['start-screen'];
  if (reduced) classes.push('is-reduced');
  if (leaving) classes.push('is-leaving');
  const overlay = gone ? null : (
    <div
      className={classes.join(' ')}
      role="status"
      aria-label="Starting OrcFlix"
      aria-busy={!leaving}
      data-testid="start-screen"
    >
      <style>{LETTER_KEYFRAMES}</style>
      <div className="start-glow" />
      <div className="start-wordmark" aria-hidden="true">
        {LETTERS.map((letter, i) => (
          <div
            key={i}
            className={i === 0 ? 'start-letter start-o' : 'start-letter'}
            style={{
              transformOrigin: `${pct(letter.cx, VIEW_W)} ${pct(letter.cy, VIEW_H)}`,
              ...(i > 0 && {
                animationName: `start-letter-${i}`,
                animationDelay: `${700 + (i - 1) * 60}ms`,
              }),
            }}
          >
            <svg viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} width="100%" height="100%">
              <defs>
                <filter
                  id={`start-shadow-${i}`}
                  x="-15%"
                  y="-30%"
                  width="130%"
                  height="170%"
                  colorInterpolationFilters="sRGB"
                >
                  <feGaussianBlur in="SourceAlpha" stdDeviation="3" />
                  <feOffset dy="5" />
                  <feComponentTransfer>
                    <feFuncA type="linear" slope="0.45" />
                  </feComponentTransfer>
                  <feMerge>
                    <feMergeNode />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
              </defs>
              <path
                d={letter.d}
                fill="#E50914"
                fillRule="evenodd"
                filter={`url(#start-shadow-${i})`}
              />
            </svg>
          </div>
        ))}
        {/* A light band crossing the letters, clipped to them. */}
        <svg className="start-sheen" viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} width="100%" height="100%">
          <defs>
            <clipPath id="start-sheen-clip">
              {LETTERS.map((letter, i) => (
                <path key={i} d={letter.d} clipRule="evenodd" />
              ))}
            </clipPath>
            <linearGradient id="start-sheen-gradient" x1="0" y1="0" x2="1" y2="0.25">
              <stop offset="0" stopColor="#ffdcc8" stopOpacity="0" />
              <stop offset="0.5" stopColor="#ffdcc8" stopOpacity="0.6" />
              <stop offset="1" stopColor="#ffdcc8" stopOpacity="0" />
            </linearGradient>
          </defs>
          <g clipPath="url(#start-sheen-clip)">
            <rect
              className="start-sheen-band"
              x="0"
              y="0"
              width="160"
              height={VIEW_H}
              fill="url(#start-sheen-gradient)"
            />
          </g>
        </svg>
      </div>
    </div>
  );

  return (
    <>
      {/* Keep the audio mounted so a cue already playing can finish after a skip. */}
      {sound ? <audio ref={audio} src={sound} preload="auto" /> : null}
      {overlay}
    </>
  );
}
