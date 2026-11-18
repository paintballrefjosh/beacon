import { defineConfig, mergeConfig } from 'vitest/config';
import { sharedConfig } from '../../vitest.shared.js';

export default mergeConfig(
  sharedConfig,
  defineConfig({ test: { name: 'mcp', testTimeout: 30_000, hookTimeout: 30_000 } }),
);
