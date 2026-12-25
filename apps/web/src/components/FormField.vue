<script setup lang="ts">
import { useId } from 'vue';

const value = defineModel<string>({ required: true });
defineProps<{
  label: string;
  issue?: string | undefined;
  placeholder?: string;
  inputmode?: 'numeric';
}>();
const id = useId();
</script>

<template>
  <div class="field">
    <label :for="id">{{ label }}</label>
    <input
      :id="id"
      v-model="value"
      class="input"
      type="text"
      maxlength="200"
      autocomplete="off"
      :inputmode="inputmode"
      :placeholder="placeholder"
      :aria-invalid="issue !== undefined"
      :aria-describedby="issue ? `${id}-issue` : undefined"
    />
    <span v-if="issue" :id="`${id}-issue`" class="issue">{{ issue }}</span>
  </div>
</template>
