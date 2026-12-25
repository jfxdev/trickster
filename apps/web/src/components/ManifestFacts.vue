<script setup lang="ts">
import type { Manifest } from '../api/plugins.js';
import { CATEGORIES } from '../app/labels.js';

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
      <span class="mono">{{ manifest.sdk }}</span> <slot name="sdk" />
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
      </dd>
    </template>
    <slot />
  </dl>
</template>

<style scoped>
.facts {
  font-size: var(--text-sm);
}

.maintainer {
  display: block;
}
</style>
