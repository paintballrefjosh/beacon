import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Bridge } from './bridge.js';

export const USAGE = `beacon-mcp: connect an MCP client that speaks stdio to a running Beacon.

Usage:
  beacon-mcp --url <beacon url> --token <bcn_token>

Options:
  --url <url>      Where Beacon runs, e.g. http://beacon.local:8080 (the /mcp path is added when
                   missing). Default: $BEACON_URL, else http://localhost:8080.
  --token <token>  An API token created in Beacon (Admin > API tokens). Default: $BEACON_TOKEN.
                   Prefer the environment variable: command-line arguments are visible to other
                   users of the computer.
  -h, --help       Show this help.
  -v, --version    Show the version.
`;

export interface CliConfig {
  url: URL;
  token: string;
}

export type ParsedArgs =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'run'; config: CliConfig }
  | { kind: 'error'; message: string };

/** Turn "host:8080", "http://host:8080" or "http://host:8080/mcp" into the MCP endpoint URL. */
export function mcpEndpoint(raw: string): URL {
  const text = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  const url = new URL(text);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`the URL must start with http:// or https:// (got "${url.protocol}")`);
  }
  if (url.pathname === '/' || url.pathname === '') url.pathname = '/mcp';
  url.hash = '';
  return url;
}

export function parseArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): ParsedArgs {
  let url = env['BEACON_URL'];
  let token = env['BEACON_TOKEN'];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === '-h' || arg === '--help') return { kind: 'help' };
    if (arg === '-v' || arg === '--version') return { kind: 'version' };
    const eq = /^(--url|--token)=(.*)$/.exec(arg);
    const name = eq ? (eq[1] as string) : arg;
    if (name === '--url' || name === '--token') {
      const value = eq ? (eq[2] as string) : argv[++i];
      if (value === undefined || value === '') {
        return { kind: 'error', message: `${name} needs a value` };
      }
      if (name === '--url') url = value;
      else token = value;
      continue;
    }
    return {
      kind: 'error',
      message: `unknown argument "${arg.startsWith('--token') ? '--token=[hidden]' : arg}"`,
    };
  }
  if (!token) {
    return {
      kind: 'error',
      message:
        'no API token: pass --token or set BEACON_TOKEN (create one in Beacon under Admin > API tokens)',
    };
  }
  try {
    return {
      kind: 'run',
      config: { url: mcpEndpoint(url?.trim() || 'http://localhost:8080'), token: token.trim() },
    };
  } catch (error) {
    return {
      kind: 'error',
      message: `invalid --url: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export interface CliIo {
  stderr: { write(text: string): unknown };
  stdout: { write(text: string): unknown };
  env: Readonly<Record<string, string | undefined>>;
  version: string;
}

/**
 * Run the shim until stdin closes. stdout carries only protocol messages, so every
 * diagnostic goes to stderr.
 */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseArgs(argv, io.env);
  if (parsed.kind === 'help') {
    io.stderr.write(USAGE);
    return 0;
  }
  if (parsed.kind === 'version') {
    io.stderr.write(`${io.version}\n`);
    return 0;
  }
  if (parsed.kind === 'error') {
    io.stderr.write(`beacon-mcp: ${parsed.message}\n\n${USAGE}`);
    return 2;
  }
  const local = new StdioServerTransport();
  const bridge = new Bridge({
    url: parsed.config.url,
    token: parsed.config.token,
    local,
    log: (message) => io.stderr.write(`${message}\n`),
  });
  await bridge.start();
  // The stdio transport does not notice the client going away: stdin ending means we are done.
  process.stdin.once('end', () => void bridge.close());
  process.stdin.once('close', () => void bridge.close());
  await bridge.whenClosed();
  return 0;
}
