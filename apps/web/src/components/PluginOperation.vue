<script setup lang="ts">
import { ref, shallowRef } from 'vue';
import type { ApiError } from '../api/client.js';
import type { Plugins } from '../api/plugins.js';
import { asApiError } from '../app/load.js';
import { pluginErrorTitle } from '../plugins/errors.js';
import { originOf } from '../plugins/lifecycle.js';
import type { Operation } from '../plugins/operations.js';
import ErrorNotice from './ErrorNotice.vue';
import ModalDialog from './ModalDialog.vue';

const { operation } = defineProps<{ operation: Operation }>();
const emit = defineEmits<{ close: []; done: [Plugins] }>();

const isBusy = ref(false);
const approved = ref(false);
const error = shallowRef<ApiError>();

async function confirm(): Promise<void> {
  isBusy.value = true;
  error.value = undefined;
  try {
    emit('done', await operation.run());
  } catch (reason) {
    error.value = asApiError(reason);
  }
  isBusy.value = false;
}
</script>

<template>
  <ModalDialog :title="operation.title" :locked="isBusy" @close="emit('close')">
    <div class="effects">
      <p v-for="effect in operation.effects" :key="effect">{{ effect }}</p>
    </div>
    <template v-if="operation.approve">
      <dl class="facts">
        <dt>Origin</dt>
        <dd class="wrap">{{ originOf(operation.approve.source) }}</dd>
        <dt>Publisher</dt>
        <dd>Not verified</dd>
        <dt>Code SHA-256</dt>
        <dd class="mono wrap">{{ operation.approve.artifactSha256 }}</dd>
        <dt>Manifest SHA-256</dt>
        <dd class="mono wrap">{{ operation.approve.manifestSha256 }}</dd>
      </dl>
      <label class="check">
        <input v-model="approved" type="checkbox" />
        I trust the code with these digests
      </label>
    </template>
    <ErrorNotice v-if="error" :error="error" :title="pluginErrorTitle(error.code)" />
    <template #actions>
      <button type="button" class="button" :disabled="isBusy" @click="emit('close')">Cancel</button>
      <button
        type="button"
        class="button strong"
        :disabled="isBusy || (operation.approve !== undefined && !approved)"
        @click="confirm"
      >
        {{ isBusy ? 'Working…' : operation.action }}
      </button>
    </template>
  </ModalDialog>
</template>

<style scoped>
.effects {
  display: grid;
  gap: var(--space-2);
}

.facts {
  font-size: var(--text-sm);
}

.check {
  font-weight: 600;
}
</style>
