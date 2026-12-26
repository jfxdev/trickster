<script setup lang="ts">
import { fetchPlugins, type Plugin } from '../api/endpoints.js';
import { formatBytes, formatTime } from '../app/format.js';
import { useLoad } from '../app/load.js';
import type { Label } from '../app/labels.js';
import EmptyState from '../components/EmptyState.vue';
import ErrorNotice from '../components/ErrorNotice.vue';
import NoticeBox from '../components/NoticeBox.vue';
import StatusTag from '../components/StatusTag.vue';

const { data, error, isLoading, reload } = useLoad(fetchPlugins);
type Version = Plugin['versions'][number];

/** Whether it serves, which can end before the restart. See ADR 022. */
const LABELS: Readonly<Record<Plugin['state'], Label>> = {
  active: { text: 'Running', tone: 'ok' },
  disabled: { text: 'Disabled', tone: 'neutral' },
  draining: { text: 'Draining', tone: 'warn' },
  stopped: { text: 'Stopped, still loaded', tone: 'warn' },
  'activation-pending': { text: 'Starts with a restart', tone: 'warn' },
  'version-pending': { text: 'Changes with a restart', tone: 'warn' },
};

function rolesOf(plugin: Plugin, { version }: Version): string {
  const roles = [
    ...(plugin.activeVersion === version ? ['loaded'] : []),
    ...(plugin.desiredVersion === version ? ['chosen'] : []),
    ...(plugin.previousVersion === version ? ['previous'] : []),
  ];
  return roles.join(', ');
}

function originOf({ source }: Version): string {
  switch (source.type) {
    case 'npm':
      return `${source.package}@${source.version} from ${source.registry}`;
    case 'github':
      return `${source.asset} of ${source.repository} ${source.tag}`;
    case 'local':
      return 'Local package';
  }
}
</script>

<template>
  <div class="page-head">
    <h1>Plugins</h1>
    <button type="button" class="button" :disabled="isLoading" @click="reload">Refresh</button>
  </div>
  <div class="notices">
    <NoticeBox title="Read-only for now">
      Installing, updating, enabling and removing plugins is not available here yet. The server's
      administrative API can do it.
    </NoticeBox>
    <NoticeBox v-if="data?.restartRequired" tone="warn" title="Restart required">
      What is loaded differs from what is chosen. That ends when Trickster starts again.
    </NoticeBox>
  </div>
  <ErrorNotice v-if="error" :error="error" />
  <template v-else-if="data">
    <EmptyState v-if="data.mode === 'manual'" title="You hold the cards.">
      Plugins come from the configuration file, not from the plugin store. The
      <RouterLink to="/providers">providers</RouterLink> show what was loaded.
    </EmptyState>
    <EmptyState v-else-if="data.plugins.length === 0" title="Nothing in the store.">
      No plugin is installed.
    </EmptyState>
    <article v-for="plugin in data.plugins" :key="plugin.id" class="section">
      <header>
        <h2 class="mono">{{ plugin.id }}</h2>
        <StatusTag :label="LABELS[plugin.state]" />
      </header>
      <div v-for="version in plugin.versions" :key="version.version" class="version">
        <h3>
          <span class="mono">{{ version.version }}</span>
          <span class="muted">{{ rolesOf(plugin, version) }}</span>
          <StatusTag
            v-if="!version.compatible"
            :label="{ text: 'Does not fit this server', tone: 'danger' }"
          />
        </h3>
        <dl class="facts">
          <dt>Origin</dt>
          <dd class="wrap">{{ originOf(version) }}</dd>
          <dt>Installed</dt>
          <dd>{{ formatTime(version.installedAt) }}, {{ formatBytes(version.sizeBytes) }}</dd>
          <dt>Needs SDK</dt>
          <dd class="mono">{{ version.sdk }}</dd>
          <dt>Code SHA-256</dt>
          <dd class="mono wrap">{{ version.artifactSha256 }}</dd>
          <dt>Manifest SHA-256</dt>
          <dd class="mono wrap">{{ version.manifestSha256 }}</dd>
        </dl>
      </div>
    </article>
    <section v-if="data.removed.length > 0" class="section">
      <h2>Removed, but loaded until the restart</h2>
      <ul>
        <li v-for="plugin in data.removed" :key="plugin.id" class="mono">
          {{ plugin.id }} {{ plugin.version }} <StatusTag :label="LABELS[plugin.state]" />
        </li>
      </ul>
    </section>
  </template>
  <p v-else class="muted">Asking the server…</p>
  <p class="section muted text">
    A plugin runs inside the server and is not sandboxed. Install only code that you trust, for
    sources that you may use.
  </p>
</template>

<style scoped>
.notices {
  display: grid;
  gap: var(--space-2);
  margin-bottom: var(--space-4);
}

header,
h3 {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0 var(--space-3);
}

h3 {
  margin-bottom: var(--space-1);
  font-size: var(--text-sm);
  font-weight: 400;
}

.version {
  padding-top: var(--space-3);
  font-size: var(--text-sm);
}
</style>
