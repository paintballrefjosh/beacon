import { defineConfig } from 'vitest/config';

/**
 * Shared Vitest settings for every workspace package.
 *
 * `@beacon/source` is the custom export condition that points internal packages at their
 * TypeScript source, so tests never need a build step (see docs/CONVENTIONS.md).
 * Each package has its own `vitest.config.ts` that does `mergeConfig(sharedConfig, ...)`.
 */
export const sharedConfig = defineConfig({
  resolve: {
    conditions: ['@beacon/source'],
  },
  ssr: {
    resolve: {
      conditions: ['@beacon/source'],
    },
  },
  test: {
    include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
    environment: 'node',
  },
});
