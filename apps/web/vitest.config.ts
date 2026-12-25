import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vitest/config';
import { withoutPrimeStyles } from './vite.config.js';

/** Tests of components, in a simulated page. Those in a real browser are in tests/browser. */
export default defineConfig({
  plugins: [vue()],
  resolve: { alias: withoutPrimeStyles },
  test: {
    name: 'web',
    environment: 'happy-dom',
    environmentOptions: { happyDOM: { url: 'http://localhost:8080/ui/' } },
    include: ['tests/components/**/*.test.ts'],
  },
});
