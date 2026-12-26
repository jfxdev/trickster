<script setup lang="ts">
import type { ResolutionDto } from '@trickstarr/server/contract';
import { Copy, Download, ExternalLink } from '@lucide/vue';
import { computed, ref, useId, useTemplateRef } from 'vue';
import { fileName, formatBytes, formatTime, formatValue, UNKNOWN } from '../app/format.js';
import { IDENTITY_TEXT, identityLabel } from '../discovery/release.js';
import StatusTag from './StatusTag.vue';

const { resolution } = defineProps<{ resolution: ResolutionDto }>();
const id = useId();
const field = useTemplateRef('field');
const copied = ref<'yes' | 'by-hand'>();

const artifact = computed(() => resolution.artifact);
/** The server has rewritten the link. This makes sure that nothing else can ever be opened. */
const magnet = computed(() =>
  artifact.value.type === 'magnet' && artifact.value.uri.startsWith('magnet:?')
    ? artifact.value.uri
    : undefined,
);

async function copy(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    copied.value = 'yes';
  } catch {
    // Browsers allow it over TLS or on the same machine only.
    field.value?.select();
    copied.value = 'by-hand';
  }
}

function save(contentBase64: string): void {
  const bytes = Uint8Array.from(atob(contentBase64), (character) => character.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/x-bittorrent' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName(artifact.value.metadata.name, 'torrent');
  link.click();
  URL.revokeObjectURL(url);
}
</script>

<template>
  <div class="result">
    <template v-if="artifact.type === 'magnet'">
      <label :for="id" class="muted">Magnet link</label>
      <textarea :id="id" ref="field" class="input mono" rows="3" readonly :value="artifact.uri" />
      <div class="actions">
        <button type="button" class="button strong" @click="copy(artifact.uri)">
          <Copy :size="15" aria-hidden="true" /> Copy
        </button>
        <a v-if="magnet" class="button" :href="magnet">
          <ExternalLink :size="15" aria-hidden="true" /> Open in your client
        </a>
      </div>
      <p role="status" class="muted">
        <template v-if="copied === 'yes'">Copied.</template>
        <template v-else-if="copied === 'by-hand'">
          The browser does not allow copying here. The link is selected, so press Ctrl+C or ⌘C.
        </template>
      </p>
    </template>
    <div v-else class="actions">
      <button type="button" class="button strong" @click="save(artifact.contentBase64)">
        <Download :size="15" aria-hidden="true" /> Save .torrent
      </button>
      <span class="muted">{{ formatBytes(artifact.sizeBytes) }} of torrent metadata</span>
    </div>

    <dl class="facts">
      <dt>Identity</dt>
      <dd>
        <StatusTag :label="identityLabel(resolution.identity)" />
        <p class="muted">{{ IDENTITY_TEXT[resolution.identity.status] }}</p>
      </dd>
      <dt>Info hash v1</dt>
      <dd class="mono wrap">{{ resolution.infoHashes.v1 ?? UNKNOWN }}</dd>
      <dt>Info hash v2</dt>
      <dd class="mono wrap">{{ resolution.infoHashes.v2 ?? UNKNOWN }}</dd>
      <template v-if="artifact.expiresAt">
        <dt>Expires</dt>
        <dd>{{ formatTime(artifact.expiresAt) }}</dd>
      </template>
    </dl>

    <p v-if="resolution.searchMetadata === 'unavailable'" class="muted">
      What the search knew about this release is no longer available, for example after a restart.
    </p>
    <div v-if="resolution.conflicts.length > 0">
      <h3>Search and artifact disagree</h3>
      <ul>
        <li v-for="conflict in resolution.conflicts" :key="conflict.field" class="wrap">
          <span class="mono">{{ conflict.field }}</span>: the value of the
          {{ conflict.used === 'search' ? 'search' : 'artifact' }} is used. The other one says “{{
            formatValue(conflict.other.value)
          }}”.
        </li>
      </ul>
    </div>
    <p v-if="resolution.omitted.length > 0" class="muted wrap">
      Too large to keep: <span class="mono">{{ resolution.omitted.join(', ') }}</span>
    </p>
  </div>
</template>

<style scoped>
.result {
  display: grid;
  gap: var(--space-2);
  font-size: var(--text-sm);
}

.actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}

textarea {
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
}

h3 {
  font-size: var(--text-sm);
}
</style>
