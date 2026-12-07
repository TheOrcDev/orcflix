(globalThis as { __UI_SDK_STRICT__?: boolean }).__UI_SDK_STRICT__ = true;

// jsdom has no layout: give scrollers a TV-sized viewport and a scrollTo that moves scrollTop,
// so the virtualizer renders rows and can scroll to them.
Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
  configurable: true,
  get() {
    return 1080;
  },
});
Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
  configurable: true,
  get() {
    return 1920;
  },
});
Element.prototype.scrollTo = function scrollTo(this: Element, options?: ScrollToOptions | number) {
  if (typeof options === 'object' && (options.top !== undefined || options.left !== undefined)) {
    if (options.top !== undefined) this.scrollTop = options.top;
    if (options.left !== undefined) this.scrollLeft = options.left;
    this.dispatchEvent(new Event('scroll'));
  }
} as Element['scrollTo'];

// jsdom has no media playback: a <video> that plays, pauses and seeks on command, so tests can
// drive it and fire timeupdate/loadedmetadata themselves.
const media = new WeakMap<HTMLMediaElement, { paused: boolean; currentTime: number }>();
const mediaState = (el: HTMLMediaElement) => {
  let state = media.get(el);
  if (!state) {
    state = { paused: true, currentTime: 0 };
    media.set(el, state);
  }
  return state;
};
Object.defineProperties(HTMLMediaElement.prototype, {
  src: {
    configurable: true,
    get(this: HTMLMediaElement) {
      const src = this.getAttribute('src');
      return src === null ? '' : new URL(src, document.baseURI).href;
    },
    set(this: HTMLMediaElement, value: string) {
      this.setAttribute('src', value);
      mediaState(this).currentTime = 0;
    },
  },
  paused: {
    configurable: true,
    get(this: HTMLMediaElement) {
      return mediaState(this).paused;
    },
  },
  currentTime: {
    configurable: true,
    get(this: HTMLMediaElement) {
      return mediaState(this).currentTime;
    },
    set(this: HTMLMediaElement, value: number) {
      mediaState(this).currentTime = value;
    },
  },
  play: {
    configurable: true,
    value(this: HTMLMediaElement) {
      const state = mediaState(this);
      if (state.paused) {
        state.paused = false;
        this.dispatchEvent(new Event('play'));
        this.dispatchEvent(new Event('playing'));
      }
      return Promise.resolve();
    },
  },
  pause: {
    configurable: true,
    value(this: HTMLMediaElement) {
      const state = mediaState(this);
      if (!state.paused) {
        state.paused = true;
        this.dispatchEvent(new Event('pause'));
      }
    },
  },
  // A player that may play anything (jsdom says '' to everything); tests of the codec check
  // pass their own canPlay.
  canPlayType: {
    configurable: true,
    value: () => 'maybe',
  },
  load: {
    configurable: true,
    value(this: HTMLMediaElement) {
      mediaState(this).currentTime = 0;
    },
  },
});

// jsdom logs "Not implemented" for window.focus(), which the app calls at start for the TV.
window.focus = () => {};
