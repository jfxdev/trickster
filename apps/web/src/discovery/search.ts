import type { SearchRequestDto, SearchResponseDto } from '@trickstarr/server/contract';
import { computed, reactive, readonly, ref, shallowRef } from 'vue';
import type { ApiError } from '../api/client.js';
import { fetchProviders, search, type Provider } from '../api/endpoints.js';
import { asApiError } from '../app/load.js';
import { onSignedOut } from '../app/session.js';
import { emptyForm, readForm, type FormIssues } from './form.js';

// One search at a time, for the whole application, so that it is still there after a look at another page.
// It is not part of the address, because proxies and the history of the browser would keep that.

export const form = reactive(emptyForm());

const issues = ref<FormIssues>({});
const pages = shallowRef<readonly SearchResponseDto[]>([]);
const index = ref(0);
const error = shallowRef<ApiError>();
const isSearching = ref(false);
const providers = shallowRef<readonly Provider[]>([]);
/** What the pages belong to. The form may have been changed since. */
const asked = shallowRef<SearchRequestDto>();
let current: AbortController | undefined;

export const formIssues = readonly(issues);
export const searchError = computed(() => error.value);
export const searching = readonly(isSearching);
export const pageNumber = computed(() => index.value + 1);
export const page = computed(() => pages.value[index.value]);
export const askedFor = computed(() => asked.value);
export const knownProviders = computed(() => providers.value);
export const hasNext = computed(
  () => index.value + 1 < pages.value.length || (page.value?.nextCursor ?? null) !== null,
);

async function load(body: SearchRequestDto, done: (response: SearchResponseDto) => void) {
  current?.abort();
  const controller = new AbortController();
  current = controller;
  isSearching.value = true;
  error.value = undefined;
  try {
    const response = await search(body, controller.signal);
    if (!controller.signal.aborted) done(response);
  } catch (reason) {
    if (!controller.signal.aborted) error.value = asApiError(reason);
  }
  if (current === controller) {
    isSearching.value = false;
    current = undefined;
  }
}

/** Starts over with what the form says now. */
export async function startSearch(): Promise<void> {
  const result = readForm(form);
  issues.value = result.ok ? {} : result.issues;
  if (!result.ok) return;
  asked.value = result.request;
  pages.value = [];
  index.value = 0;
  await load(result.request, (response) => {
    pages.value = [response];
  });
}

/** Shows the next page, which is asked for only once: the server need not repeat what is already here. */
export async function nextPage(): Promise<void> {
  if (index.value + 1 < pages.value.length) {
    index.value += 1;
    return;
  }
  const cursor = page.value?.nextCursor;
  if (cursor === null || cursor === undefined || asked.value === undefined) return;
  await load({ ...asked.value, cursor }, (response) => {
    pages.value = [...pages.value, response];
    index.value += 1;
  });
}

export function previousPage(): void {
  if (index.value > 0) index.value -= 1;
}

/** The server stops asking its providers, too. Pages that are already here stay. */
export function cancelSearch(): void {
  current?.abort();
  current = undefined;
  isSearching.value = false;
  // Without any page there is nothing to show, so this is the start again.
  if (pages.value.length === 0) asked.value = undefined;
}

/** For the choice of providers. Searching works without it, so a failure only leaves out the choice. */
export async function loadProviders(): Promise<void> {
  try {
    providers.value = await fetchProviders();
  } catch {
    providers.value = [];
  }
}

export function forgetSearch(): void {
  cancelSearch();
  Object.assign(form, emptyForm());
  issues.value = {};
  pages.value = [];
  index.value = 0;
  error.value = undefined;
  asked.value = undefined;
  providers.value = [];
}
onSignedOut(forgetSearch);
