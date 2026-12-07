export const SEEK_STEP_SEC = 10;
// Presses closer together than this count as one hold, which speeds up.
export const SEEK_CHAIN_MS = 700;

// Seconds per press: 10 s for the first presses of a hold, then 30 s, then 60 s.
export function seekStep(chain: number): number {
  if (chain < 4) return SEEK_STEP_SEC;
  if (chain < 10) return 30;
  return 60;
}

export function createSeekAccelerator(now: () => number = () => Date.now()) {
  let last = { direction: 0, at: -Infinity, chain: 0 };
  return {
    // Signed seconds to move for one Left/Right (or rewind/fast forward) press.
    next(direction: 1 | -1, repeat = false): number {
      const t = now();
      const chained = last.direction === direction && (repeat || t - last.at < SEEK_CHAIN_MS);
      last = { direction, at: t, chain: chained ? last.chain + 1 : 0 };
      return direction * seekStep(last.chain);
    },
    reset() {
      last = { direction: 0, at: -Infinity, chain: 0 };
    },
  };
}
