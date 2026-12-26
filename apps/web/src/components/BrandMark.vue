<script setup lang="ts">
import { VenetianMask } from '@lucide/vue';

const { size = 20 } = defineProps<{ size?: number }>();
</script>

<template>
  <span class="brand">
    <VenetianMask :size="size" :stroke-width="1.75" aria-hidden="true" />
    <span class="wordmark" :style="{ fontSize: `${size * 0.8}px` }">trickstarr.</span>
  </span>
</template>

<style scoped>
.brand {
  display: inline-flex;
  align-items: center;
  gap: 0.5em;
}

.wordmark {
  font-weight: 600;
  letter-spacing: -0.03em;
  line-height: 1;
}
</style>
