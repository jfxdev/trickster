<script setup lang="ts">
import { X } from '@lucide/vue';
import Drawer from 'primevue/drawer';
import { useId, watch } from 'vue';

const visible = defineModel<boolean>('visible', { required: true });
defineProps<{ title: string }>();
const emit = defineEmits<{ closed: [] }>();
const id = useId();

// PrimeVue does not bring the focus back to where the panel was opened from.
let opener: Element | null = null;
watch(
  visible,
  (isVisible) => {
    if (isVisible) opener = document.activeElement;
  },
  { immediate: true },
);
function onHidden(): void {
  if (opener instanceof HTMLElement) opener.focus();
  opener = null;
  emit('closed');
}
</script>

<template>
  <!-- PrimeVue moves the focus in, keeps it there, and closes on Escape or a click beside the panel. -->
  <Drawer
    v-model:visible="visible"
    position="right"
    block-scroll
    :aria-labelledby="id"
    :pt="{ mask: { class: 'panel-mask' }, root: { class: 'panel' } }"
    @after-hide="onHidden"
  >
    <template #container="{ closeCallback }">
      <div class="panel-head">
        <h2 :id="id" class="wrap">{{ title }}</h2>
        <button
          type="button"
          class="button quiet icon"
          aria-label="Close"
          autofocus
          @click="closeCallback"
        >
          <X :size="16" aria-hidden="true" />
        </button>
      </div>
      <div class="panel-body"><slot /></div>
    </template>
  </Drawer>
</template>

<style>
/* Not scoped: PrimeVue puts these elements at the end of the body. */
.panel-mask {
  background: var(--backdrop);
}

.panel {
  display: flex;
  flex-direction: column;
  width: min(36rem, 100vw);
  height: 100%;
  border-left: 1px solid var(--border);
  background: var(--bg);
}

.panel-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-4);
  border-bottom: 1px solid var(--border);
}

.panel-head h2 {
  padding-top: 0.2rem;
  font-size: var(--text-lg);
}

.panel-body {
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 0 var(--space-4) var(--space-8);
}

.panel-body > .section:first-child {
  border-top: 0;
}

.p-drawer-enter-active,
.p-drawer-leave-active {
  transition: transform var(--duration) ease-out;
}

.p-drawer-enter-from,
.p-drawer-leave-to {
  transform: translateX(2rem);
}
</style>
