<script setup lang="ts">
import type { PluginPreflightDto, ServiceStatusDto } from '@trickstarr/server/contract';
import { ref, shallowRef } from 'vue';
import type { ApiError } from '../api/client.js';
import {
  migratePlugins,
  PLUGIN_BACKUP_URL,
  preflightPlugins,
  restorePlugins,
} from '../api/endpoints.js';
import { asApiError } from '../app/load.js';
import ErrorNotice from './ErrorNotice.vue';
import NoticeBox from './NoticeBox.vue';

defineProps<{ status: ServiceStatusDto }>();
const emit = defineEmits<{ restored: [] }>();

const backup = shallowRef<File>();
const trusted = ref(false);
const busy = ref(false);
const restored = ref(false);
const versions = shallowRef<PluginPreflightDto>();
const error = shallowRef<ApiError>();

function choose(event: Event): void {
  backup.value = (event.target as HTMLInputElement).files?.[0];
  trusted.value = false;
}

async function perform(work: () => Promise<void>): Promise<void> {
  busy.value = true;
  error.value = undefined;
  versions.value = undefined;
  restored.value = false;
  try {
    await work();
  } catch (reason) {
    error.value = asApiError(reason);
  } finally {
    busy.value = false;
  }
}

function check(): Promise<void> {
  return perform(async () => {
    versions.value = await preflightPlugins();
  });
}

function migrate(): Promise<void> {
  return perform(async () => {
    await migratePlugins();
    versions.value = await preflightPlugins();
  });
}

async function restore(event: SubmitEvent): Promise<void> {
  const file = backup.value;
  if (file === undefined || !trusted.value || busy.value) return;
  const form = event.currentTarget as HTMLFormElement;
  await perform(async () => {
    await restorePlugins(file);
    restored.value = true;
    backup.value = undefined;
    trusted.value = false;
    form.reset();
    emit('restored');
  });
}
</script>

<template>
  <section class="section recovery" aria-labelledby="recovery-heading">
    <h2 id="recovery-heading">Plugin recovery</h2>
    <NoticeBox v-if="status.safeMode" tone="warn" title="Safe mode is on">
      External providers are inactive. Turn off safe mode and restart to load enabled plugins.
    </NoticeBox>
    <div class="actions">
      <button type="button" class="button" :disabled="busy" @click="check">
        Check next startup
      </button>
      <a
        v-if="status.safeMode && status.pluginMode !== 'manual'"
        class="button"
        :href="PLUGIN_BACKUP_URL"
        download
      >
        Download backup
      </a>
    </div>
    <NoticeBox v-if="versions" tone="ok" title="Preflight passed">
      Config schema {{ versions.configVersion }}, lockfile schema {{ versions.lockfileVersion }},
      backup format {{ versions.backupVersion }}. Plugin code is checked at normal startup.
    </NoticeBox>
    <button
      v-if="status.safeMode && versions?.migrationAvailable"
      type="button"
      class="button"
      :disabled="busy"
      @click="migrate"
    >
      Migrate lockfile to v2
    </button>
    <p v-if="status.safeMode && status.pluginMode === 'declarative'" class="muted">
      The backup must match the mounted plugin declaration.
    </p>
    <form
      v-if="status.safeMode && status.pluginMode !== 'manual'"
      class="restore"
      @submit.prevent="restore"
    >
      <p class="muted">
        Restoring replaces the installed plugin state. Download a backup first if possible.
      </p>
      <label>
        <span>Backup file</span>
        <input
          type="file"
          accept=".backup,application/octet-stream"
          :disabled="busy"
          @change="choose"
        />
      </label>
      <label>
        <input v-model="trusted" type="checkbox" :disabled="!backup || busy" />
        I trust the source of this backup and approve running its enabled plugins after restart.
      </label>
      <button type="submit" class="button strong" :disabled="!backup || !trusted || busy">
        Restore backup
      </button>
    </form>
    <NoticeBox v-if="restored" tone="ok" title="Backup restored">
      Plugin state was replaced. Run the startup check before leaving safe mode.
    </NoticeBox>
    <ErrorNotice v-if="error" :error="error" title="Plugin recovery failed" />
  </section>
</template>

<style scoped>
.recovery,
.restore {
  display: grid;
  gap: var(--space-3);
  justify-items: start;
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.restore label > span {
  display: block;
}
</style>
