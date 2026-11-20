// Boots a throwaway Beacon server for the Playwright smoke test: a temp data directory, the
// in-memory FakeEngine (no network output) and the built web UI (`apps/web/dist`) on one port.
// Requires `pnpm build` first (it imports the built server and serves the built UI).
/* global process, console */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeEngine, createServer } from '@beacon/server';

// M7: a simulated RDM line with three devices and fake MIDI ports, for servers that support
// them (the server reads these variables; older servers ignore them).
process.env.BEACON_SIM_RDM ??= '3';
process.env.BEACON_FAKE_MIDI ??= '1';

const port = Number(process.env.E2E_PORT ?? 18080);
const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-'));

const server = createServer({
  dataDir,
  host: '127.0.0.1',
  port,
  logLevel: 'warn',
  engine: new FakeEngine(),
});
await server.app.ready();
await server.services.auth.bootstrapAdmin({
  name: 'Admin',
  credential: { kind: 'pin', secret: '1234' },
});
await server.services.auth.createUser({
  name: 'Sarah',
  role: 'operator',
  credential: { kind: 'pin', secret: '2468' },
});
const url = await server.listen();
console.log(`Beacon e2e server ready at ${url}`);

const stop = async () => {
  await server.close();
  rmSync(dataDir, { recursive: true, force: true });
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
