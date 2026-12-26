<script setup lang="ts">
import type { SearchResponseDto } from '@trickstarr/server/contract';
import { computed } from 'vue';
import type { ProviderReport } from '../api/endpoints.js';
import { formatDuration } from '../app/format.js';
import { truncationText, type Label } from '../app/labels.js';
import StatusTag from './StatusTag.vue';

const { page } = defineProps<{ page: SearchResponseDto }>();

const failed = computed(() => page.providers.filter(({ status }) => status === 'failed').length);
const summary = computed(() => {
  const total = page.providers.length;
  const answered = total - failed.value;
  const asked = `${String(answered)} of ${String(total)} ${total === 1 ? 'provider' : 'providers'} answered`;
  return page.stale ? `${asked}, some with older results` : asked;
});

function labelOf(report: ProviderReport): Label {
  if (report.status === 'failed') return { text: 'Failed', tone: 'danger' };
  if (report.status === 'stale') return { text: 'Older results', tone: 'warn' };
  return { text: 'Answered', tone: 'ok' };
}
</script>

<template>
  <details class="reports" :class="{ partial: page.partial }" :open="page.partial">
    <summary>
      <strong v-if="page.partial">Partial results.</strong>
      {{ summary }}
    </summary>
    <ul>
      <li v-for="report in page.providers" :key="report.provider.id">
        <span class="mono">{{ report.provider.id }}</span>
        <StatusTag :label="labelOf(report)" />
        <span class="muted">
          <template v-if="report.error">
            {{ report.error.message }}
            <span class="mono">({{ report.error.code }})</span>
            <template v-if="report.error.retryAfterMs !== null">
              · try again in {{ formatDuration(report.error.retryAfterMs) }}
            </template>
          </template>
          <template v-else>{{ report.releases }} on this page</template>
          <template v-if="report.truncated"> · {{ truncationText(report.truncated) }}</template>
        </span>
      </li>
    </ul>
  </details>
</template>

<style scoped>
.reports {
  font-size: var(--text-sm);
}

.partial {
  padding: var(--space-2) var(--space-3);
  border-left: 2px solid var(--warn);
  background: var(--surface);
}

.partial strong {
  color: var(--warn);
}

summary {
  width: fit-content;
  cursor: pointer;
}

ul {
  display: grid;
  gap: var(--space-1);
  padding-block: var(--space-2) var(--space-1);
}

li {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0 var(--space-3);
}
</style>
