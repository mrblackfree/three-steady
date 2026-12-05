import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// THREE_PACKAGE=three186 runs the tests against the three.js r186 copy in devDependencies.
const pkg = process.env.THREE_PACKAGE;
const alias = pkg ? [{ find: /^three$/, replacement: fileURLToPath(new URL(`./node_modules/${pkg}/build/three.module.js`, import.meta.url)) }] : [];

export default defineConfig({
  resolve: { alias },
  test: { include: ['test/**/*.test.ts'] },
});
