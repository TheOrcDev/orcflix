import { useEffect, type RefObject } from 'react';
import type { FocusZones } from './focus-zones';
import { isBackKey } from './keys';

// Old webOS Chromium can send arrows and OK with `key` missing or 'Unidentified'.
const NAV_KEY_CODES = new Set([13, 37, 38, 39, 40]);

export function isNavKey(event: Pick<KeyboardEvent, 'key' | 'keyCode'>): boolean {
  if (/^(Arrow|Enter$)/.test(event.key)) return true;
  return (!event.key || event.key === 'Unidentified') && NAV_KEY_CODES.has(event.keyCode);
}

const FOCUSABLE =
  'button, a[href], input, select, textarea, video, [tabindex]:not([tabindex="-1"]), [role="slider"]';

// True when an element of the app (inside `.tv`) has focus, not the page itself.
export function appHasFocus(doc: Document = document): boolean {
  const active = doc.activeElement;
  if (!active || active === doc.body || active === doc.documentElement) return false;
  return active.closest('.tv') !== null;
}

// Puts focus back in the sidebar when the app has none (nothing focused, or the page itself).
export function ensureAppFocus(zones: FocusZones, doc: Document = document): boolean {
  if (appHasFocus(doc)) return false;
  return zones.focus('sidebar');
}

// The LG Web Browser keeps the remote in its own UI until the page gets focus (the first OK or
// pointer click), so the app takes the sidebar whenever the page gains focus with nothing
// focused, a key arrives with nothing focused, or a pointer click lands on an empty spot.
export function useRemoteFocus(zones: FocusZones, playing: RefObject<boolean>): void {
  useEffect(() => {
    const doc = document;
    try {
      window.focus();
    } catch {
      // Some browsers refuse it without a user gesture.
    }
    zones.focus('sidebar');

    const onKeyDown = (event: KeyboardEvent) => {
      if (playing.current || isBackKey(event) || appHasFocus(doc) || !isNavKey(event)) return;
      event.preventDefault();
      zones.focus('sidebar');
    };
    // Chromium gives focus back to the focused element after the window's focus event.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onWindowFocus = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!playing.current) ensureAppFocus(zones, doc);
      });
    };
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (!target?.closest?.('.tv') || target.closest(FOCUSABLE)) return;
      event.preventDefault();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('focus', onWindowFocus);
    doc.addEventListener('mousedown', onMouseDown);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('focus', onWindowFocus);
      doc.removeEventListener('mousedown', onMouseDown);
    };
  }, [zones, playing]);
}
