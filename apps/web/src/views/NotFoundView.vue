<script setup lang="ts">
import EmptyState from '../components/EmptyState.vue';
</script>

<template>
  <h1 class="sr-only">Page not found</h1>
  <EmptyState title="Now you see it, now you don’t.">
    There is no page at this address.
    <template #actions><RouterLink class="button" to="/">Discover something</RouterLink></template>
  </EmptyState>
</template>
