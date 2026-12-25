<script setup lang="ts">
import { enableShortcuts, shortcutsEnabled } from '../app/shortcuts.js';
import SidePanel from './SidePanel.vue';

const visible = defineModel<boolean>('visible', { required: true });

const SHORTCUTS = [
  { keys: ['/'], text: 'Search' },
  { keys: ['j'], text: 'Next result' },
  { keys: ['k'], text: 'Previous result' },
  { keys: ['g', 'd'], text: 'Go to Discover' },
  { keys: ['g', 'o'], text: 'Go to Overview' },
  { keys: ['g', 'p'], text: 'Go to Providers' },
  { keys: ['g', 'l'], text: 'Go to Plugins' },
  { keys: ['?'], text: 'This list' },
];
const onChange = (event: Event): void => {
  enableShortcuts((event.target as HTMLInputElement).checked);
};
</script>

<template>
  <SidePanel v-model:visible="visible" title="Shortcuts">
    <section class="section" aria-label="Keys">
      <dl class="facts">
        <template v-for="{ keys, text } in SHORTCUTS" :key="text">
          <dt>
            <kbd v-for="key in keys" :key="key">{{ key }}</kbd>
          </dt>
          <dd>{{ text }}</dd>
        </template>
      </dl>
    </section>
    <section class="section">
      <label class="check">
        <input type="checkbox" :checked="shortcutsEnabled" @change="onChange" />
        Use shortcuts
      </label>
      <p class="muted">Turn them off if they get in the way of speech input or your keyboard.</p>
    </section>
  </SidePanel>
</template>

<style scoped>
dt {
  display: flex;
  gap: var(--space-1);
}

kbd {
  min-width: 1.5rem;
  padding: 0 0.35rem;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  color: var(--text);
  text-align: center;
}
</style>
