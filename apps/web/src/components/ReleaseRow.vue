<script setup lang="ts">
import type { ReleaseDto } from '@trickstarr/server/contract';
import { computed } from 'vue';
import { formatBytes, formatCount } from '../app/format.js';
import { identityLabel, summaryOf } from '../discovery/release.js';
import StatusTag from './StatusTag.vue';

const { release } = defineProps<{ release: ReleaseDto }>();
defineEmits<{ open: [] }>();

const summary = computed(() => summaryOf(release).join(' · '));
const others = computed(() => release.alternatives.length);
</script>

<template>
  <button type="button" class="row" @click="$emit('open')">
    <span class="score mono">
      <span class="sr-only">Relevance </span>{{ Math.round(release.relevance.score) }}
    </span>
    <span class="main">
      <bdi class="name wrap">{{ release.metadata.name }}</bdi>
      <span class="meta">
        <span v-if="summary" class="wrap">{{ summary }}</span>
        <span class="mono">{{ release.provider.id }}</span>
        <span v-if="others > 0">+{{ others }} {{ others === 1 ? 'source' : 'sources' }}</span>
        <StatusTag v-if="release.stale" :label="{ text: 'Older result', tone: 'warn' }" />
      </span>
    </span>
    <span class="data"><StatusTag :label="identityLabel(release.identity)" /></span>
    <span class="data number">
      {{ formatCount(release.seeders) }}
      <span class="unit">{{ release.seeders === 1 ? 'seeder' : 'seeders' }}</span>
    </span>
    <span class="data number">
      <span class="sr-only">Size </span>{{ formatBytes(release.sizeBytes) }}
    </span>
  </button>
</template>

<style scoped>
.row {
  display: grid;
  grid-template-columns: 2.25rem minmax(0, 1fr) 5.5rem 6.5rem 5rem;
  align-items: baseline;
  gap: 0 var(--space-3);
  width: 100%;
  padding: var(--space-2);
  border: 0;
  background: none;
  text-align: left;
  cursor: pointer;
}

.row:hover {
  background: var(--surface-hover);
}

.row:focus-visible {
  outline-offset: -2px;
}

.score {
  color: var(--text-muted);
  font-size: var(--text-xs);
  text-align: right;
}

.main {
  display: grid;
}

.name {
  font-weight: 600;
}

.meta {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0 var(--space-3);
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.data {
  font-size: var(--text-sm);
  white-space: nowrap;
}

.number {
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.unit {
  color: var(--text-muted);
}

@media (width < 44rem) {
  .row {
    grid-template-columns: 2.25rem auto auto minmax(0, 1fr);
    padding-inline: 0;
  }

  .main {
    grid-column: 2 / -1;
  }

  .data {
    text-align: left;
    font-size: var(--text-xs);
  }

  .data:nth-child(3) {
    grid-column: 2;
  }
}
</style>
