import { onScopeDispose, ref, shallowRef, type Ref, type ShallowRef } from 'vue';
import { ApiError } from '../api/client.js';

export interface Loading<T> {
  readonly data: Readonly<ShallowRef<T | undefined>>;
  readonly error: Readonly<ShallowRef<ApiError | undefined>>;
  readonly isLoading: Readonly<Ref<boolean>>;
  readonly reload: () => Promise<void>;
  /** Takes what another request has brought, which is newer than anything still on its way. */
  readonly adopt: (newer: T) => void;
}

/** What went wrong, as something that can be shown. */
export const asApiError = (error: unknown): ApiError =>
  error instanceof ApiError
    ? error
    : new ApiError(0, 'CLIENT_FAILED', 'This page ran into an unexpected problem');

/** Loads something now and on demand. Keeps what it has while it asks again, and stops with its component. */
export function useLoad<T>(load: (signal: AbortSignal) => Promise<T>): Loading<T> {
  const data = shallowRef<T>();
  const error = shallowRef<ApiError>();
  const isLoading = ref(false);
  let current: AbortController | undefined;

  const reload = async (): Promise<void> => {
    current?.abort();
    const controller = new AbortController();
    current = controller;
    isLoading.value = true;
    try {
      const loaded = await load(controller.signal);
      if (controller.signal.aborted) return;
      data.value = loaded;
      error.value = undefined;
    } catch (reason) {
      if (controller.signal.aborted) return;
      error.value = asApiError(reason);
    }
    isLoading.value = false;
  };
  const adopt = (newer: T): void => {
    current?.abort();
    data.value = newer;
    error.value = undefined;
    isLoading.value = false;
  };
  onScopeDispose(() => current?.abort());
  void reload();
  return { data, error, isLoading, reload, adopt };
}
