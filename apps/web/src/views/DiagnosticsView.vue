<script setup lang="ts">
import type { DiagnosticRequestDto, DiagnosticResultDto } from '@trickster/server/contract';
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { ApiError } from '../api/client.js';
import { fetchProviders, inspectProvider, runDiagnostic, type Category } from '../api/endpoints.js';
import { formatDuration } from '../app/format.js';
import { CATEGORIES } from '../app/labels.js';
import { asApiError, useLoad } from '../app/load.js';
import EmptyState from '../components/EmptyState.vue';
import ErrorNotice from '../components/ErrorNotice.vue';

const id = ref('');
const title = ref('');
const category = ref<Category>('movie');
const { data: providers, error: listError, reload: reloadProviders } = useLoad(fetchProviders);
const selected = computed(() => providers.value?.find((provider) => provider.id === id.value));
const {
  data: status,
  error,
  isLoading,
  reload,
} = useLoad((signal) =>
  id.value === '' ? Promise.resolve(undefined) : inspectProvider(id.value, signal),
);
const message = ref('');
const problem = shallowRef<ApiError>();
const running = ref(false);
let action: AbortController | undefined;

function cancel(): void {
  action?.abort();
  running.value = false;
}

watch(id, () => {
  cancel();
  message.value = '';
  problem.value = undefined;
  category.value = selected.value?.categories[0] ?? 'movie';
  void reload();
});
onScopeDispose(cancel);

const resetMessages = {
  reset: 'Circuit reset.',
  unchanged: 'The circuit was already healthy.',
  busy: 'The provider is busy. Wait for its calls to finish.',
  cooldown: 'The circuit is still cooling down.',
  protected: 'The source restriction must clear through normal recovery.',
  unavailable: 'Circuit reset is unavailable for this provider.',
} as const;

function outcome(result: Exclude<DiagnosticResultDto, { kind: 'failure' }>): string {
  switch (result.kind) {
    case 'health':
      return `Health probe: ${result.status}.`;
    case 'search':
      return `Results on the test page: ${String(result.count)}.${result.hasMore ? ' The provider has another page.' : ''}`;
    case 'reset':
      return resetMessages[result.status];
  }
}

async function run(command: DiagnosticRequestDto): Promise<void> {
  const current = new AbortController();
  action = current;
  running.value = true;
  message.value = '';
  problem.value = undefined;
  try {
    const result = await runDiagnostic(id.value, command, current.signal);
    if (current.signal.aborted) return;
    if (result.kind === 'failure') {
      problem.value = new ApiError(
        200,
        result.code,
        result.message,
        result.retryAfterMs === null ? {} : { retryAfterMs: result.retryAfterMs },
      );
    } else {
      message.value = outcome(result);
    }
    await reload();
  } catch (cause) {
    if (!current.signal.aborted) problem.value = asApiError(cause);
  } finally {
    if (!current.signal.aborted) running.value = false;
  }
}
</script>

<template>
  <div class="page-head">
    <h1>Diagnostics</h1>
    <button
      v-if="selected"
      type="button"
      class="button"
      :disabled="isLoading || running"
      @click="reload"
    >
      Refresh
    </button>
  </div>
  <ErrorNotice v-if="listError" :error="listError">
    <button type="button" class="button" @click="reloadProviders">Retry</button>
  </ErrorNotice>
  <p v-else-if="providers === undefined" class="muted">Asking the server…</p>
  <EmptyState v-else-if="providers.length === 0" title="No providers to diagnose">
    <template #actions
      ><RouterLink class="button" to="/plugins">Manage plugins</RouterLink></template
    >
  </EmptyState>
  <template v-else>
    <div class="field">
      <label for="diagnostic-provider">Provider</label>
      <select id="diagnostic-provider" v-model="id" class="input">
        <option value="" disabled>Choose a provider</option>
        <option v-for="provider in providers" :key="provider.id" :value="provider.id">
          {{ provider.id }}
        </option>
      </select>
    </div>
    <ErrorNotice v-if="error" :error="error" />
    <p v-if="isLoading" role="status">Reading diagnostics…</p>
    <template v-if="status && selected">
      <section class="section">
        <h2>Provider status</h2>
        <dl class="facts">
          <dt>Version</dt>
          <dd>{{ status.version }}</dd>
          <dt>Lifecycle</dt>
          <dd>{{ status.lifecycle }}</dd>
          <dt>Manifest</dt>
          <dd>
            {{ status.manifestValid ? 'Valid and SDK compatible' : 'Invalid or incompatible' }}
          </dd>
          <dt>Provider calls</dt>
          <dd>{{ status.active }} active, {{ status.abandoned }} abandoned</dd>
          <template v-if="status.circuit">
            <dt>Circuit</dt>
            <dd>
              {{ status.circuit.state
              }}<template v-if="status.circuit.retryAfterMs !== null">
                · cooldown {{ formatDuration(status.circuit.retryAfterMs) }}</template
              >
            </dd>
            <dt>Network</dt>
            <dd>{{ status.circuit.active }} active, {{ status.circuit.queued }} queued</dd>
          </template>
        </dl>
        <div class="actions">
          <button
            type="button"
            class="button"
            :disabled="running || status.lifecycle !== 'ready'"
            @click="run({ action: 'health' })"
          >
            Probe health
          </button>
          <button
            type="button"
            class="button"
            :disabled="running || status.lifecycle !== 'ready' || status.circuit === null"
            @click="run({ action: 'reset' })"
          >
            Reset circuit
          </button>
        </div>
      </section>
      <form class="section" @submit.prevent="run({ action: 'search', title, category })">
        <h2>Test search</h2>
        <div class="field">
          <label for="diagnostic-title">Title</label>
          <input
            id="diagnostic-title"
            v-model.trim="title"
            class="input"
            maxlength="200"
            required
          />
        </div>
        <div class="field">
          <label for="diagnostic-category">Category</label>
          <select id="diagnostic-category" v-model="category" class="input">
            <option
              v-for="item in CATEGORIES.filter(({ value }) => selected?.categories.includes(value))"
              :key="item.value"
              :value="item.value"
            >
              {{ item.text }}
            </option>
          </select>
        </div>
        <button class="button" :disabled="running || status.lifecycle !== 'ready' || !title">
          Run test search
        </button>
      </form>
      <div aria-live="polite">
        <p v-if="running">
          Running diagnostic… <button type="button" class="button" @click="cancel">Cancel</button>
        </p>
        <p v-else-if="message">{{ message }}</p>
      </div>
      <ErrorNotice v-if="problem" :error="problem" />
      <section class="section">
        <h2>Calls since startup</h2>
        <ul>
          <li v-for="item in status.metrics" :key="item.operation">
            {{ item.operation }} · {{ item.succeeded }} of {{ item.count }} succeeded · max
            {{ Math.round(item.maxMs) }} ms
          </li>
        </ul>
        <h2>Recent errors</h2>
        <ul v-if="status.errors.length">
          <li v-for="(item, index) in status.errors" :key="index">
            {{ new Date(item.at).toLocaleString() }} · {{ item.operation }} ·
            <span class="mono">{{ item.code }}</span>
          </li>
        </ul>
        <p v-else class="muted">No errors recorded.</p>
      </section>
    </template>
  </template>
</template>

<style scoped>
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
</style>
