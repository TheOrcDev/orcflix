import { createRovingFocus, definePrimitive, selects } from '@ui-sdk/core';
import { hasModifier } from '../nav/keys';

export type PlayerControlsOptions = {
  onPress?: (control: string) => void;
  onSeek?: (direction: 1 | -1, repeat: boolean) => void;
  // Up/Down while the controls are hidden only reveal them; returns true when it did.
  onReveal?: () => boolean;
};

// The player's control bar. Left/Right seek instead of moving between buttons (the remote has
// no other seek keys), so Up/Down move between them; Enter presses the focused one.
export const playerControls = definePrimitive({
  name: 'player-controls',
  options: { onPress: 'callback', onSeek: 'callback', onReveal: 'callback' },
  // The primitive's option types come from this parameter.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  state: (_options: PlayerControlsOptions) => ({ focused: null as string | null }),
  api: (context) => {
    const roving = createRovingFocus(context, { slot: 'control', key: 'focused' });
    return {
      roving,
      focus(control?: string): boolean {
        const key = control ?? roving.items()[0]?.key;
        if (!key) return false;
        roving.focus(key);
        return true;
      },
      press(control: string) {
        context.options().onPress?.(control);
      },
      keydown(event: KeyboardEvent, el: HTMLElement) {
        if (hasModifier(event)) return;
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          context.options().onSeek?.(event.key === 'ArrowRight' ? 1 : -1, event.repeat);
          return;
        }
        if (
          (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
          context.options().onReveal?.()
        ) {
          event.preventDefault();
          return;
        }
        roving.keydown(event, el);
      },
    };
  },
  slots: (slot) => ({
    root: slot({}),
    control: slot<{ value: string }>({
      props: { value: 'string' },
      selects: selects({ focused: ({ key }) => [key, null] }),
      attrs: (state, part) => ({
        type: 'button',
        tabindex: part.api.roving.tabIndex(state, part),
      }),
      press: ({ api, key }) => api.press(key),
      on: {
        keydown: (event, { el, api }) => {
          if (el) api.keydown(event as KeyboardEvent, el);
        },
      },
      bind: (el, part) => part.api.roving.bind(el, part),
    }),
  }),
});
