import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    include: ['tests/**/*.test.ts'],
    // The scenarios of the Node runtime have their own suite: the SQLite of
    // the checkpointer is a native module that Bun cannot load.
    exclude: [...configDefaults.exclude, 'tests/node/**'],
    setupFiles: ['tests/setup.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/bin/**'],
    },
  },
});
