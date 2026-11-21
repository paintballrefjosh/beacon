// Runs a packaged server (a native package for THIS machine, e.g. the linux-x64 one) from an
// extracted directory with a temporary data directory and proves the bundle is complete:
// health, web UI, SQLite + first-run setup, argon2 hashing, and the graceful stop-file shutdown.
//   node packaging/smoke-test.mjs <extracted package dir> [--port 18610]
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { port: { type: 'string', default: '18610' } },
});
const root = resolve(positionals[0] ?? '');
const port = Number(values.port);
const nodeBin = join(root, process.platform === 'win32' ? 'node.exe' : 'node');
if (!positionals[0] || !existsSync(nodeBin)) {
  console.error('usage: node packaging/smoke-test.mjs <extracted package dir> [--port N]');
  process.exit(2);
}

const dataDir = mkdtempSync(join(tmpdir(), 'beacon-smoke-data-'));
const cwd = mkdtempSync(join(tmpdir(), 'beacon-smoke-cwd-')); // not the package: no accidental relative paths
const base = `http://127.0.0.1:${port}`;
let failures = 0;
const check = (ok, what, detail = '') => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${detail ? `  (${detail})` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log(`package   ${root}`);
console.log(`data dir  ${dataDir}`);
const output = [];
const child = spawn(nodeBin, [join(root, 'app', 'main.js'), 'serve', '--port', String(port)], {
  cwd,
  env: { PATH: process.env.PATH, BEACON_DATA_DIR: dataDir, BEACON_LOG_LEVEL: 'info' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (d) => output.push(String(d)));
child.stderr.on('data', (d) => output.push(String(d)));
const exited = new Promise((resolveExit) =>
  child.on('exit', (code, signal) => resolveExit({ code, signal })),
);

async function waitForHealth() {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/v1/health`);
      if (res.ok) return res;
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  return null;
}

try {
  const health = await waitForHealth();
  check(
    health !== null,
    'GET /api/v1/health responds',
    health ? JSON.stringify(await health.json()) : 'timed out',
  );
  if (!health) throw new Error(`server did not start:\n${output.join('')}`);

  for (let i = 0; i < 50 && !existsSync(join(dataDir, 'server.run.json')); i++) await sleep(100);
  const runFile = JSON.parse(readFileSync(join(dataDir, 'server.run.json'), 'utf8'));
  check(
    runFile.port === port && runFile.pid === child.pid,
    'server.run.json has pid and port',
    JSON.stringify(runFile),
  );

  const index = await fetch(`${base}/`);
  const html = await index.text();
  check(index.status === 200 && /<div id="root"/.test(html), 'web UI index.html is served at /');
  const asset = /(?:src|href)="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
  const assetRes = asset ? await fetch(`${base}${asset}`) : null;
  check(assetRes?.status === 200, 'a hashed JS asset is served', asset ?? 'no asset found');
  const spa = await fetch(`${base}/some/client/route`);
  check(
    spa.status === 200 && (await spa.text()).includes('<div id="root"'),
    'SPA fallback serves index.html',
  );
  check((await fetch(`${base}/api/v1/nope`)).status === 404, 'unknown /api route is a real 404');

  const setup = await (await fetch(`${base}/api/v1/setup`)).json();
  check(setup.needsSetup === true, 'fresh data dir needs setup (SQLite opened)');
  const created = await fetch(`${base}/api/v1/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Smoke Admin', pin: '2468' }),
  });
  const createdBody = await created.json();
  check(
    created.status === 201 && createdBody.user?.role === 'admin',
    'POST /api/v1/setup creates the first Admin',
    `HTTP ${created.status}`,
  );
  const cookie = (created.headers.get('set-cookie') ?? '').split(';')[0];
  check(cookie.length > 0, 'setup signed the Admin in (session cookie)');
  check(
    (await (await fetch(`${base}/api/v1/setup`)).json()).needsSetup === false,
    'setup is now closed',
  );

  const login = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Smoke Admin', pin: '2468' }),
  });
  check(login.status === 200, 'login verifies the argon2 hash (right PIN)', `HTTP ${login.status}`);
  const bad = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Smoke Admin', pin: '0000' }),
  });
  check(bad.status === 401, 'login rejects a wrong PIN', `HTTP ${bad.status}`);
  const status = await fetch(`${base}/api/v1/status`, { headers: { cookie } });
  check(status.status === 200, 'authenticated GET /api/v1/status', `HTTP ${status.status}`);
  check((await fetch(`${base}/api/docs`)).status === 200, 'API docs page is served');

  // MCP (lazy-loaded SDK paths) with an API token.
  const tokenRes = await fetch(`${base}/api/v1/tokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ name: 'smoke', role: 'admin' }),
  });
  const secret = (await tokenRes.json()).secret;
  check(
    tokenRes.status === 201 && typeof secret === 'string',
    'API token created',
    `HTTP ${tokenRes.status}`,
  );
  const mcp = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${secret}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'smoke', version: '1' },
      },
    }),
  });
  const mcpText = await mcp.text();
  check(
    mcp.status === 200 && mcpText.includes('serverInfo'),
    'MCP initialize answers',
    `HTTP ${mcp.status}`,
  );
  // WebSocket upgrade (the UI's live channel) with the session cookie.
  const wsOpened = await new Promise((resolveWs) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws`, { headers: { cookie } });
    const t = setTimeout(() => resolveWs(false), 5000);
    ws.onopen = () => {
      clearTimeout(t);
      ws.close();
      resolveWs(true);
    };
    ws.onerror = () => {
      clearTimeout(t);
      resolveWs(false);
    };
  });
  check(wsOpened, 'WebSocket connects');

  // Graceful stop: the same mechanism the Windows tray uses.
  writeFileSync(join(dataDir, 'server.stop'), '');
  const result = await Promise.race([exited, sleep(20_000).then(() => 'timeout')]);
  check(result !== 'timeout', 'server exits after the stop file appears');
  check(
    result.code === 0 && result.signal === null,
    'exit code is 0 (not killed)',
    JSON.stringify(result),
  );
  const log = output.join('');
  check(/stop request received, shutting down/.test(log), 'log shows the graceful shutdown path');
  check(!existsSync(join(dataDir, 'server.run.json')), 'run file removed');
  check(!existsSync(join(dataDir, 'server.stop')), 'stop file consumed');
  check(existsSync(join(dataDir, 'system.sqlite')), 'system.sqlite exists in the data dir');
  let down = false;
  try {
    await fetch(`${base}/api/v1/health`);
  } catch {
    down = true;
  }
  check(down, 'port is released');
  if (failures > 0) console.log(`\n--- server output ---\n${log}`);
} catch (error) {
  failures++;
  console.error(error instanceof Error ? error.message : error);
  child.kill('SIGKILL');
}
console.log(failures === 0 ? '\nSMOKE TEST PASSED' : `\nSMOKE TEST FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
