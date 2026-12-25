<script setup lang="ts">
import { Search, SlidersHorizontal } from '@lucide/vue';
import { computed, nextTick, ref, useId, useTemplateRef, watch } from 'vue';
import { CATEGORIES } from '../app/labels.js';
import { countFilters } from '../discovery/form.js';
import {
  cancelSearch,
  form,
  formIssues,
  knownProviders,
  searching,
  startSearch,
} from '../discovery/search.js';
import SearchFilters from './SearchFilters.vue';

const id = useId();
const title = useTemplateRef('title');
const root = useTemplateRef('root');
const isOpen = ref(false);
const filters = computed(() => countFilters(form));

const focusTitle = (): void => {
  title.value?.focus();
  title.value?.select();
};
defineExpose({ focusTitle });

const submit = async (): Promise<void> => {
  const done = startSearch();
  if (Object.keys(formIssues.value).length > 0) {
    // Shows what is wrong, even if it is in the closed panel.
    isOpen.value ||= Object.keys(formIssues.value).some((field) => field !== 'title');
    await nextTick();
    root.value?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }
  await done;
};

// A provider of another category would be asked in vain.
watch(
  () => form.category,
  (category) => {
    form.providers = form.providers.filter((name) =>
      knownProviders.value.some((p) => p.id === name && p.categories.includes(category)),
    );
  },
);
</script>

<template>
  <form ref="root" role="search" novalidate @submit.prevent="submit">
    <div class="bar">
      <Search :size="18" class="lens" aria-hidden="true" />
      <label :for="id" class="sr-only">Title</label>
      <input
        :id="id"
        ref="title"
        v-model="form.title"
        type="search"
        class="title"
        placeholder="What are we looking for?"
        maxlength="200"
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        enterkeyhint="search"
        :aria-invalid="formIssues.title !== undefined"
        :aria-describedby="formIssues.title ? `${id}-issue` : undefined"
      />
      <button v-if="searching" type="button" class="button" @click="cancelSearch">Cancel</button>
      <button v-else type="submit" class="button strong">Search</button>
    </div>
    <p v-if="formIssues.title" :id="`${id}-issue`" class="issue">{{ formIssues.title }}</p>

    <div class="options">
      <fieldset class="categories">
        <legend class="sr-only">Category</legend>
        <label v-for="category in CATEGORIES" :key="category.value">
          <input v-model="form.category" type="radio" name="category" :value="category.value" />
          <span>{{ category.text }}</span>
        </label>
      </fieldset>
      <button
        type="button"
        class="button quiet"
        :aria-expanded="isOpen"
        :aria-controls="`${id}-filters`"
        @click="isOpen = !isOpen"
      >
        <SlidersHorizontal :size="15" aria-hidden="true" />
        Filters
        <span v-if="filters > 0" class="count">
          {{ filters }}<span class="sr-only"> set</span>
        </span>
      </button>
    </div>
    <div v-show="isOpen" :id="`${id}-filters`">
      <!-- The form is one reactive object, which the panel changes in place. -->
      <SearchFilters :model-value="form" :issues="formIssues" :providers="knownProviders" />
    </div>
  </form>
</template>

<style scoped>
.bar {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1);
  padding-left: var(--space-3);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
}

.bar:focus-within {
  outline: 2px solid var(--strong);
  outline-offset: -1px;
}

.lens {
  color: var(--text-muted);
}

.title {
  flex: 1;
  min-width: 0;
  height: 2.25rem;
  border: 0;
  background: none;
  font-size: var(--text-lg);
  outline: none;
  appearance: none;
}

.title::placeholder {
  color: var(--text-muted);
  opacity: 1;
}

.title::-webkit-search-cancel-button {
  display: none;
}

.issue {
  margin-top: var(--space-1);
  color: var(--danger);
  font-size: var(--text-sm);
}

.options {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  margin-top: var(--space-2);
}

.categories {
  display: flex;
}

.categories label {
  position: relative;
  cursor: pointer;
}

.categories input {
  position: absolute;
  inset: 0;
  opacity: 0;
  cursor: pointer;
}

.categories span {
  display: grid;
  place-items: center;
  height: var(--control);
  padding: 0 var(--space-3);
  border-bottom: 2px solid transparent;
  color: var(--text-muted);
}

.categories label:hover span {
  color: var(--text);
}

.categories input:checked + span {
  border-color: var(--strong);
  color: var(--text);
  font-weight: 600;
}

.categories input:focus-visible + span {
  outline: 2px solid var(--strong);
  outline-offset: -2px;
}

.count {
  min-width: 1.25rem;
  border-radius: var(--radius);
  background: var(--strong);
  color: var(--on-strong);
  font-size: var(--text-xs);
  line-height: 1.25rem;
  text-align: center;
}
</style>
