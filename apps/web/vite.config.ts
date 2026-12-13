import react from '@vitejs/plugin-react';
import { defaultClientConditions, defineConfig } from 'vite';
import { precompress } from './precompress.js';

/** Where the Beacon server listens during development (`pnpm --filter @beacon/server dev`). */
const API_TARGET = process.env['BEACON_API_TARGET'] ?? 'http://127.0.0.1:8080';

export default defineConfig({
  plugins: [react(), precompress()],
  resolve: {
    // Use the internal packages' TypeScript source (see docs/CONVENTIONS.md).
    conditions: ['@beacon/source', ...defaultClientConditions],
  },
  server: {
    // Reachable from other machines on the LAN (the dev server is for developers only).
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
    // Allow any Host header so the UI can be opened by hostname from another machine.
    allowedHosts: true,
    proxy: {
      '/api': {
        target: API_TARGET,
        ws: true,
        // Keep the browser's Host header: the server's same-origin check compares the Origin
        // header's host with the Host header, so rewriting Host would break login and WebSockets.
        changeOrigin: false,
      },
    },
  },
  preview: {
    host: '0.0.0.0',
    port: 4173,
    allowedHosts: true,
    proxy: {
      '/api': { target: API_TARGET, ws: true, changeOrigin: false },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
    chunkSizeWarningLimit: 1200,
  },
});
