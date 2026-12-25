<script setup lang="ts">
import { computed, watch } from 'vue';
import { RouterView, useRoute, useRouter } from 'vue-router';
import { rememberDestination } from './app/destination.js';
import { sessionStatus } from './app/session.js';
import AppShell from './components/AppShell.vue';
import { SIGN_IN } from './router.js';

const route = useRoute();
const router = useRouter();
const isPublic = computed(() => route.meta.isPublic === true);

// The session can end at any time: signed out here or in another tab, expired, or the server restarted.
watch(sessionStatus, (now, before) => {
  if (now !== 'signed-out' || before !== 'signed-in') return;
  rememberDestination(route.fullPath);
  void router.replace(SIGN_IN);
});
</script>

<template>
  <RouterView v-if="isPublic" />
  <AppShell v-else-if="route.matched.length > 0 && sessionStatus === 'signed-in'">
    <RouterView />
  </AppShell>
</template>
