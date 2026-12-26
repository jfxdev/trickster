<script setup lang="ts">
import { X } from '@lucide/vue';
import { onBeforeUnmount, onMounted, useId, useTemplateRef } from 'vue';

// Exists as long as it is open. The browser keeps the focus inside, gives it back, and puts it above everything.
const { title, locked } = defineProps<{
  title: string;
  /** Something is under way that closing would not undo. */
  locked?: boolean;
}>();
const emit = defineEmits<{ close: [] }>();
const id = useId();
const dialog = useTemplateRef('dialog');
let opener: Element | null = null;

onMounted(() => {
  opener = document.activeElement;
  dialog.value?.showModal();
});
onBeforeUnmount(() => {
  dialog.value?.close();
  if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
});

const close = (): void => {
  if (!locked) emit('close');
};
</script>

<template>
  <!-- Escape must not reach a panel below. -->
  <dialog
    ref="dialog"
    class="modal"
    :aria-labelledby="id"
    @cancel.prevent="close"
    @keydown.esc.stop.prevent="close"
  >
    <div class="modal-head">
      <h2 :id="id" class="wrap">{{ title }}</h2>
      <button
        type="button"
        class="button quiet icon"
        aria-label="Close"
        :disabled="locked"
        @click="close"
      >
        <X :size="16" aria-hidden="true" />
      </button>
    </div>
    <div class="modal-body"><slot /></div>
    <div v-if="$slots.actions" class="modal-actions"><slot name="actions" /></div>
  </dialog>
</template>

<style>
/* Not scoped, so that the content can be laid out without a class for each part. */
.modal {
  flex-direction: column;
  width: min(38rem, 100vw - 2rem);
  max-height: min(46rem, 100dvh - 2rem);
  padding: 0;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  background: var(--bg);
  color: inherit;
}

.modal[open] {
  display: flex;
}

.modal::backdrop {
  background: var(--backdrop);
}

.modal-head,
.modal-actions {
  display: flex;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-4);
}

.modal-head h2 {
  padding-top: 0.2rem;
  font-size: var(--text-lg);
}

.modal-body {
  display: grid;
  gap: var(--space-4);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 0 var(--space-4) var(--space-3);
}

.modal-actions {
  flex-wrap: wrap;
  justify-content: flex-end;
  border-top: 1px solid var(--border);
}

/* A phone has no room to spare around it. */
@media (width < 44rem) {
  .modal {
    width: 100vw;
    max-width: none;
    max-height: 100dvh;
    margin-bottom: 0;
    border-inline: 0;
    border-bottom: 0;
    padding-bottom: env(safe-area-inset-bottom);
  }
}
</style>
