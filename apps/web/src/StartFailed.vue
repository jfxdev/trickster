<script setup lang="ts">
import type { ApiError } from './api/client.js';
import BrandMark from './components/BrandMark.vue';
import ErrorNotice from './components/ErrorNotice.vue';

defineProps<{ error: ApiError }>();
const reload = (): void => {
  location.reload();
};
</script>

<template>
  <main>
    <h1><BrandMark :size="28" /></h1>
    <ErrorNotice :error="error">
      <button type="button" class="button" @click="reload">Try again</button>
    </ErrorNotice>
  </main>
</template>

<style scoped>
main {
  display: grid;
  gap: var(--space-4);
  width: min(28rem, 100% - 2rem);
  margin: 0 auto;
  padding-top: clamp(2rem, 22vh, 14rem);
}
</style>
