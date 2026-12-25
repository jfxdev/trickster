import { readonly, ref, type Ref } from 'vue';

const nothing = (): void => undefined;

/** Stands in for `useStyle` of PrimeVue, which would add a `<style>` element. See vite.config.ts. */
export function useStyle(css = ''): {
  readonly id: undefined;
  readonly name: string;
  readonly el: Ref<HTMLStyleElement | null>;
  readonly css: Ref<string>;
  readonly unload: () => void;
  readonly load: () => void;
  readonly isLoaded: Readonly<Ref<boolean>>;
} {
  return {
    id: undefined,
    name: '',
    el: ref(null),
    css: ref(css),
    unload: nothing,
    load: nothing,
    isLoaded: readonly(ref(true)),
  };
}
