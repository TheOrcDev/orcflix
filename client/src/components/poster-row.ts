import { createRovingFocus, createVirtualizer, definePrimitive, selects } from '@ui-sdk/core';
import { hasModifier } from '../nav/keys';

export type RowDirection = 'up' | 'down';

export type PosterRowOptions = {
  ids?: readonly string[];
  pitch?: number;
  width?: number;
  inset?: number;
  defaultFocused?: string;
  onActivate?: (id: string) => void;
  onFocusItem?: (id: string) => void;
  onExit?: () => void;
  onLeave?: (direction: RowDirection, x: number) => void;
};

// One horizontal strip of posters: Left/Right move inside it, Left from the first poster exits
// to the sidebar, Up/Down leave the row with the focused poster's x so the next row can line up.
// Posters are virtualized sideways and sit `inset` px in from the strip's left edge.
export const posterRow = definePrimitive({
  name: 'poster-row',
  options: {
    ids: 'value',
    pitch: 'number',
    width: 'number',
    inset: 'number',
    defaultFocused: 'string',
    onActivate: 'callback',
    onFocusItem: 'callback',
    onExit: 'callback',
    onLeave: 'callback',
  },
  state: (options: PosterRowOptions) => ({
    focused: null as string | null,
    start: options.defaultFocused ?? null,
  }),
  api: (context) => {
    const ids = () => context.options().ids ?? [];
    const pitch = () => context.options().pitch ?? 300;
    const firstCenter = () =>
      (context.options().inset ?? 0) +
      (context.options().width ?? pitch()) / 2 -
      (scroller?.scrollLeft ?? 0);
    let indexCache: { ids: readonly string[]; map: Map<string, number> } | null = null;
    const indexOf = (key: string | null): number => {
      if (key === null) return -1;
      const list = ids();
      if (indexCache?.ids !== list) {
        indexCache = { ids: list, map: new Map(list.map((id, i) => [id, i])) };
      }
      return indexCache.map.get(key) ?? -1;
    };

    const virtual = createVirtualizer({
      count: () => ids().length,
      estimate: pitch,
      key: (index) => ids()[index] ?? String(index),
      horizontal: true,
      overscan: 3,
      keep: () => {
        const index = indexOf(context.store.get().focused);
        return index < 0 ? [] : [index];
      },
    });

    let scroller: HTMLElement | null = null;
    let last = context.store.get().start;

    const reveal = (index: number) => {
      if (!virtual.items().some((item) => item.index === index)) {
        virtual.scrollToIndex(index, { align: 'center', behavior: 'instant' });
      }
    };
    const xOf = (index: number) => firstCenter() + index * pitch();
    const indexAt = (x: number) => {
      const index = Math.round((x - firstCenter()) / pitch());
      return Math.max(0, Math.min(index, ids().length - 1));
    };

    const roving = createRovingFocus(context, {
      slot: 'item',
      key: 'focused',
      move: (event, { from }) => {
        if (hasModifier(event)) return undefined;
        const end = ids().length - 1;
        const index = indexOf(from.key);
        let target: number;
        switch (event.key) {
          case 'ArrowRight':
            target = Math.min(index + 1, end);
            break;
          case 'ArrowLeft':
            target = Math.max(index - 1, 0);
            break;
          case 'Home':
            target = 0;
            break;
          case 'End':
            target = end;
            break;
          default:
            return undefined;
        }
        reveal(target);
        return ids()[target];
      },
    });

    return {
      roving,
      virtual,
      attach(el: HTMLElement) {
        scroller = el;
        const disconnect = virtual.connect(el);
        return () => {
          scroller = null;
          disconnect();
        };
      },
      enter(x?: number): boolean {
        const list = ids();
        if (list.length === 0) return false;
        const index = x === undefined ? Math.max(0, indexOf(last)) : indexAt(x);
        reveal(index);
        roving.focus(list[index]);
        return true;
      },
      focused(id: string) {
        const index = indexOf(id);
        const previous = indexOf(last);
        last = id;
        // Keep the next poster in the direction of travel peeking in.
        const ahead = index >= previous ? index + 1 : index - 1;
        virtual.scrollToIndex(Math.max(0, Math.min(ahead, ids().length - 1)));
        context.options().onFocusItem?.(id);
      },
      activate(id: string) {
        context.options().onActivate?.(id);
      },
      keydown(event: KeyboardEvent, el: HTMLElement, key: string) {
        if (!hasModifier(event)) {
          if (event.key === 'ArrowLeft' && indexOf(key) === 0) {
            event.preventDefault();
            context.options().onExit?.();
            return;
          }
          if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            event.preventDefault();
            context.options().onLeave?.(event.key === 'ArrowUp' ? 'up' : 'down', xOf(indexOf(key)));
            return;
          }
        }
        roving.keydown(event, el);
      },
    };
  },
  slots: (slot) => ({
    root: slot({
      bind: (el, part) => part.api.attach(el),
    }),
    item: slot<{ value: string }>({
      props: { value: 'string' },
      selects: selects({ focused: ({ key }) => [key, null] }),
      attrs: (state, part) => ({
        type: 'button',
        tabindex: part.api.roving.tabIndex(state, part),
        'data-active': state.focused === part.key ? '' : undefined,
      }),
      press: ({ api, key }) => api.activate(key),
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
