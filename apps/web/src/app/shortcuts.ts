import { onBeforeUnmount, onMounted, readonly, ref } from 'vue';
import { readPreference, writePreference } from './preferences.js';

const enabled = ref(readPreference('shortcuts') !== 'off');

export const shortcutsEnabled = readonly(enabled);

/** Single keys get in the way of speech input and some keyboards, so they can be turned off. */
export function enableShortcuts(on: boolean): void {
  enabled.value = on;
  writePreference('shortcuts', on ? null : 'off');
}

/** How long the second key of a sequence may take. */
const SEQUENCE_MS = 1000;

function isBusy(target: EventTarget | null): boolean {
  if (document.querySelector('[role="dialog"], dialog[open]') !== null) return true;
  return target instanceof HTMLElement && target.closest('input, textarea, select') !== null;
}

/** Listens as long as the component is there. A sequence is written with a space: `g p`. */
export function useShortcuts(actions: Readonly<Record<string, () => void>>): void {
  let first = '';
  let firstAt = 0;

  const onKeydown = (event: KeyboardEvent): void => {
    if (!enabled.value || event.defaultPrevented) return;
    if (event.ctrlKey || event.metaKey || event.altKey || isBusy(event.target)) return;
    const sequence = event.timeStamp - firstAt < SEQUENCE_MS ? `${first} ${event.key}` : '';
    const action = actions[sequence] ?? actions[event.key];
    first = event.key;
    firstAt = event.timeStamp;
    if (action === undefined) return;
    first = '';
    event.preventDefault();
    action();
  };
  onMounted(() => {
    document.addEventListener('keydown', onKeydown);
  });
  onBeforeUnmount(() => {
    document.removeEventListener('keydown', onKeydown);
  });
}
