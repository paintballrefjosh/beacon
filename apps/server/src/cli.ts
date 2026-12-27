import { parseArgs } from 'node:util';
import { mkdirSync } from 'node:fs';
import { BeaconError, nameSchema } from '@beacon/core';
import { AuthService } from './auth/auth-service.js';
import { CREDENTIAL_MESSAGE, passwordSchema, pickCredential, pinSchema } from './auth/passwords.js';
import { restoreBackup } from './backup/restore-backup.js';
import { configFromEnv } from './config.js';
import { RealEngine } from './engine/real-engine.js';
import { createServer } from './server.js';
import { FakeMidiDriver, FAKE_DEV_DEVICES } from './surfaces/fake-midi-driver.js';
import { RunControl } from './system/run-control.js';
import { SystemDb } from './system/system-db.js';

const USAGE = `Usage: beacon-server [serve] [options]
       beacon-server create-admin --name <name> (--pin <pin> | --password <password>) [options]
       beacon-server restore-backup --from <folder> [options]

Commands:
  serve          Start the server (default).
  create-admin   Create an Admin account directly in the data directory. Use it for headless
                 setups or to regain access. Run it while the server is stopped or running.
  restore-backup Put a backup back while the server is stopped. <folder> is one backup, or the
                 folder with all of them (the newest is used). The present data is kept aside.

Options:
  --data-dir <path>   Data directory (env BEACON_DATA_DIR; default per OS)
  --host <address>    Bind address (env BEACON_HOST; default: the network.host setting, 127.0.0.1)
  --port <number>     Port (env BEACON_PORT; default: the network.port setting, 8080)
  --log-level <lvl>   trace|debug|info|warn|error|silent (env BEACON_LOG_LEVEL)
  env BEACON_TLS_CERT / BEACON_TLS_KEY   Serve HTTPS with these PEM files (else: the network.https setting)
  (env BEACON_SIM_RDM=<n>: simulate one RDM line on universe 1 with n devices, for development)
  --pin / --password  Credential for create-admin (or env BEACON_ADMIN_PIN / BEACON_ADMIN_PASSWORD)
  env BEACON_FAKE_MIDI=1   Use virtual MIDI ports (development; see GET /surfaces/ports)
  -h, --help          Show this help
`;

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
}

const defaultIo: CliIo = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
};

/** `create-admin`: add an Admin to `<dataDir>/system.sqlite`. Returns the process exit code. */
export async function createAdminCommand(
  options: { dataDir: string; name: string; pin?: string; password?: string },
  io: CliIo,
): Promise<number> {
  try {
    const name = nameSchema.parse(options.name);
    const credential = pickCredential({
      ...(options.pin !== undefined ? { pin: pinSchema.parse(options.pin) } : {}),
      ...(options.password !== undefined
        ? { password: passwordSchema.parse(options.password) }
        : {}),
    });
    if (!credential) throw BeaconError.validation(CREDENTIAL_MESSAGE);
    mkdirSync(options.dataDir, { recursive: true });
    const system = new SystemDb(options.dataDir);
    try {
      const auth = new AuthService(system);
      const user = await auth.createUser({ name, role: 'admin', credential });
      system.audit.record({
        at: new Date().toISOString(),
        actor: { kind: 'system', id: 'cli', displayName: 'beacon-server CLI', via: 'api' },
        command: 'user.create',
        showId: null,
        input: { name, role: 'admin' },
        ok: true,
      });
      io.out(`Created admin "${user.name}" (${user.id}).`);
      return 0;
    } finally {
      system.close();
    }
  } catch (error) {
    io.err(
      error instanceof Error && error.name === 'ZodError'
        ? 'Invalid name, PIN (min 4 characters) or password (min 8 characters).'
        : `Error: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

/**
 * The `beacon-server` command line. `serve` resolves only when the server stops (it installs
 * SIGINT/SIGTERM handlers for a graceful shutdown).
 */
export async function runCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  io: CliIo = defaultIo,
): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        'data-dir': { type: 'string' },
        host: { type: 'string' },
        port: { type: 'string' },
        'log-level': { type: 'string' },
        name: { type: 'string' },
        pin: { type: 'string' },
        password: { type: 'string' },
        from: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    io.err(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.out(USAGE);
    return 0;
  }
  const command = positionals[0] ?? 'serve';

  let config;
  try {
    config = configFromEnv(env, {
      dataDir: values['data-dir'],
      host: values.host,
      port: values.port,
    });
  } catch (error) {
    io.err(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  if (command === 'create-admin') {
    if (!values.name) {
      io.err(`--name is required\n\n${USAGE}`);
      return 2;
    }
    const pin = values.pin ?? env['BEACON_ADMIN_PIN'];
    const password = values.password ?? env['BEACON_ADMIN_PASSWORD'];
    return createAdminCommand(
      {
        dataDir: config.dataDir,
        name: values.name,
        ...(pin !== undefined ? { pin } : {}),
        ...(password !== undefined && pin === undefined ? { password } : {}),
      },
      io,
    );
  }

  if (command === 'restore-backup') {
    if (!values.from) {
      io.err(`--from is required\n\n${USAGE}`);
      return 2;
    }
    try {
      const done = await restoreBackup({ dataDir: config.dataDir, from: values.from });
      io.out(`Restored ${done.backup} (${done.shows.length} shows) to ${config.dataDir}.`);
      if (done.replaced) io.out(`The data that was there before is in ${done.replaced}.`);
      io.out('Start Beacon and sign in. If you use Planning Center, connect it again.');
      return 0;
    } catch (error) {
      io.err(`Error: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }

  if (command !== 'serve') {
    io.err(`Unknown command "${command}"\n\n${USAGE}`);
    return 2;
  }

  const server = createServer({
    dataDir: config.dataDir,
    logLevel: values['log-level'] ?? config.logLevel,
    engine: new RealEngine(),
    // BEACON_FAKE_MIDI=1: virtual MIDI ports instead of hardware (development and e2e tests).
    ...(['1', 'true'].includes(env['BEACON_FAKE_MIDI'] ?? '')
      ? { surfaces: { midiDriver: new FakeMidiDriver(FAKE_DEV_DEVICES) } }
      : {}),
    ...(config.host !== undefined ? { host: config.host } : {}),
    ...(config.port !== undefined ? { port: config.port } : {}),
  });
  const url = await server.listen();
  const bound = server.app.server.address();
  const host = typeof bound === 'object' && bound ? bound.address : '';
  server.app.log.info(`Beacon data directory: ${config.dataDir}`);
  if (!['127.0.0.1', '::1'].includes(host)) {
    server.app.log.warn(
      `Listening on ${host}: Beacon is reachable from the network. Make sure that is intended.`,
    );
  }
  if (server.services.auth.needsSetup()) {
    server.app.log.warn(
      `No users yet. Open ${url} on this machine to create the first Admin, or run "beacon-server create-admin".`,
    );
  }

  let runControl: RunControl | undefined;
  await new Promise<void>((resolve) => {
    const shutdown = (signal: string) => {
      server.app.log.info(`${signal} received, shutting down`);
      process.removeListener('SIGINT', onSigint);
      process.removeListener('SIGTERM', onSigterm);
      resolve();
    };
    const onSigint = () => shutdown('SIGINT');
    const onSigterm = () => shutdown('SIGTERM');
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
    // `<data dir>/server.run.json` tells the tray where we are; creating `server.stop` there
    // asks for the same graceful shutdown as SIGTERM (which Windows cannot send).
    runControl = new RunControl({
      dataDir: config.dataDir,
      onStopRequested: () => shutdown('stop request'),
    });
    runControl.start(host, typeof bound === 'object' && bound ? bound.port : 0);
  });
  await server.close();
  runControl?.stop();
  return 0;
}
