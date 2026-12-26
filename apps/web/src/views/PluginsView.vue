<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { fetchStatus } from '../api/endpoints.js';
import { fetchPlugins, type Plugin, type Plugins } from '../api/plugins.js';
import { useLoad } from '../app/load.js';
import EmptyState from '../components/EmptyState.vue';
import ErrorNotice from '../components/ErrorNotice.vue';
import NoticeBox from '../components/NoticeBox.vue';
import PluginDetails from '../components/PluginDetails.vue';
import PluginInstall from '../components/PluginInstall.vue';
import PluginRecovery from '../components/PluginRecovery.vue';
import PluginOperation from '../components/PluginOperation.vue';
import SidePanel from '../components/SidePanel.vue';
import StatusTag from '../components/StatusTag.vue';
import { pluginErrorTitle } from '../plugins/errors.js';
import { originOf, RESTART_TEXT, stateOf } from '../plugins/lifecycle.js';
import type { Operation } from '../plugins/operations.js';

const { data, error, isLoading, reload, adopt } = useLoad(fetchPlugins);
const { data: status, error: statusError, reload: reloadStatus } = useLoad(fetchStatus);

function refresh(): void {
  void reload();
  void reloadStatus();
}

// Draining ends by itself, within seconds. Everything else changes only when somebody does something.
const POLL_MS = 1000;
let timer: ReturnType<typeof setTimeout> | undefined;
watch([data, error], ([now]) => {
  clearTimeout(timer);
  const all = [...(now?.plugins ?? []), ...(now?.removed ?? [])];
  if (all.some(({ state }) => state === 'draining'))
    timer = setTimeout(() => void reload(), POLL_MS);
});
onScopeDispose(() => {
  clearTimeout(timer);
});

const chosenId = ref<string>();
const isPanelOpen = ref(false);
const chosen = computed(() => data.value?.plugins.find(({ id }) => id === chosenId.value));
const operation = shallowRef<Operation>();
/** What to install from: `null` for anything, or the plugin that should get another version. */
const installing = shallowRef<Plugin | null>();
/** What was done last. */
const done = ref<string>();

function open(id: string): void {
  installing.value = undefined;
  done.value = undefined;
  chosenId.value = id;
  isPanelOpen.value = true;
}
function install(plugin: Plugin | null): void {
  done.value = undefined;
  installing.value = plugin;
}
function finish(plugins: Plugins): void {
  adopt(plugins);
  done.value = operation.value?.done;
  operation.value = undefined;
  if (chosen.value === undefined) isPanelOpen.value = false;
}
// Refused because the page was out of date, for example. Shows what is there now.
function dismiss(): void {
  operation.value = undefined;
  void reload();
}

const sourceOf = ({ versions, desiredVersion }: Plugin) =>
  versions.find(({ version }) => version === desiredVersion)?.source;
</script>

<template>
  <div class="page-head">
    <h1>Plugins</h1>
    <div class="actions">
      <button type="button" class="button" :disabled="isLoading" @click="refresh">Refresh</button>
      <button
        v-if="data?.mode === 'managed'"
        type="button"
        class="button strong"
        @click="install(null)"
      >
        Install
      </button>
    </div>
  </div>
  <div class="notices">
    <NoticeBox v-if="done && !isPanelOpen" tone="ok" :title="done" />
    <NoticeBox v-if="data?.restartRequired" tone="warn" title="Restart required">
      What runs differs from what is chosen. {{ RESTART_TEXT }}
    </NoticeBox>
    <NoticeBox
      v-if="data?.reconciliationError"
      tone="warn"
      title="Declaration could not be applied"
    >
      The server is using the last committed plugin set. Check the declaration and server logs ({{
        data.reconciliationError
      }}).
    </NoticeBox>
    <NoticeBox v-if="data?.mode === 'declarative'" title="Declarative mode">
      Edit the plugin declaration and restart the server to apply changes.
    </NoticeBox>
    <ErrorNotice v-if="error" :error="error" :title="pluginErrorTitle(error.code)" />
    <ErrorNotice
      v-else-if="statusError"
      :error="statusError"
      title="Plugin recovery is unavailable"
    />
  </div>
  <template v-if="data">
    <EmptyState v-if="data.mode === 'manual'" title="You hold the cards.">
      Plugins come from the configuration file, not from the plugin store. The
      <RouterLink to="/providers">providers</RouterLink> show what was loaded.
    </EmptyState>
    <EmptyState
      v-else-if="data.plugins.length === 0 && data.removed.length === 0"
      title="Nothing up here yet."
    >
      <template v-if="data.mode === 'declarative'">No plugins are declared.</template>
      <template v-else>
        No plugin is installed. Trickstarr comes without any, and has no catalog. You choose one
        from npm, a GitHub release or a file.
      </template>
    </EmptyState>
    <ul v-if="data.plugins.length > 0" class="list" aria-label="Installed plugins">
      <li v-for="plugin in data.plugins" :key="plugin.id">
        <button type="button" class="row" @click="open(plugin.id)">
          <span class="name mono wrap">{{ plugin.id }}</span>
          <span class="origin muted wrap">
            {{ originOf(sourceOf(plugin) ?? { type: 'local' }) }}
          </span>
          <span class="versions mono">
            <template v-if="plugin.activeVersion && plugin.activeVersion !== plugin.desiredVersion">
              <span class="sr-only">Loaded is </span>{{ plugin.activeVersion }}
              <span aria-hidden="true">→</span><span class="sr-only">, chosen is </span>
            </template>
            {{ plugin.desiredVersion }}
          </span>
          <span class="state"><StatusTag :label="stateOf(plugin)" /></span>
        </button>
      </li>
    </ul>
    <section v-if="data.removed.length > 0" class="section">
      <h2>Removed, but loaded until the restart</h2>
      <ul>
        <li v-for="plugin in data.removed" :key="plugin.id" class="mono">
          {{ plugin.id }} {{ plugin.version }} <StatusTag :label="stateOf(plugin)" />
        </li>
      </ul>
    </section>
  </template>
  <p v-else-if="!error" class="muted">Asking the server…</p>
  <PluginRecovery v-if="status" :status="status" @restored="reload" />
  <p class="section muted text">
    Installed plugins run as trusted code inside the Trickstarr process and are not sandboxed.
    Install only code that you trust, for sources that you may use.
  </p>

  <SidePanel v-model:visible="isPanelOpen" :title="chosenId ?? ''">
    <NoticeBox v-if="done" tone="ok" :title="done" />
    <PluginDetails
      v-if="chosen"
      :plugin="chosen"
      :read-only="data?.mode === 'declarative'"
      @ask="operation = $event"
      @update="install(chosen)"
    />
  </SidePanel>
  <PluginOperation
    v-if="operation"
    :key="operation.title"
    :operation="operation"
    @close="dismiss"
    @done="finish"
  />
  <PluginInstall
    v-if="installing !== undefined"
    :source="installing ? sourceOf(installing) : undefined"
    @close="installing = undefined"
    @installed="adopt"
    @open="open"
  />
</template>

<style scoped>
.actions {
  display: flex;
  gap: var(--space-2);
}

.notices {
  display: grid;
  gap: var(--space-2);
  margin-bottom: var(--space-4);
}

.notices:empty {
  display: none;
}

.list > li {
  border-top: 1px solid var(--border);
}

.list {
  margin-bottom: var(--space-4);
}

.row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.5fr) 9rem 12.5rem;
  align-items: baseline;
  gap: 0 var(--space-3);
  width: 100%;
  min-height: 2.75rem;
  padding: var(--space-2);
  border: 0;
  background: none;
  text-align: left;
  cursor: pointer;
}

.row:hover {
  background: var(--surface-hover);
}

.row:focus-visible {
  outline-offset: -2px;
}

.name {
  font-weight: 600;
}

.origin,
.versions,
.state {
  font-size: var(--text-sm);
}

@media (width < 44rem) {
  .row {
    grid-template-columns: minmax(0, 1fr) auto;
    padding-inline: 0;
  }

  .origin {
    grid-row: 2;
    grid-column: 1 / -1;
  }

  .versions {
    grid-row: 3;
  }

  .state {
    grid-area: 1 / 2;
  }
}
</style>
