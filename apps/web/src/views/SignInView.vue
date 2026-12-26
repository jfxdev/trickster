<script setup lang="ts">
import { onMounted, ref, shallowRef, useTemplateRef } from 'vue';
import { useRouter } from 'vue-router';
import type { ApiError } from '../api/client.js';
import { asApiError } from '../app/load.js';
import { signIn } from '../app/session.js';
import { isUnprotected } from '../app/transport.js';
import { takeDestination } from '../app/destination.js';
import BrandMark from '../components/BrandMark.vue';
import ErrorNotice from '../components/ErrorNotice.vue';
import NoticeBox from '../components/NoticeBox.vue';

const router = useRouter();
const field = useTemplateRef('field');
const password = ref('');
const isBusy = ref(false);
const isExposed = isUnprotected(location);
const error = shallowRef<ApiError>();

async function submit(): Promise<void> {
  if (password.value === '' || isBusy.value) return;
  isBusy.value = true;
  error.value = undefined;
  try {
    await signIn(password.value);
    await router.replace(takeDestination());
  } catch (reason) {
    error.value = asApiError(reason);
    field.value?.focus();
  } finally {
    password.value = '';
    isBusy.value = false;
  }
}
onMounted(() => field.value?.focus());
</script>

<template>
  <main class="sign-in" tabindex="-1">
    <h1><BrandMark :size="28" /><span class="sr-only"> Sign in</span></h1>
    <NoticeBox v-if="isExposed" tone="warn" title="This connection is not encrypted">
      Others on the network can read your password. Use TLS, for example through a reverse proxy.
    </NoticeBox>
    <form novalidate @submit.prevent="submit">
      <!-- There is one operator. This is for password managers, and the name that Swagger UI wants. -->
      <input
        class="sr-only"
        type="text"
        name="username"
        value="admin"
        autocomplete="username"
        tabindex="-1"
        aria-hidden="true"
        readonly
      />
      <div class="field">
        <label for="password">Password</label>
        <input
          id="password"
          ref="field"
          v-model="password"
          class="input"
          type="password"
          name="password"
          autocomplete="current-password"
          maxlength="256"
          required
        />
      </div>
      <button type="submit" class="button strong" :disabled="isBusy">
        {{ isBusy ? 'Signing in…' : 'Sign in' }}
      </button>
    </form>
    <ErrorNotice
      v-if="error"
      :error="error"
      v-bind="error.status === 401 ? { title: 'Wrong password' } : {}"
    />
    <p class="muted">The password is the one in <span class="mono">TRICKSTARR_PASSWORD</span>.</p>
  </main>
</template>

<style scoped>
.sign-in {
  display: grid;
  gap: var(--space-4);
  width: min(20rem, 100% - 2rem);
  margin: 0 auto;
  padding-top: clamp(2rem, 22vh, 14rem);
}

h1 {
  justify-self: center;
}

form {
  display: grid;
  gap: var(--space-3);
}

p {
  font-size: var(--text-xs);
}
</style>
