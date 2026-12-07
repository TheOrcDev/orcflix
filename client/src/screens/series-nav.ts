import { createRovingFocus, definePrimitive, selects } from '@ui-sdk/core';
import { hasModifier } from '../nav/keys';

// Keys: 'action:<name>' (Play/Resume), 'season:<index>', 'episode:<itemId>'.
export interface SeriesNavLayout {
  actions: readonly string[];
  seasons: readonly string[];
  // The selected season's episodes, in order.
  episodes: readonly string[];
  // The selected season's key (null when the series has one season and no season buttons).
  season: string | null;
}

export type SeriesNavOptions = {
  layout?: SeriesNavLayout;
  onPress?: (key: string) => void;
  onFocusKey?: (key: string) => void;
  onExit?: () => void;
};

const PAGE = 5;
const EMPTY: SeriesNavLayout = { actions: [], seasons: [], episodes: [], season: null };

// The series screen as one roving group in three bands: the action buttons and the season
// buttons are rows (Left/Right), the episodes a column (Up/Down). Up/Down move between bands,
// Left from the first button of a row or from an episode goes to the sidebar.
export const seriesNav = definePrimitive({
  name: 'series-nav',
  options: { layout: 'value', onPress: 'callback', onFocusKey: 'callback', onExit: 'callback' },
  // The primitive's option types come from this parameter.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  state: (_options: SeriesNavOptions) => ({ focused: null as string | null }),
  api: (context) => {
    const layout = () => context.options().layout ?? EMPTY;
    const firstOf = (...lists: (string | null | undefined)[]) => lists.find(Boolean) ?? undefined;
    const seasonOrFirstAction = () => firstOf(layout().season, layout().actions[0]);

    const roving = createRovingFocus(context, {
      slot: 'item',
      key: 'focused',
      move: (event, { from }) => {
        if (hasModifier(event)) return undefined;
        const { actions, seasons, episodes, season } = layout();
        const key = from.key ?? '';
        const step = (list: readonly string[], delta: number) => {
          const i = list.indexOf(key);
          return list[Math.min(list.length - 1, Math.max(0, i + delta))];
        };
        if (key.startsWith('action:')) {
          if (event.key === 'ArrowRight') return step(actions, 1);
          if (event.key === 'ArrowLeft') return step(actions, -1);
          if (event.key === 'ArrowDown') return firstOf(season, episodes[0]);
          return undefined;
        }
        if (key.startsWith('season:')) {
          if (event.key === 'ArrowRight') return step(seasons, 1);
          if (event.key === 'ArrowLeft') return step(seasons, -1);
          if (event.key === 'ArrowUp') return actions[0];
          if (event.key === 'ArrowDown') return episodes[0];
          return undefined;
        }
        const index = episodes.indexOf(key);
        switch (event.key) {
          case 'ArrowDown':
            return step(episodes, 1);
          case 'ArrowUp':
            return index > 0 ? step(episodes, -1) : seasonOrFirstAction();
          case 'PageDown':
            return step(episodes, PAGE);
          case 'PageUp':
            return step(episodes, -PAGE);
          case 'Home':
            return episodes[0];
          case 'End':
            return episodes.at(-1);
          default:
            return undefined;
        }
      },
    });

    const isFirstInRow = (key: string) => {
      const { actions, seasons } = layout();
      return key === actions[0] || key === seasons[0] || key.startsWith('episode:');
    };

    return {
      roving,
      // Focus `key` if it is on screen; false when it is not (yet).
      focus(key: string): boolean {
        if (!roving.items().some((item) => item.key === key)) return false;
        roving.focus(key);
        return true;
      },
      press(key: string) {
        context.options().onPress?.(key);
      },
      focused(key: string) {
        context.options().onFocusKey?.(key);
      },
      keydown(event: KeyboardEvent, el: HTMLElement, key: string) {
        if (event.key === 'ArrowLeft' && !hasModifier(event) && isFirstInRow(key)) {
          event.preventDefault();
          context.options().onExit?.();
          return;
        }
        roving.keydown(event, el);
      },
    };
  },
  slots: (slot) => ({
    root: slot({}),
    item: slot<{ value: string }>({
      props: { value: 'string' },
      selects: selects({ focused: ({ key }) => [key, null] }),
      attrs: (state, part) => ({
        type: 'button',
        tabindex: part.api.roving.tabIndex(state, part),
      }),
      press: ({ api, key }) => api.press(key),
      on: {
        keydown: (event, { el, api, key }) => {
          if (el) api.keydown(event as KeyboardEvent, el, key);
        },
        focus: (_event, { key, api }) => api.focused(key),
      },
      bind: (el, part) => part.api.roving.bind(el, part),
    }),
  }),
});
