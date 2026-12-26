<script setup lang="ts">
import { computed } from 'vue';
import type { Plugin, Version } from '../api/plugins.js';
import { formatBytes, formatTime, UNKNOWN } from '../app/format.js';
import {
  isUsed,
  limitationsText,
  originOf,
  RESTART_TEXT,
  rolesOf,
  stateOf,
} from '../plugins/lifecycle.js';
import * as operations from '../plugins/operations.js';
import type { Operation } from '../plugins/operations.js';
import NoticeBox from './NoticeBox.vue';
import StatusTag from './StatusTag.vue';

const { plugin, readOnly } = defineProps<{ plugin: Plugin; readOnly?: boolean }>();
const emit = defineEmits<{ ask: [Operation]; update: [] }>();

const state = computed(() => stateOf(plugin));
const previous = computed(() =>
  plugin.versions.find(({ version }) => version === plugin.previousVersion),
);
const integrityOf = ({ source }: Version): string | undefined =>
  source.type === 'npm'
    ? source.integrity
    : source.type === 'github'
      ? `sha256:${source.assetSha256}`
      : undefined;
</script>

<template>
  <section class="section" aria-label="State">
    <dl class="facts">
      <dt>State</dt>
      <dd>
        <StatusTag :label="state" />
        <p class="muted">{{ state.meaning }}</p>
        <p v-if="plugin.activeCalls > 0">Calls still running: {{ plugin.activeCalls }}</p>
      </dd>
      <dt>Loaded version</dt>
      <dd class="mono">{{ plugin.activeVersion ?? UNKNOWN }}</dd>
      <dt>Chosen version</dt>
      <dd class="mono">{{ plugin.desiredVersion }}</dd>
      <dt>Previous version</dt>
      <dd class="mono">{{ plugin.previousVersion ?? UNKNOWN }}</dd>
      <dt>After a restart</dt>
      <dd>{{ plugin.enabled ? `Enabled: ${plugin.desiredVersion} runs` : 'Disabled' }}</dd>
    </dl>
    <NoticeBox v-if="plugin.pendingActivation" tone="warn" title="Restart required">
      {{ RESTART_TEXT }}
    </NoticeBox>
    <div v-if="!readOnly" class="actions">
      <button
        v-if="plugin.enabled"
        type="button"
        class="button"
        @click="emit('ask', operations.disable(plugin))"
      >
        Disable
      </button>
      <button
        v-else
        type="button"
        class="button strong"
        @click="emit('ask', operations.enable(plugin))"
      >
        Enable
      </button>
      <button type="button" class="button" @click="emit('update')">Get another version</button>
      <button
        v-if="plugin.previousVersion"
        type="button"
        class="button"
        :disabled="!previous?.compatible"
        @click="emit('ask', operations.rollBack(plugin, plugin.previousVersion))"
      >
        Roll back to {{ plugin.previousVersion }}
      </button>
      <button type="button" class="button" @click="emit('ask', operations.remove(plugin))">
        Remove
      </button>
    </div>
  </section>

  <section
    v-for="version in plugin.versions"
    :key="version.version"
    class="section"
    :aria-label="`Version ${version.version}`"
  >
    <h2>
      <span class="mono">{{ version.version }}</span>
      <span class="muted role">{{ rolesOf(plugin, version) }}</span>
    </h2>
    <dl class="facts">
      <dt>Origin</dt>
      <dd class="wrap">{{ originOf(version.source) }}</dd>
      <dt>Publisher</dt>
      <dd>Not verified. {{ limitationsText(version.publisher.limitations) }}</dd>
      <dt>Needs SDK</dt>
      <dd>
        <span class="mono">{{ version.sdk }}</span>
        <StatusTag
          class="fit"
          :label="
            version.compatible
              ? { text: 'Fits this server', tone: 'ok' }
              : { text: 'Does not fit this server', tone: 'danger' }
          "
        />
      </dd>
      <dt>Installed</dt>
      <dd>{{ formatTime(version.installedAt) }}, {{ formatBytes(version.sizeBytes) }}</dd>
      <template v-if="integrityOf(version)">
        <dt>Archive digest</dt>
        <dd class="mono wrap">{{ integrityOf(version) }}</dd>
      </template>
      <dt>Integrity</dt>
      <dd>
        {{
          version.integrity.published === 'verified'
            ? 'Verified with the digest that the source publishes'
            : limitationsText(version.integrity.limitations)
        }}
      </dd>
      <dt>Code SHA-256</dt>
      <dd class="mono wrap">{{ version.artifactSha256 }}</dd>
      <dt>Manifest SHA-256</dt>
      <dd class="mono wrap">{{ version.manifestSha256 }}</dd>
    </dl>
    <div v-if="!readOnly && plugin.desiredVersion !== version.version" class="actions">
      <button
        type="button"
        class="button"
        :disabled="!version.compatible"
        @click="emit('ask', operations.update(plugin, version))"
      >
        Use {{ version.version }}
      </button>
      <button
        v-if="!isUsed(plugin, version)"
        type="button"
        class="button"
        @click="emit('ask', operations.removeOne(plugin, version))"
      >
        Remove {{ version.version }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.facts {
  font-size: var(--text-sm);
}

.notice,
.actions {
  margin-top: var(--space-3);
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.role,
.fit {
  margin-left: var(--space-2);
  font-weight: 400;
}
</style>
