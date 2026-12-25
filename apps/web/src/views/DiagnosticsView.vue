<script setup lang="ts">
import EmptyState from '../components/EmptyState.vue';
</script>

<template>
  <div class="page-head"><h1>Diagnostics</h1></div>
  <EmptyState title="Nothing to see here. Yet.">
    Test searches, recent errors and resetting a provider are not available, because the server has
    no operation for them yet. Until then, the providers show how their sources behave.
    <template #actions>
      <RouterLink class="button" to="/providers">See the providers</RouterLink>
    </template>
  </EmptyState>
</template>
