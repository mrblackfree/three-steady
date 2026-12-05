import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  root: here('.'),
  build: {
    target: 'es2022',
    rollupOptions: {
      input: {
        index: here('./index.html'),
        selftest: here('./selftest.html'),
      },
    },
  },
});
