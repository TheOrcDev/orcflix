/** Video bytes going to a player: the file, a remux/transcode, the TV rendition. */
export const MEDIA_PATH = /^\/api\/items\/[^/]+\/(stream|transcode|tv)$/;

export function isMediaPath(pathname: string): boolean {
  return MEDIA_PATH.test(pathname);
}

/** How long after the last media request playback still counts as going on. */
export const MEDIA_QUIET_MS = 30_000;

/**
 * Whether something is playing: a media response still being written (counted by the
 * node:http server), or a media request in the last MEDIA_QUIET_MS. Background downloads
 * (the media cache) wait while it is, since the server's Wi-Fi carries both.
 */
export class MediaActivity {
  private open = 0;
  private lastAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly quietMs = MEDIA_QUIET_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** A media request arrived. */
  touch(): void {
    this.lastAt = this.now();
  }

  /** A media response started; call the result when it ends. */
  begin(): () => void {
    this.open++;
    this.touch();
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.open--;
      this.touch();
    };
  }

  get active(): boolean {
    return this.open > 0 || this.now() - this.lastAt < this.quietMs;
  }
}
