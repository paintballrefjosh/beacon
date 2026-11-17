import { defineConfig, mergeConfig } from 'vitest/config';
import { sharedConfig } from '../../vitest.shared.js';

export default mergeConfig(
  sharedConfig,
  defineConfig({ test: { name: 'client', testTimeout: 20_000, hookTimeout: 20_000 } }),
);
