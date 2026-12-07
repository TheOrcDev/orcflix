import { client } from '../api/client';
import { WEBOS_MODE } from './api-base';
import { computeStageFit } from './stage';

// The TV build reports what its browser does (viewport, page focus, the first keys) to the
// server log (POST /api/client-log), since nobody can open devtools on the TV's Web Browser.

type Value = string | number | boolean | null;
export type DiagnosticsSend = (event: string, data: Record<string, Value>) => void;

const KEYS_REPORTED = 12;
const EVENTS_REPORTED = 5;

export function describeElement(el: Element | null | undefined): string {
  if (!el) return 'none';
  const tag = el.tagName.toLowerCase();
  if (el === el.ownerDocument.body || el === el.ownerDocument.documentElement) return tag;
  const cls = typeof el.className === 'string' ? el.className.split(' ')[0] : '';
  const label = el.getAttribute('aria-label') ?? el.textContent?.trim() ?? '';
  return `${tag}${cls ? `.${cls}` : ''}${label ? ` "${label.slice(0, 30)}"` : ''}`;
}

const defaultSend: DiagnosticsSend = (event, data) => {
  void client.api['client-log'].$post({ json: { event, data } }).catch(() => {});
};

export function startDiagnostics({
  win = window,
  send = defaultSend,
  enabled = import.meta.env.MODE === WEBOS_MODE,
}: { win?: Window; send?: DiagnosticsSend; enabled?: boolean } = {}): () => void {
  if (!enabled) return () => {};
  const doc = win.document;
  const focusState = () => ({
    hasFocus: doc.hasFocus(),
    visibility: doc.visibilityState,
    active: describeElement(doc.activeElement),
    focusMatches: doc.activeElement?.matches(':focus') ?? false,
  });
  const fit = computeStageFit(win.innerWidth, win.innerHeight);
  send('boot', {
    innerWidth: win.innerWidth,
    innerHeight: win.innerHeight,
    outerWidth: win.outerWidth,
    outerHeight: win.outerHeight,
    screenWidth: win.screen?.width ?? null,
    screenHeight: win.screen?.height ?? null,
    availHeight: win.screen?.availHeight ?? null,
    dpr: win.devicePixelRatio,
    stageScaleX: Number(fit.scaleX.toFixed(4)),
    stageScaleY: Number(fit.scaleY.toFixed(4)),
    stageX: fit.x,
    stageY: fit.y,
    app: 'PalmSystem' in win,
    origin: win.location.origin,
    ua: win.navigator.userAgent,
    ...focusState(),
  });

  const timers = [3_000, 10_000].map((ms) =>
    setTimeout(() => send('focus-check', { afterMs: ms, ...focusState() }), ms),
  );
  const counts = new Map<string, number>();
  const once = (event: string, limit: number) => {
    const n = counts.get(event) ?? 0;
    counts.set(event, n + 1);
    return n < limit;
  };
  const onKey = (event: KeyboardEvent) => {
    if (!once('key', KEYS_REPORTED)) return;
    const before = describeElement(doc.activeElement);
    // After the app's own handlers: where focus went and whether the app took the key.
    setTimeout(() =>
      send('key', {
        key: event.key ?? null,
        code: event.code ?? null,
        keyCode: event.keyCode,
        before,
        handled: event.defaultPrevented,
        ...focusState(),
      }),
    );
  };
  const onFocus = (event: FocusEvent) => {
    if (once(event.type, EVENTS_REPORTED)) send(`window-${event.type}`, focusState());
  };
  const onResize = () => {
    if (once('resize', 3)) {
      send('resize', { innerWidth: win.innerWidth, innerHeight: win.innerHeight });
    }
  };
  const onMouseDown = (event: MouseEvent) => {
    if (once('mousedown', 3)) {
      send('mousedown', { target: describeElement(event.target as Element), ...focusState() });
    }
  };
  win.addEventListener('keydown', onKey, true);
  win.addEventListener('focus', onFocus);
  win.addEventListener('blur', onFocus);
  win.addEventListener('resize', onResize);
  doc.addEventListener('mousedown', onMouseDown, true);
  return () => {
    timers.forEach(clearTimeout);
    win.removeEventListener('keydown', onKey, true);
    win.removeEventListener('focus', onFocus);
    win.removeEventListener('blur', onFocus);
    win.removeEventListener('resize', onResize);
    doc.removeEventListener('mousedown', onMouseDown, true);
  };
}
