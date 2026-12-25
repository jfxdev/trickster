<script setup lang="ts">
import type { Label } from '../app/labels.js';

defineProps<{ label: Label }>();
</script>

<template>
  <span class="status" :class="label.tone">{{ label.text }}</span>
</template>

<style scoped>
.status {
  white-space: nowrap;
}

/* The word says it all. The dot makes it quick to find. */
.status::before {
  content: '';
  display: inline-block;
  margin-right: 0.45em;
  vertical-align: middle;
  width: 0.45em;
  height: 0.45em;
  border-radius: 50%;
  background: currentcolor;
}

.neutral {
  color: var(--text-muted);
}

.ok {
  color: var(--ok);
}

.warn {
  color: var(--warn);
}

.danger {
  color: var(--danger);
}
</style>
