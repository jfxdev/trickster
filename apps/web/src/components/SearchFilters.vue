<script setup lang="ts">
import { computed, useId } from 'vue';
import { providerLabel } from '../app/labels.js';
import { hasField, PAGE_SIZES, type FormIssues, type SearchForm } from '../discovery/form.js';
import type { Provider } from '../api/endpoints.js';
import FormField from './FormField.vue';

const form = defineModel<SearchForm>({ required: true });
const { issues, providers } = defineProps<{
  issues: Readonly<FormIssues>;
  providers: readonly Provider[];
}>();
const id = useId();

const choices = computed(() =>
  providers.filter(({ categories }) => categories.includes(form.value.category)),
);
/** One that this category does not show must not take part unnoticed. */
const chosen = computed({
  get: () => form.value.providers,
  set: (ids: string[]) => {
    form.value.providers = ids.filter((name) => choices.value.some((p) => p.id === name));
  },
});
</script>

<template>
  <div class="filters">
    <fieldset class="group">
      <legend>Match</legend>
      <div class="row">
        <FormField
          v-model="form.year"
          label="Year"
          inputmode="numeric"
          :issue="issues.year"
          placeholder="Any"
        />
        <FormField
          v-model="form.language"
          label="Language"
          :issue="issues.language"
          placeholder="Any, or pt-BR"
        />
        <template v-if="hasField(form.category, 'season')">
          <FormField
            v-model="form.season"
            label="Season"
            inputmode="numeric"
            :issue="issues.season"
            placeholder="Any"
          />
          <FormField
            v-model="form.episode"
            label="Episode"
            inputmode="numeric"
            :issue="issues.episode"
            placeholder="Any"
          />
        </template>
      </div>
      <div class="field">
        <label :for="`${id}-aliases`">Other titles, one per line</label>
        <textarea
          :id="`${id}-aliases`"
          v-model="form.aliases"
          class="input"
          rows="2"
          :aria-invalid="issues.aliases !== undefined"
          :aria-describedby="issues.aliases ? `${id}-aliases-issue` : undefined"
        />
        <span v-if="issues.aliases" :id="`${id}-aliases-issue`" class="issue">
          {{ issues.aliases }}
        </span>
      </div>
      <label class="check">
        <input v-model="form.strict" type="checkbox" />
        Only providers that search by these filters themselves
      </label>
    </fieldset>

    <fieldset class="group">
      <legend>Prefer <span class="hint">moves matches up, leaves nothing out</span></legend>
      <div class="row">
        <FormField
          v-if="hasField(form.category, 'quality')"
          v-model="form.quality"
          label="Quality"
          placeholder="1080p"
        />
        <FormField
          v-if="hasField(form.category, 'edition')"
          v-model="form.edition"
          label="Edition"
        />
        <FormField
          v-if="hasField(form.category, 'platform')"
          v-model="form.platform"
          label="Platform"
        />
        <div class="field">
          <label :for="`${id}-size`">Results per page</label>
          <select :id="`${id}-size`" v-model.number="form.pageSize" class="input">
            <option v-for="size in PAGE_SIZES" :key="size" :value="size">{{ size }}</option>
          </select>
        </div>
      </div>
    </fieldset>

    <fieldset v-if="choices.length > 0" class="group">
      <legend>Ask <span class="hint">all of them unless you choose</span></legend>
      <div class="providers">
        <label v-for="provider in choices" :key="provider.id" class="check">
          <input v-model="chosen" type="checkbox" :value="provider.id" />
          <span class="mono">{{ provider.id }}</span>
          <span v-if="providerLabel(provider).tone !== 'ok'" class="hint">
            {{ providerLabel(provider).text.toLowerCase() }}
          </span>
        </label>
      </div>
    </fieldset>
  </div>
</template>

<style scoped>
.filters {
  display: grid;
  gap: var(--space-4);
  padding-block: var(--space-4);
}

.group {
  display: grid;
  gap: var(--space-2);
}

legend {
  margin-bottom: var(--space-2);
  font-size: var(--text-sm);
  font-weight: 600;
}

.hint {
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 400;
}

.row {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(9rem, 1fr));
  gap: var(--space-2);
}

.providers {
  display: flex;
  flex-wrap: wrap;
  gap: 0 var(--space-4);
}
</style>
