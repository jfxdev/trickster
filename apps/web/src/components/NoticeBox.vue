<script setup lang="ts">
import type { Tone } from '../app/labels.js';

const { tone = 'neutral', title } = defineProps<{ tone?: Tone; title: string }>();
</script>

<template>
  <div class="notice" :class="tone" :role="tone === 'danger' ? 'alert' : 'status'">
    <strong>{{ title }}</strong>
    <div v-if="$slots.default" class="body"><slot /></div>
    <div v-if="$slots.actions" class="actions"><slot name="actions" /></div>
  </div>
</template>

<style scoped>
.notice {
  display: grid;
  gap: var(--space-1);
  padding: var(--space-2) var(--space-3);
  border-left: 2px solid var(--mark);
  background: var(--surface);

  --mark: var(--border-strong);
}

strong {
  color: var(--mark-text, inherit);
}

.ok {
  --mark: var(--ok);
}

.warn {
  --mark: var(--warn);
}

.danger {
  --mark: var(--danger);
  --mark-text: var(--danger);
}

.body {
  font-size: var(--text-sm);
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-top: var(--space-1);
}
</style>
