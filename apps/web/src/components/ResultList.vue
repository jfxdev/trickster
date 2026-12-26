<script setup lang="ts">
import type { ReleaseDto } from '@trickstarr/server/contract';
import { useTemplateRef } from 'vue';
import { useShortcuts } from '../app/shortcuts.js';
import ReleaseRow from './ReleaseRow.vue';

defineProps<{ items: readonly ReleaseDto[] }>();
defineEmits<{ open: [release: ReleaseDto] }>();
const list = useTemplateRef('list');

function move(step: 1 | -1): void {
  const rows = [...(list.value?.querySelectorAll('button') ?? [])];
  const at = rows.findIndex((row) => row === document.activeElement);
  const next = at === -1 ? 0 : Math.min(rows.length - 1, Math.max(0, at + step));
  rows[next]?.focus();
}
useShortcuts({
  j: () => {
    move(1);
  },
  k: () => {
    move(-1);
  },
});
</script>

<template>
  <ol ref="list" aria-label="Results">
    <li v-for="release in items" :key="release.guid">
      <ReleaseRow :release="release" @open="$emit('open', release)" />
    </li>
  </ol>
</template>

<style scoped>
li {
  border-top: 1px solid var(--border);
}

li:last-child {
  border-bottom: 1px solid var(--border);
}
</style>
