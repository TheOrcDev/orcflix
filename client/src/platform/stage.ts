// The UI is laid out once, in CSS px, for a 1920x1080 TV screen (the `.tv` stage). Browsers
// whose viewport is another size (the LG TV's own Web Browser is 1280x720 or so, a laptop
// window anything) get the whole stage scaled to fit, letterboxed when the aspect differs.
// A transform keeps layout, scroll positions and the virtualizers in stage px everywhere;
// only what is drawn (and getBoundingClientRect / pointer coordinates, consistently) scales.

export const STAGE_WIDTH = 1920;
export const STAGE_HEIGHT = 1080;

/**
 * A viewport this close to 16:9 (1%) is filled exactly, the stage stretched by at most 1%:
 * centring it would leave 1-3 px bars (1280x722 left a grey line across the top).
 */
export const FILL_TOLERANCE = 0.01;

export interface StageFit {
  /** The uniform scale (the smaller of scaleX and scaleY when they differ). */
  scale: number;
  scaleX: number;
  scaleY: number;
  /** Left and top offsets, in viewport px, that center the scaled stage. */
  x: number;
  y: number;
}

export function computeStageFit(width: number, height: number): StageFit {
  if (!(width > 0) || !(height > 0)) return { scale: 1, scaleX: 1, scaleY: 1, x: 0, y: 0 };
  const scaleX = width / STAGE_WIDTH;
  const scaleY = height / STAGE_HEIGHT;
  if (Math.abs(scaleX / scaleY - 1) <= FILL_TOLERANCE) {
    return { scale: Math.min(scaleX, scaleY), scaleX, scaleY, x: 0, y: 0 };
  }
  const scale = Math.min(scaleX, scaleY);
  // Whole px offsets keep text crisp; the scaled stage never spills past the viewport.
  const x = Math.max(0, Math.floor((width - STAGE_WIDTH * scale) / 2));
  const y = Math.max(0, Math.floor((height - STAGE_HEIGHT * scale) / 2));
  return { scale, scaleX: scale, scaleY: scale, x, y };
}

/** The viewport's rectangle in stage px (negative x/y where letterbox bars are). */
export function viewportInStage(
  width: number,
  height: number,
  fit = computeStageFit(width, height),
) {
  if (!(width > 0) || !(height > 0))
    return { x: 0, y: 0, width: STAGE_WIDTH, height: STAGE_HEIGHT };
  return {
    x: fit.x ? -fit.x / fit.scaleX : 0,
    y: fit.y ? -fit.y / fit.scaleY : 0,
    width: width / fit.scaleX,
    height: height / fit.scaleY,
  };
}

/** Sets the stage fit on `root` (CSS variables read by `.tv`) and keeps it on resize. */
export function fitStage(win: Window = window, root: HTMLElement = win.document.documentElement) {
  const apply = () => {
    const fit = computeStageFit(win.innerWidth, win.innerHeight);
    const view = viewportInStage(win.innerWidth, win.innerHeight, fit);
    root.style.setProperty('--stage-scale', String(fit.scale));
    root.style.setProperty('--stage-scale-x', String(fit.scaleX));
    root.style.setProperty('--stage-scale-y', String(fit.scaleY));
    root.style.setProperty('--stage-x', `${fit.x}px`);
    root.style.setProperty('--stage-y', `${fit.y}px`);
    // The whole viewport in stage px, for the player to cover the letterbox bars too.
    root.style.setProperty('--view-x', `${view.x}px`);
    root.style.setProperty('--view-y', `${view.y}px`);
    root.style.setProperty('--view-width', `${view.width}px`);
    root.style.setProperty('--view-height', `${view.height}px`);
  };
  apply();
  win.addEventListener('resize', apply);
  // Some TV browsers report the final size only after the first frame.
  win.addEventListener('load', apply);
  return () => {
    win.removeEventListener('resize', apply);
    win.removeEventListener('load', apply);
  };
}
