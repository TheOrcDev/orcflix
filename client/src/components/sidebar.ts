import { createRovingFocus, definePrimitive, selects } from '@ui-sdk/core';
import { hasModifier } from '../nav/keys';

export type SidebarOptions = {
  value?: string;
  onOpen?: (id: string) => void;
  onExit?: () => void;
};

// A vertical roving group: Up/Down move focus, Enter opens, Right leaves for the content.
// `value` is the open section, styled separately from the focused one.
export const sidebar = definePrimitive({
  name: 'sidebar',
  options: { value: 'string', onOpen: 'callback', onExit: 'callback' },
  state: (options: SidebarOptions) => ({
    value: options.value ?? null,
    focused: null as string | null,
  }),
  sync: (options) => ({ value: options.value ?? null }),
  api: (context) => {
    const roving = createRovingFocus(context, { slot: 'item', key: 'focused' });
    return {
      roving,
      open(id: string) {
        context.options().onOpen?.(id);
      },
      focusSelected() {
        roving.focus(context.store.get().value ?? undefined);
        return roving.items().length > 0;
      },
      keydown(event: KeyboardEvent, el: HTMLElement) {
        if (event.key === 'ArrowRight' && !hasModifier(event)) {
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
        'aria-current': state.value === part.key ? 'page' : undefined,
        'data-selected': state.value === part.key ? '' : undefined,
      }),
      press: ({ api, key }) => api.open(key),
      on: {
        keydown: (event, { el, api }) => {
          if (el) api.keydown(event as KeyboardEvent, el);
        },
      },
      bind: (el, part) => part.api.roving.bind(el, part),
    }),
  }),
});
