import { defineConfig } from 'vitest/config';

/**
 * The suite of the Node runtime.
 *
 * It is separate from the ordinary suite: the checkpointer of the threads of
 * the workflows is over SQLite, and SQLite is a native module that Bun
 * cannot load. The scenarios of this suite run on the runtime the CLI of the
 * user runs on — Node — and they are MANDATORY: a runtime that cannot keep
 * a thread is a runtime that cannot run a workflow.
 */
export default defineConfig({
  test: {
    globals: true,
    include: ['tests/node/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
    testTimeout: 60_000,
  },
});
