<script setup lang="ts">
import { fetchProviders } from '../api/endpoints.js';
import { formatDuration, formatValue } from '../app/format.js';
import { useLoad } from '../app/load.js';
import { CATEGORIES, providerLabel } from '../app/labels.js';
import EmptyState from '../components/EmptyState.vue';
import ErrorNotice from '../components/ErrorNotice.vue';
import StatusTag from '../components/StatusTag.vue';
import type { Provider } from '../api/endpoints.js';

const { data, error, isLoading, reload } = useLoad(fetchProviders);

const categoriesOf = ({ categories }: Provider) =>
  CATEGORIES.filter(({ value }) => categories.includes(value))
    .map(({ text }) => text)
    .join(', ');
const pagesOf = ({ pagination }: Provider) =>
  pagination.maxPageSize === null
    ? 'One page only'
    : `Up to ${String(pagination.maxPageSize)} per page`;
</script>

<template>
  <div class="page-head">
    <h1>Providers</h1>
    <button type="button" class="button" :disabled="isLoading" @click="reload">Refresh</button>
  </div>
  <ErrorNotice v-if="error" :error="error" />
  <template v-else-if="data">
    <EmptyState v-if="data.length === 0" title="An empty stage.">
      Trickstarr comes without providers. They are plugins that you choose, for sources that you may
      use, on the <RouterLink to="/plugins">Plugins</RouterLink> page or through the configuration
      file.
    </EmptyState>
    <article v-for="provider in data" :key="provider.id" class="section">
      <header>
        <h2 class="mono">{{ provider.id }}</h2>
        <span class="mono muted">{{ provider.version }}</span>
        <StatusTag :label="providerLabel(provider)" />
        <span v-if="provider.retryAfterMs !== null" class="muted">
          rests for {{ formatDuration(provider.retryAfterMs) }}
        </span>
      </header>
      <dl class="facts">
        <dt>Finds</dt>
        <dd>{{ categoriesOf(provider) }}</dd>
        <dt>Searches by</dt>
        <dd>title{{ provider.searchFields.map((field) => `, ${field}`).join('') }}</dd>
        <dt>Results</dt>
        <dd>{{ pagesOf(provider) }}</dd>
        <template v-if="provider.deprecation">
          <dt>Deprecated</dt>
          <dd class="wrap">
            Since {{ provider.deprecation.since }}. {{ provider.deprecation.message }}
            <template v-if="provider.deprecation.removalDate">
              It will be removed on {{ provider.deprecation.removalDate }}.
            </template>
            <template v-if="provider.deprecation.replacementId">
              Use <span class="mono">{{ formatValue(provider.deprecation.replacementId) }}</span>
              instead.
            </template>
          </dd>
        </template>
      </dl>
    </article>
  </template>
  <p v-else class="muted">Asking the server…</p>
</template>

<style scoped>
header {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0 var(--space-3);
  margin-bottom: var(--space-2);
}

.facts {
  font-size: var(--text-sm);
}
</style>
