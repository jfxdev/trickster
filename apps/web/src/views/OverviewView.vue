<script setup lang="ts">
import { computed } from 'vue';
import { fetchPlugins, fetchProviders, fetchStatus } from '../api/endpoints.js';
import { formatTime } from '../app/format.js';
import { useLoad } from '../app/load.js';
import { providerLabel, type Label } from '../app/labels.js';
import { DOCS_URL } from '../app/links.js';
import ErrorNotice from '../components/ErrorNotice.vue';
import NoticeBox from '../components/NoticeBox.vue';
import StatusTag from '../components/StatusTag.vue';

const status = useLoad(fetchStatus);
const providers = useLoad(fetchProviders);
const plugins = useLoad(fetchPlugins);
const all = [status, providers, plugins];
const isLoading = computed(() => all.some((part) => part.isLoading.value));
const refresh = () => Promise.all(all.map((part) => part.reload()));

const service = computed((): Label =>
  status.data.value?.ready === true
    ? { text: 'Accepting work', tone: 'ok' }
    : { text: 'Stopping', tone: 'warn' },
);
const labelled = computed(() =>
  (providers.data.value ?? []).map((provider) => ({ provider, label: providerLabel(provider) })),
);
const counts = computed(() => {
  const byText = new Map<string, { label: Label; count: number }>();
  for (const { label } of labelled.value) {
    byText.set(label.text, { label, count: (byText.get(label.text)?.count ?? 0) + 1 });
  }
  return [...byText.values()];
});
const attention = computed(() =>
  labelled.value.filter(({ label }) => label.tone === 'warn' || label.tone === 'danger'),
);
</script>

<template>
  <div class="page-head">
    <h1>Overview</h1>
    <button type="button" class="button" :disabled="isLoading" @click="refresh">Refresh</button>
  </div>

  <NoticeBox v-if="plugins.data.value?.restartRequired" tone="warn" title="Restart required">
    What runs differs from what is chosen, until Trickstarr starts again.
    <RouterLink to="/plugins">See the plugins</RouterLink>
  </NoticeBox>

  <section class="section">
    <h2>Service</h2>
    <ErrorNotice v-if="status.error.value" :error="status.error.value" />
    <dl v-else-if="status.data.value" class="facts">
      <dt>State</dt>
      <dd><StatusTag :label="service" /></dd>
      <dt>Running since</dt>
      <dd>{{ formatTime(status.data.value.startedAt) }}</dd>
      <dt>Version</dt>
      <dd class="mono">{{ status.data.value.version }}</dd>
      <dt>Provider SDK</dt>
      <dd class="mono">{{ status.data.value.sdkVersion }}</dd>
      <dt>Plugins</dt>
      <dd>
        {{
          { managed: 'Plugin store', manual: 'Configuration file', declarative: 'Declarative' }[
            status.data.value.pluginMode
          ]
        }}
      </dd>
    </dl>
    <p v-else class="muted">Asking the server…</p>
  </section>

  <section class="section">
    <h2>Providers</h2>
    <ErrorNotice v-if="providers.error.value" :error="providers.error.value" />
    <template v-else-if="providers.data.value">
      <p v-if="labelled.length === 0" class="text">
        None are installed, so there is nobody to ask yet. Trickstarr comes without any.
      </p>
      <ul v-else class="counts">
        <li v-for="{ label, count } in counts" :key="label.text">
          <StatusTag :label="label" /> <strong>{{ count }}</strong>
        </li>
      </ul>
      <ul v-if="attention.length > 0" class="attention">
        <li v-for="{ provider, label } in attention" :key="provider.id">
          <span class="mono">{{ provider.id }}</span> <StatusTag :label="label" />
        </li>
      </ul>
      <p class="muted">A source that fails does not affect the state of the service.</p>
    </template>
    <p v-else class="muted">Asking the server…</p>
  </section>

  <section class="section">
    <h2>API</h2>
    <p class="text">
      <a :href="DOCS_URL" target="_blank" rel="noreferrer">Swagger UI</a> documents the REST API and
      Torznab. Your browser asks for the same password there, with the name
      <span class="mono">admin</span>.
    </p>
  </section>
</template>

<style scoped>
.counts,
.attention {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-6);
}

.attention {
  display: grid;
  margin-block: var(--space-2);
}

.attention li {
  display: flex;
  gap: var(--space-3);
}
</style>
