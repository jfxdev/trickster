<script setup lang="ts">
defineProps<{ title: string }>();
</script>

<template>
  <div class="empty">
    <p class="title">{{ title }}</p>
    <div class="muted text"><slot /></div>
    <div v-if="$slots.actions"><slot name="actions" /></div>
  </div>
</template>

<style scoped>
.empty {
  display: grid;
  justify-items: center;
  gap: var(--space-2);
  padding: var(--space-12) var(--space-4);
  text-align: center;
}

.title {
  font-size: var(--text-lg);
  font-weight: 600;
}
</style>
