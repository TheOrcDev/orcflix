import { createRovingFocus, definePrimitive, selects } from '@ui-sdk/core';
import { hasModifier } from '../nav/keys';

export type HeroActionsOptions = {
  onPress?: (action: string) => void;
  onExit?: () => void;
  onDown?: () => void;
};

// The hero's buttons: Left/Right between them, Left from the first goes to the sidebar,
// Down returns to the rows.
export const heroActions = definePrimitive({
  name: 'hero-actions',
  options: { onPress: 'callback', onExit: 'callback', onDown: 'callback' },
  // The primitive's option types come from this parameter.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  state: (_options: HeroActionsOptions) => ({ focused: null as string | null }),
  api: (context) => {
    const roving = createRovingFocus(context, {
      slot: 'action',
      key: 'focused',
      orientation: () => 'horizontal',
    });
    return {
      roving,
      enter(): boolean {
        const first = roving.items()[0];
        if (!first) return false;
        roving.focus(first.key);
        return true;
      },
      press(action: string) {
        context.options().onPress?.(action);
      },
      keydown(event: KeyboardEvent, el: HTMLElement, key: string) {
        if (!hasModifier(event)) {
          if (event.key === 'ArrowLeft' && roving.items()[0]?.key === key) {
            event.preventDefault();
            context.options().onExit?.();
            return;
          }
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            context.options().onDown?.();
            return;
          }
          if (event.key === 'ArrowUp') {
            event.preventDefault();
            return;
          }
        }
        roving.keydown(event, el);
      },
    };
  },
  slots: (slot) => ({
    root: slot({}),
    action: slot<{ value: string }>({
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
      },
      bind: (el, part) => part.api.roving.bind(el, part),
    }),
  }),
});
