<script setup lang="ts">
import type { ApiError } from '../api/client.js';
import { formatDuration } from '../app/format.js';
import { errorTitle } from '../app/labels.js';
import NoticeBox from './NoticeBox.vue';

const { error, title } = defineProps<{ error: ApiError; title?: string | undefined }>();
</script>

<template>
  <NoticeBox tone="danger" :title="title ?? errorTitle(error.code)">
    <p>{{ error.message }}.</p>
    <ul v-if="error.details.length > 0">
      <li v-for="detail in error.details" :key="detail" class="mono wrap">{{ detail }}</li>
    </ul>
    <p v-if="error.provider">
      Provider: <span class="mono">{{ error.provider }}</span>
    </p>
    <p v-if="error.retryAfterMs !== undefined">
      Try again in {{ formatDuration(error.retryAfterMs) }}.
    </p>
    <p class="muted wrap">
      <span class="mono">{{ error.code }}</span>
      <template v-if="error.requestId"> · request {{ error.requestId }}</template>
    </p>
    <template v-if="$slots.default" #actions><slot /></template>
  </NoticeBox>
</template>
