<script setup lang="ts">
import type { ReleaseDto, ResolutionDto } from '@trickstarr/server/contract';
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import type { ApiError } from '../api/client.js';
import { resolveRelease } from '../api/endpoints.js';
import { formatBytes, formatCount } from '../app/format.js';
import { asApiError } from '../app/load.js';
import {
  attributeName,
  CONTENT_WARNING,
  factsOf,
  IDENTITY_TEXT,
  identityLabel,
} from '../discovery/release.js';
import ErrorNotice from './ErrorNotice.vue';
import ResolutionResult from './ResolutionResult.vue';
import StatusTag from './StatusTag.vue';

const { release } = defineProps<{ release: ReleaseDto }>();
const emit = defineEmits<{ searchAgain: [] }>();

const sources = computed(() => [release, ...release.alternatives]);
const chosen = ref(release.guid);
const source = computed(() => sources.value.find(({ guid }) => guid === chosen.value) ?? release);
const facts = computed(() => factsOf(source.value));
const signals = computed(() => Object.entries(release.relevance.signals));

// Not kept anywhere else: the result can contain credentials of the source, and ends with this panel.
const resolution = shallowRef<ResolutionDto>();
const error = shallowRef<ApiError>();
const isResolving = ref(false);
let current: AbortController | undefined;

const forget = (): void => {
  current?.abort();
  isResolving.value = false;
  resolution.value = undefined;
  error.value = undefined;
};
watch(chosen, forget);
onBeforeUnmount(forget);

async function resolve(): Promise<void> {
  forget();
  const controller = new AbortController();
  current = controller;
  isResolving.value = true;
  try {
    const resolved = await resolveRelease(source.value.id, controller.signal);
    if (controller.signal.aborted) return;
    resolution.value = resolved;
  } catch (reason) {
    if (controller.signal.aborted) return;
    error.value = asApiError(reason);
  }
  isResolving.value = false;
}
</script>

<template>
  <section class="section" aria-label="Artifact">
    <fieldset v-if="sources.length > 1" class="sources">
      <legend>Same content, {{ sources.length }} sources</legend>
      <label v-for="item in sources" :key="item.guid" class="check">
        <input v-model="chosen" type="radio" name="source" :value="item.guid" />
        <span class="mono">{{ item.provider.id }}</span>
        <span class="muted">Seeders: {{ formatCount(item.seeders) }}</span>
        <StatusTag v-if="item.stale" :label="{ text: 'Older result', tone: 'warn' }" />
      </label>
    </fieldset>

    <div aria-live="polite" :aria-busy="isResolving">
      <ResolutionResult v-if="resolution" :resolution="resolution" />
      <ErrorNotice v-else-if="error" :error="error">
        <button
          v-if="[404, 410].includes(error.status)"
          type="button"
          class="button"
          @click="emit('searchAgain')"
        >
          Search again
        </button>
        <button v-else type="button" class="button" @click="resolve">Try again</button>
      </ErrorNotice>
      <button v-else type="button" class="button strong" :disabled="isResolving" @click="resolve">
        {{ isResolving ? `Asking ${source.provider.id}…` : 'Get the artifact' }}
      </button>
    </div>
    <p class="warning">{{ CONTENT_WARNING }}</p>
  </section>

  <section
    v-if="source.metadata.description || source.metadata.bio"
    class="section texts"
    aria-label="Description"
  >
    <p v-if="source.metadata.description" class="wrap">
      <bdi>{{ source.metadata.description }}</bdi>
    </p>
    <p v-if="source.metadata.bio" class="wrap">
      <bdi>{{ source.metadata.bio }}</bdi>
    </p>
  </section>

  <section class="section">
    <h2>Release</h2>
    <dl class="facts">
      <dt>Provider</dt>
      <dd class="mono">{{ source.provider.id }} {{ source.provider.version }}</dd>
      <dt>Size</dt>
      <dd>{{ formatBytes(source.sizeBytes) }}</dd>
      <dt>Seeders</dt>
      <dd>{{ formatCount(source.seeders) }} <span class="muted">as claimed by the source</span></dd>
      <dt>Identity</dt>
      <dd>
        <StatusTag :label="identityLabel(source.identity)" />
        <p class="muted">{{ IDENTITY_TEXT[source.identity.status] }}</p>
        <p v-if="source.identity.status !== 'unknown'" class="mono wrap">
          {{ source.identity.infoHash }}
        </p>
      </dd>
    </dl>
  </section>

  <section class="section">
    <h2>Metadata</h2>
    <dl class="facts">
      <template v-for="fact in facts" :key="fact.name">
        <dt class="wrap">{{ fact.name }}</dt>
        <dd class="wrap">
          <bdi>{{ fact.value }}</bdi>
          <span v-if="fact.isKnown && fact.provenance !== 'source'" class="origin">
            {{ fact.provenance === 'inferred' ? 'inferred by the provider' : 'origin unknown' }}
          </span>
        </dd>
      </template>
    </dl>
  </section>

  <section class="section">
    <h2>Relevance {{ Math.round(release.relevance.score) }} of 1000</h2>
    <dl class="facts signals">
      <template v-for="[name, value] in signals" :key="name">
        <dt>{{ attributeName(name) }}</dt>
        <dd>
          <template v-if="value === null || value === undefined">
            <span class="muted">not stated</span>
          </template>
          <template v-else>
            <span class="scale" aria-hidden="true">
              <span :style="{ inlineSize: `${value * 100}%` }" />
            </span>
            {{ Math.round(value * 100) }}%
          </template>
        </dd>
      </template>
    </dl>
  </section>
</template>

<style scoped>
.sources {
  display: grid;
  margin-bottom: var(--space-3);
}

.sources legend {
  margin-bottom: var(--space-1);
  font-size: var(--text-sm);
  font-weight: 600;
}

.warning {
  margin-top: var(--space-3);
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.texts {
  display: grid;
  gap: var(--space-2);
  white-space: pre-line;
}

.origin {
  margin-left: var(--space-2);
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.facts {
  font-size: var(--text-sm);
}

.signals dd {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-variant-numeric: tabular-nums;
}

.scale {
  width: 6rem;
  height: 3px;
  background: var(--surface-active);
}

.scale span {
  display: block;
  height: 100%;
  background: var(--strong);
}
</style>
