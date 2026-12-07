// LG webOS glue. Everything here is a no-op in a desktop browser.

interface PlatformBack {
  platformBack?: () => void;
}

/** The globals webOS puts on window: PalmSystem (always), webOS (only with webOSTV.js). */
export interface WebOSWindow {
  PalmSystem?: PlatformBack & object;
  webOS?: PlatformBack & object;
  navigator: { userAgent: string };
}

// webOS TV user agents say "Web0S" (with a zero); older ones "webOS".
const WEBOS_UA = /\bWeb0S\b|\bwebOS\b/i;

/** True inside the LG TV app (or the webOS emulator/simulator), false in a desktop browser. */
export function isWebOS(win: WebOSWindow = window as unknown as WebOSWindow): boolean {
  return Boolean(win.PalmSystem) || WEBOS_UA.test(win.navigator.userAgent);
}

/**
 * Back on the app's root screen (focus already in the sidebar): hand Back to the system,
 * which closes the app's view and returns to the launcher / previous input, the webOS
 * behaviour for apps that set `disableBackHistoryAPI`. No exit prompt: the app stays
 * suspended in the background, so coming back is quick. Returns false (and does nothing)
 * outside webOS, so a desktop browser just stays where it is.
 */
export function exitToSystem(win: WebOSWindow = window as unknown as WebOSWindow): boolean {
  const back = win.webOS?.platformBack ?? win.PalmSystem?.platformBack;
  if (!isWebOS(win) || typeof back !== 'function') return false;
  back.call(win.webOS?.platformBack ? win.webOS : win.PalmSystem);
  return true;
}
