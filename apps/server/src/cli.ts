import { parseArgs } from 'node:util';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { BeaconError, nameSchema } from '@beacon/core';
import { AuthService } from './auth/auth-service.js';
import {
  CREDENTIAL_MESSAGE,
  PASSWORD_MIN_LENGTH,
  PIN_MIN_LENGTH,
  passwordSchema,
  pickCredential,
  pinSchema,
} from './auth/passwords.js';
import { restoreBackup } from './backup/restore-backup.js';
import { configFromEnv } from './config.js';
import { RealEngine } from './engine/real-engine.js';
import { createServer } from './server.js';
import { FakeMidiDriver, FAKE_DEV_DEVICES } from './surfaces/fake-midi-driver.js';
import { RunControl } from './system/run-control.js';
import { SYSTEM_DB_FILE, SystemDb } from './system/system-db.js';

const USAGE = `Usage: beacon-server [serve] [options]
       beacon-server create-admin --name <name> (--pin <pin> | --password <password>) [options]
       beacon-server reset-pin --name <name> [--pin <pin> | --password <password>] [options]
       beacon-server restore-backup --from <folder> [options]

Commands:
  serve          Start the server (default).
  create-admin   Create an Admin account directly in the data directory. Use it for headless
                 setups or to regain access. Run it while the server is stopped or running.
  reset-pin      Give an account a new PIN or password when it was forgotten. Asks for it when
                 none is given. Without --name it lists the accounts. The server may be running.
  restore-backup Put a backup back while the server is stopped. <folder> is one backup, or the
                 folder with all of them (the newest is used). The present data is kept aside.

Options:
  --data-dir <path>   Data directory (env BEACON_DATA_DIR; default per OS)
  --host <address>    Bind address (env BEACON_HOST; default: the network.host setting, 127.0.0.1)
  --port <number>     Port (env BEACON_PORT; default: the network.port setting, 8080)
  --log-level <lvl>   trace|debug|info|warn|error|silent (env BEACON_LOG_LEVEL)
  env BEACON_TLS_CERT / BEACON_TLS_KEY   Serve HTTPS with these PEM files (else: the network.https setting)
  (env BEACON_SIM_RDM=<n>: simulate one RDM line on universe 1 with n devices, for development)
  --pin / --password  Credential for create-admin and reset-pin (create-admin also reads env
                      BEACON_ADMIN_PIN / BEACON_ADMIN_PASSWORD)
  env BEACON_FAKE_MIDI=1   Use virtual MIDI ports (development; see GET /surfaces/ports)
  -h, --help          Show this help
`;

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
  /**
   * Ask for a secret without showing it; `undefined` when the user gives up (Ctrl+C). Missing when
   * nobody is at a terminal to answer.
   */
  askSecret?(question: string): Promise<string | undefined>;
}

function askSecret(question: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const muted = new Writable({ write: (_chunk, _encoding, done) => done() });
    const prompt = createInterface({ input: process.stdin, output: muted, terminal: true });
    let answer: string | undefined;
    prompt.once('line', (line) => {
      answer = line;
      prompt.close();
    });
    prompt.once('SIGINT', () => prompt.close());
    prompt.once('close', () => {
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

const defaultIo: CliIo = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  ...(process.stdin.isTTY && process.stdout.isTTY ? { askSecret } : {}),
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
 * `reset-pin`: give an existing account a new PIN or password. Whoever can write to the data folder
 * can do this, as with `create-admin`. A running server uses it from the next sign-in on. Returns
 * the process exit code.
 */
export async function resetPinCommand(
  options: {
    dataDir: string;
    name?: string | undefined;
    pin?: string | undefined;
    password?: string | undefined;
  },
  io: CliIo,
): Promise<number> {
  // Opening would create an empty database: a wrong folder must not look like "no such account".
  if (!existsSync(join(options.dataDir, SYSTEM_DB_FILE))) {
    io.err(
      `Error: There is no Beacon data in ${options.dataDir}. Give the folder with --data-dir.`,
    );
    return 1;
  }
  let system: SystemDb | undefined;
  try {
    system = new SystemDb(options.dataDir);
    const auth = new AuthService(system);
    const accounts = auth
      .listUsers()
      .map((u) => `  ${u.name} (${u.role}${u.disabled ? ', disabled' : ''})`)
      .join('\n');
    if (options.name === undefined) {
      io.err(`Say which account with --name. The accounts are:\n${accounts || '  (none)'}`);
      return 2;
    }
    const user = system.users.getByName(options.name.trim());
    if (!user) {
      io.err(`There is no account "${options.name}". The accounts are:\n${accounts || '  (none)'}`);
      return 1;
    }
    if (user.disabled) {
      io.err(`"${user.name}" is disabled. An Admin has to enable the account first.`);
      return 1;
    }

    let { pin, password } = options;
    if (pin === undefined && password === undefined) {
      if (!io.askSecret) {
        io.err('Give the new PIN with --pin, or a password with --password.');
        return 2;
      }
      const kind = user.credentialKind;
      const label = kind === 'pin' ? 'PIN' : 'password';
      const min = kind === 'pin' ? PIN_MIN_LENGTH : PASSWORD_MIN_LENGTH;
      const first = await io.askSecret(
        `New ${label} for ${user.name} (at least ${min} characters, not shown): `,
      );
      const second =
        first === undefined ? undefined : await io.askSecret(`The same ${label} again: `);
      if (first === undefined || second === undefined) {
        io.err('Nothing was changed.');
        return 1;
      }
      if (first !== second) {
        io.err(`Those were not the same. Nothing was changed.`);
        return 1;
      }
      if (kind === 'pin') pin = first;
      else password = first;
    }
    const credential = pickCredential({ pin, password });
    if (!credential) throw BeaconError.validation(CREDENTIAL_MESSAGE);
    (credential.kind === 'pin' ? pinSchema : passwordSchema).parse(credential.secret);

    await auth.updateUser(user.id, { credential });
    system.audit.record({
      at: new Date().toISOString(),
      actor: { kind: 'system', id: 'cli', displayName: 'beacon-server CLI', via: 'api' },
      command: 'user.setPin',
      showId: null,
      input: { userId: user.id },
      ok: true,
    });
    io.out(
      `"${user.name}" has a new ${credential.kind === 'pin' ? 'PIN' : 'password'}. ` +
        'Every device signed in to this account has to sign in again.',
    );
    return 0;
  } catch (error) {
    io.err(
      error instanceof Error && error.name === 'ZodError'
        ? `A PIN needs ${PIN_MIN_LENGTH} to 64 characters, a password ${PASSWORD_MIN_LENGTH} to 256. Nothing was changed.`
        : `Error: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  } finally {
    system?.close();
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

  if (command === 'reset-pin') {
    return resetPinCommand(
      {
        dataDir: config.dataDir,
        name: values.name,
        pin: values.pin,
        password: values.password,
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
