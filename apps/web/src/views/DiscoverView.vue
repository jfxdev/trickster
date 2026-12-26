<script setup lang="ts">
import type { ReleaseDto } from '@trickstarr/server/contract';
import { ChevronLeft, ChevronRight } from '@lucide/vue';
import { computed, nextTick, onMounted, ref, shallowRef, useTemplateRef } from 'vue';
import { useShortcuts } from '../app/shortcuts.js';
import BrandMark from '../components/BrandMark.vue';
import EmptyState from '../components/EmptyState.vue';
import ErrorNotice from '../components/ErrorNotice.vue';
import ProviderReports from '../components/ProviderReports.vue';
import ReleaseDetails from '../components/ReleaseDetails.vue';
import ResultList from '../components/ResultList.vue';
import SearchForm from '../components/SearchForm.vue';
import SidePanel from '../components/SidePanel.vue';
import {
  askedFor,
  hasNext,
  loadProviders,
  nextPage,
  page,
  pageNumber,
  previousPage,
  searchError,
  searching,
  startSearch,
} from '../discovery/search.js';

const search = useTemplateRef('search');
const results = useTemplateRef('results');
const selected = shallowRef<ReleaseDto>();
const isOpen = ref(false);

const isIdle = computed(() => askedFor.value === undefined);
/** Read out when it changes. Seeing readers have the page itself. */
const announcement = computed(() => {
  if (searching.value) return 'Searching';
  if (page.value === undefined) return '';
  const count = page.value.items.length;
  return `Page ${String(pageNumber.value)}, ${String(count)} ${count === 1 ? 'result' : 'results'}`;
});

/** A provider that failed is asked again with the next page, which alone promises nothing. */
const onlyFailedRemain = computed(
  () =>
    page.value?.providers.every(({ status, hasMore }) => status === 'failed' || !hasMore) === true,
);

const open = (release: ReleaseDto): void => {
  selected.value = release;
  isOpen.value = true;
};
const searchAgain = async (): Promise<void> => {
  isOpen.value = false;
  await startSearch();
};
const turnTo = async (turn: () => void | Promise<void>): Promise<void> => {
  await turn();
  await nextTick();
  // The button may be gone or disabled now, and the new page starts at the top.
  results.value?.focus({ preventScroll: true });
  results.value?.scrollIntoView({ block: 'start' });
};

useShortcuts({
  '/': () => {
    search.value?.focusTitle();
  },
});
onMounted(() => {
  void loadProviders();
  // Phones would open their keyboard over the page.
  if (matchMedia('(pointer: fine)').matches) search.value?.focusTitle();
});
</script>

<template>
  <div class="discover" :class="{ idle: isIdle }">
    <h1 class="sr-only">Discover</h1>
    <div v-if="isIdle" class="hello">
      <BrandMark :size="40" />
      <p class="muted">Less weight. More wit.</p>
    </div>
    <SearchForm ref="search" />
    <p v-if="isIdle" class="hint muted"><kbd>/</kbd> search · <kbd>?</kbd> all shortcuts</p>
    <p class="sr-only" role="status">{{ announcement }}</p>

    <section
      v-if="!isIdle"
      ref="results"
      class="results"
      tabindex="-1"
      aria-label="Search results"
      :aria-busy="searching"
    >
      <ErrorNotice v-if="searchError" :error="searchError">
        <button type="button" class="button" @click="startSearch">Search again</button>
      </ErrorNotice>

      <template v-if="page">
        <ProviderReports v-if="page.providers.length > 0" :page="page" />
        <ResultList v-if="page.items.length > 0" :items="page.items" @open="open" />
        <EmptyState v-else-if="page.providers.length === 0" title="Nobody to ask.">
          No installed provider supports this category and these filters.
          <template #actions>
            <RouterLink class="button" to="/providers">See the providers</RouterLink>
          </template>
        </EmptyState>
        <EmptyState v-else-if="hasNext && !onlyFailedRemain" title="Nothing on this page.">
          The next one may have more.
        </EmptyState>
        <EmptyState v-else title="Nothing up this sleeve.">
          <template v-if="page.partial">
            But not every provider could answer. See above for what happened.
            <template v-if="hasNext">The next page asks them again.</template>
          </template>
          <template v-else>No provider found a match. Try another title or fewer filters.</template>
        </EmptyState>
        <nav v-if="pageNumber > 1 || hasNext" class="pages" aria-label="Pages of results">
          <button
            type="button"
            class="button"
            :disabled="pageNumber === 1 || searching"
            @click="turnTo(previousPage)"
          >
            <ChevronLeft :size="15" aria-hidden="true" /> Previous
          </button>
          <span class="muted">Page {{ pageNumber }}</span>
          <button
            type="button"
            class="button"
            :disabled="!hasNext || searching"
            @click="turnTo(nextPage)"
          >
            Next <ChevronRight :size="15" aria-hidden="true" />
          </button>
        </nav>
      </template>
      <ul v-else-if="searching" class="waiting" aria-hidden="true">
        <li v-for="line in 6" :key="line" />
      </ul>
    </section>

    <SidePanel
      v-model:visible="isOpen"
      :title="selected?.metadata.name ?? ''"
      @closed="selected = undefined"
    >
      <ReleaseDetails v-if="selected" :release="selected" @search-again="searchAgain" />
    </SidePanel>
  </div>
</template>

<style scoped>
.idle {
  max-width: 40rem;
  margin: 0 auto;
  padding-top: clamp(1rem, 14vh, 9rem);
}

.hello {
  display: grid;
  justify-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-6);
}

.hint {
  margin-top: var(--space-4);
  font-size: var(--text-xs);
  text-align: center;
}

@media (pointer: coarse) {
  .hint {
    display: none;
  }
}

.results {
  display: grid;
  gap: var(--space-3);
  margin-top: var(--space-3);
  scroll-margin-top: calc(var(--bar) + var(--space-3));
}

.results:focus {
  outline: none;
}

.results[aria-busy='true'] > ol {
  opacity: 0.5;
}

.pages {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.waiting li {
  height: 3.4rem;
  border-top: 1px solid var(--border);
  background: linear-gradient(var(--surface-active) 0 0) 3.5rem 0.8rem / 45% 0.6rem no-repeat;
  animation: breathe 1.4s ease-in-out infinite alternate;
}

.waiting li:nth-child(even) {
  background-size: 30% 0.6rem;
}

@keyframes breathe {
  to {
    opacity: 0.45;
  }
}
</style>
