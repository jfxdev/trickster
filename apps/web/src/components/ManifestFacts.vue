<script setup lang="ts">
import type { Manifest } from '../api/plugins.js';
import { CATEGORIES } from '../app/labels.js';
import StatusTag from './StatusTag.vue';

const { manifest } = defineProps<{ manifest: Manifest }>();
const categories = CATEGORIES.filter(({ value }) => manifest.categories.includes(value))
  .map(({ text }) => text)
  .join(', ');
</script>

<template>
  <dl class="facts">
    <dt>Plugin</dt>
    <dd class="mono wrap">{{ manifest.id }} {{ manifest.version }}</dd>
    <dt>Needs SDK</dt>
    <dd>
      <span class="mono">{{ manifest.sdk }}</span>
      <!-- The server shows no plugin that does not fit. It answers with an error instead. -->
      <StatusTag class="fit" :label="{ text: 'Fits this server', tone: 'ok' }" />
    </dd>
    <dt>Finds</dt>
    <dd>{{ categories }}</dd>
    <dt>Declares hosts</dt>
    <dd class="mono wrap">{{ manifest.allowedHosts.join(', ') }}</dd>
    <dt>Uses</dt>
    <dd>{{ manifest.transports.join(', ') }}</dd>
    <dt>Maintainers</dt>
    <dd class="wrap">
      <bdi v-for="{ name, contact } in manifest.maintainers" :key="name" class="maintainer">
        {{ contact ? `${name} (${contact})` : name }}
      </bdi>
      <span class="muted">As stated by the plugin</span>
    </dd>
    <template v-if="manifest.deprecation">
      <dt>Deprecated</dt>
      <dd class="wrap">
        Since {{ manifest.deprecation.since }}. <bdi>{{ manifest.deprecation.message }}</bdi>
        <template v-if="manifest.deprecation.removalDate">
          Support ends on {{ manifest.deprecation.removalDate }}.
        </template>
        <template v-if="manifest.deprecation.replacementId">
          Replaced by <span class="mono">{{ manifest.deprecation.replacementId }}</span>.
        </template>
      </dd>
    </template>
    <slot />
  </dl>
</template>

<style scoped>
.facts {
  font-size: var(--text-sm);
}

.fit {
  margin-left: var(--space-2);
}

.maintainer {
  display: block;
}
</style>
