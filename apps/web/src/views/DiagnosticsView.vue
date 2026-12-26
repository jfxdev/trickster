<script setup lang="ts">
import type {
  DiagnosticRequestDto,
  DiagnosticResultDto,
  DiagnosticStatusDto,
} from '@trickster/server/contract';
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { ApiError } from '../api/client.js';
import { fetchProviders, inspectProvider, runDiagnostic, type Category } from '../api/endpoints.js';
import { formatDuration } from '../app/format.js';
import { CATEGORIES } from '../app/labels.js';
import { asApiError, useLoad } from '../app/load.js';
import ErrorNotice from '../components/ErrorNotice.vue';
import FormField from '../components/FormField.vue';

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
  adopt,
} = useLoad((signal) =>
  id.value === '' ? Promise.resolve(undefined) : inspectProvider(id.value, signal),
);
const notice = shallowRef<string | ApiError>();
const alert = computed(
  () =>
    listError.value ?? error.value ?? (notice.value instanceof ApiError ? notice.value : undefined),
);
const action = shallowRef<AbortController>();
const inactive = computed(() => !!action.value || status.value?.lifecycle !== 'ready');
function reports({
  version,
  lifecycle,
  manifestValid,
  active,
  abandoned,
  circuit,
  metrics,
  errors,
}: DiagnosticStatusDto) {
  const facts = [
    `${version} · ${lifecycle}`,
    manifestValid ? 'Valid and SDK compatible' : 'Invalid or incompatible',
    `Provider calls · ${String(active)} active, ${String(abandoned)} abandoned`,
  ];
  if (circuit) {
    const { state, retryAfterMs, active, queued } = circuit;
    const cooldown = retryAfterMs === null ? '' : ` · cooldown ${formatDuration(retryAfterMs)}`;
    facts.push(
      `Circuit · ${state}${cooldown} · ${String(active)} active, ${String(queued)} queued`,
    );
  }
  return {
    'Provider status': facts,
    'Calls since startup': metrics.map(
      ({ operation, succeeded, count, maxMs }) =>
        `${operation} · ${String(succeeded)} of ${String(count)} succeeded · max ${String(Math.round(maxMs))} ms`,
    ),
    'Recent errors': errors.length
      ? errors.map(
          ({ at, operation, code }) => `${new Date(at).toLocaleString()} · ${operation} · ${code}`,
        )
      : ['No errors.'],
  };
}

const controls = [
  ['health', 'Probe health'],
  ['reset', 'Reset circuit'],
] as const;

function cancel(): void {
  action.value?.abort();
  action.value = undefined;
}

watch(id, () => {
  cancel();
  notice.value = undefined;
  category.value = selected.value?.categories[0] ?? 'movie';
  adopt(undefined);
  void reload();
});
onScopeDispose(cancel);

const resetMessages = {
  reset: 'Reset complete',
  unchanged: 'Already healthy',
  busy: 'Provider busy',
  cooldown: 'Cooling down',
  protected: 'Await source recovery',
  unavailable: 'Reset unavailable',
} as const;

function outcome(result: Exclude<DiagnosticResultDto, { kind: 'failure' }>): string {
  switch (result.kind) {
    case 'health':
      return `Health: ${result.status}.`;
    case 'search':
      return `Test results: ${String(result.count)}.${result.hasMore ? ' More available.' : ''}`;
    case 'reset':
      return `Circuit · ${resetMessages[result.status]}`;
  }
}

async function run(command: DiagnosticRequestDto): Promise<void> {
  const current = new AbortController();
  action.value = current;
  notice.value = undefined;
  try {
    const result = await runDiagnostic(id.value, command, current.signal);
    if (current.signal.aborted) return;
    notice.value =
      result.kind === 'failure'
        ? new ApiError(
            200,
            result.code,
            result.message,
            result.retryAfterMs === null ? {} : { retryAfterMs: result.retryAfterMs },
          )
        : outcome(result);
    await reload();
  } catch (cause) {
    if (!current.signal.aborted) notice.value = asApiError(cause);
  } finally {
    if (action.value === current) action.value = undefined;
  }
}
</script>

<template>
  <div class="page-head">
    <h1>Diagnostics</h1>
    <button
      type="button"
      class="button"
      :disabled="isLoading || !!action"
      @click="id ? reload() : reloadProviders()"
    >
      {{ listError ? 'Retry' : 'Refresh' }}
    </button>
  </div>
  <ErrorNotice v-if="alert" :error="alert" />
  <p v-if="!providers?.length && !listError" class="muted">
    {{ providers ? 'No providers to diagnose' : 'Loading…' }}
  </p>
  <template v-if="providers?.length">
    <div class="field">
      <label for="diagnostic-provider">Provider</label>
      <select id="diagnostic-provider" v-model="id" class="input">
        <option value="" disabled>Select provider</option>
        <option v-for="provider in providers" :key="provider.id" :value="provider.id">
          {{ provider.id }}
        </option>
      </select>
    </div>
    <p v-if="isLoading" role="status">Loading diagnostics…</p>
    <template v-if="status">
      <div class="actions">
        <button
          v-for="[command, label] in controls"
          :key="command"
          type="button"
          class="button"
          :disabled="inactive || (command === 'reset' && !status.circuit)"
          @click="run({ action: command })"
        >
          {{ label }}
        </button>
      </div>
      <form class="section" @submit.prevent="run({ action: 'search', title, category })">
        <h2>Test search</h2>
        <FormField v-model.trim="title" label="Title" />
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
        <button class="button" :disabled="inactive || !title">Run test search</button>
      </form>
      <div aria-live="polite">
        <p v-if="action">
          Running diagnostic… <button type="button" class="button" @click="cancel">Cancel</button>
        </p>
        <p v-else-if="typeof notice === 'string'">{{ notice }}</p>
      </div>
      <section v-for="(rows, heading) in reports(status)" :key="heading" class="section">
        <h2>{{ heading }}</h2>
        <ul>
          <li v-for="(row, index) in rows" :key="index">{{ row }}</li>
        </ul>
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
