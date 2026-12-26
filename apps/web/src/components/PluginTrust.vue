<script setup lang="ts">
import { computed } from 'vue';
import type { Preview } from '../api/plugins.js';
import type { Label } from '../app/labels.js';
import { limitationsText } from '../plugins/lifecycle.js';
import StatusTag from './StatusTag.vue';

// Three questions with three answers. One of them being fine must not look like all of them are.
const { preview } = defineProps<{ preview: Preview }>();
const approved = defineModel<boolean>('approved', { required: true });

const integrity = computed((): Label & { readonly meaning: string } => {
  const { published, expected } = preview.integrity;
  const by = [
    ...(published === 'verified' ? ['that the source publishes'] : []),
    ...(expected === 'verified' ? ['that you entered'] : []),
  ];
  return by.length > 0
    ? {
        text: 'Integrity verified',
        tone: 'ok',
        meaning: `The archive matches the digest ${by.join(' and the one ')}. This does not show that the code is harmless.`,
      }
    : {
        text: 'Integrity not verified',
        tone: 'warn',
        meaning: `${limitationsText(preview.integrity.limitations)} You entered none either. Compare the digest below with one from the author.`,
      };
});
</script>

<template>
  <section class="trust" aria-label="Trust">
    <div>
      <StatusTag :label="integrity" />
      <p class="muted">{{ integrity.meaning }}</p>
    </div>
    <div>
      <StatusTag :label="{ text: 'Publisher not verified', tone: 'warn' }" />
      <p class="muted">
        Trickstarr has not established who made this.
        {{ limitationsText(preview.publisher.limitations) }}
      </p>
    </div>
    <div>
      <StatusTag
        :label="
          approved
            ? { text: 'Approved by you', tone: 'neutral' }
            : { text: 'Operator approval required', tone: 'warn' }
        "
      />
      <p>
        An installed plugin runs as trusted code inside the Trickstarr process. It is not sandboxed,
        and can read secrets, files and network traffic that Trickstarr can.
      </p>
      <p class="muted">Digest of the archive that you approve:</p>
      <p class="mono wrap">{{ preview.approval.archiveDigest }}</p>
      <label class="check">
        <input v-model="approved" type="checkbox" />
        I trust the code in the archive with this digest
      </label>
    </div>
  </section>
</template>

<style scoped>
.trust {
  display: grid;
  gap: var(--space-3);
  padding: var(--space-3);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  font-size: var(--text-sm);
}

.check {
  margin-top: var(--space-1);
  font-weight: 600;
}
</style>
