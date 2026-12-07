import { createRovingFocus, createVirtualizer, definePrimitive, selects } from '@ui-sdk/core';
import { hasModifier } from '../nav/keys';

export type PosterGridOptions = {
  ids?: readonly string[];
  columns?: number;
  rowHeight?: number;
  defaultFocused?: string;
  onActivate?: (id: string) => void;
  onFocusItem?: (id: string) => void;
  onExit?: () => void;
};

const PAGE_ROWS = 3;

// Arrow keys move by item and by row through `ids`, laid out `columns` per row. Rows are
// virtualized, so a move scrolls its target row into view and roving focus lands once it renders.
export const posterGrid = definePrimitive({
  name: 'poster-grid',
  options: {
    ids: 'value',
    columns: 'number',
    rowHeight: 'number',
    defaultFocused: 'string',
    onActivate: 'callback',
    onFocusItem: 'callback',
    onExit: 'callback',
  },
  state: (options: PosterGridOptions) => ({
    focused: null as string | null,
    start: options.defaultFocused ?? null,
  }),
  api: (context) => {
    const ids = () => context.options().ids ?? [];
    const columns = () => Math.max(1, context.options().columns ?? 6);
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
      count: () => Math.ceil(ids().length / columns()),
      estimate: () => context.options().rowHeight ?? 300,
      key: (row) => ids()[row * columns()] ?? String(row),
      overscan: 2,
      keep: () => {
        const index = indexOf(context.store.get().focused);
        return index < 0 ? [] : [Math.floor(index / columns())];
      },
    });

    // Roving focus moves its stop to the first poster when the posters bind, so the poster to
    // come back to is tracked here, starting from the one remembered for this screen.
    let last = context.store.get().start;

    const rowOf = (index: number) => Math.floor(index / columns());
    // A row that isn't rendered is scrolled to before focus moves, so its poster exists to take
    // focus. Rendered rows scroll once focus lands: focusing cancels a smooth scroll under way.
    const reveal = (index: number) => {
      const row = rowOf(index);
      if (!virtual.items().some((item) => item.index === row)) {
        virtual.scrollToIndex(row, { align: 'center', behavior: 'instant' });
      }
    };

    const roving = createRovingFocus(context, {
      slot: 'item',
      key: 'focused',
      move: (event, { from }) => {
        if (hasModifier(event)) return undefined;
        const list = ids();
        const cols = columns();
        const end = list.length - 1;
        const index = indexOf(from.key);
        const row = Math.floor(index / cols);
        const lastRow = Math.floor(end / cols);
        let target: number;
        switch (event.key) {
          case 'ArrowRight':
            target = index % cols < cols - 1 ? Math.min(index + 1, end) : index;
            break;
          case 'ArrowLeft':
            target = index % cols > 0 ? index - 1 : index;
            break;
          case 'ArrowDown':
            target = row < lastRow ? Math.min(index + cols, end) : index;
            break;
          case 'ArrowUp':
            target = row > 0 ? index - cols : index;
            break;
          case 'PageDown':
            target = Math.min(index + cols * PAGE_ROWS, end);
            break;
          case 'PageUp':
            target = Math.max(index - cols * PAGE_ROWS, index % cols);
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
        return list[target];
      },
    });

    return {
      roving,
      virtual,
      // Focus the remembered poster, or the first.
      enter(): boolean {
        const list = ids();
        if (list.length === 0) return false;
        const key = last !== null && indexOf(last) >= 0 ? last : list[0];
        reveal(indexOf(key));
        roving.focus(key);
        return true;
      },
      focused(id: string) {
        last = id;
        virtual.scrollToIndex(rowOf(indexOf(id)), { align: 'center' });
        context.options().onFocusItem?.(id);
      },
      activate(id: string) {
        context.options().onActivate?.(id);
      },
      keydown(event: KeyboardEvent, el: HTMLElement, key: string) {
        if (event.key === 'ArrowLeft' && !hasModifier(event) && indexOf(key) % columns() === 0) {
          event.preventDefault();
          context.options().onExit?.();
          return;
        }
        roving.keydown(event, el);
      },
    };
  },
  slots: (slot) => ({
    root: slot({
      bind: (el, part) => part.api.virtual.connect(el),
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
