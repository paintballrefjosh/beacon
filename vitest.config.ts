import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// Each workspace package owns a `vitest.config.ts` (extending `vitest.shared.ts`).
// New packages are picked up automatically by these globs; `bench` only once it exists.
const projects = ['packages/*', 'apps/*', 'integrations/*'];
if (existsSync(new URL('./bench', import.meta.url))) projects.push('bench');

export default defineConfig({ test: { projects } });
