import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createUserAndLogin, disposeAll, makeServer, v1 } from './helpers.js';
import type { TestServer } from './helpers.js';

afterEach(disposeAll);

const SHOW_FILE = 'application/x-beaconshow';

/**
 * Announce a large upload over a real socket and send only its first bytes: a server that reads
 * the body before deciding would wait for the rest. Returns the status code of the answer.
 */
async function announce(
  server: TestServer,
  path: string,
  headers: Record<string, string>,
  megabytes = 400,
): Promise<number> {
  const address = server.app.server.address();
  if (typeof address !== 'object' || !address) throw new Error('not listening');
  return new Promise((resolve, reject) => {
    const socket = connect(address.port, '127.0.0.1');
    socket.setTimeout(5000, () => {
      socket.destroy();
      reject(new Error('no answer: the server is waiting for the body'));
    });
    socket.on('error', reject);
    socket.once('data', (data) => {
      socket.destroy();
      resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(data.toString('latin1'))?.[1]));
    });
    const lines = Object.entries({
      host: `127.0.0.1:${address.port}`,
      'content-length': String(megabytes * 1024 * 1024),
      ...headers,
    }).map(([name, value]) => `${name}: ${value}`);
    socket.write(`POST ${path} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\npart of it`);
  });
}

async function listening(): Promise<TestServer> {
  const server = await makeServer({ host: '127.0.0.1' });
  await server.listen();
  return server;
}

describe('uploads', () => {
  it('are turned away before they are read when the caller is not signed in', async () => {
    const server = await listening();
    for (const [path, type] of [
      ['/shows/import', SHOW_FILE],
      ['/shows/parts', SHOW_FILE],
      ['/library/import', 'application/octet-stream'],
    ] as const) {
      expect(await announce(server, v1(path), { 'content-type': type }), path).toBe(401);
    }
  });

  it('are turned away before they are read without the permission', async () => {
    const server = await listening();
    const { cookie } = await createUserAndLogin(server, 'operator');
    const headers = { 'content-type': SHOW_FILE, cookie };
    expect(await announce(server, v1('/shows/import'), headers)).toBe(403);
  });

  it('are refused where no upload belongs, whatever their type says', async () => {
    const server = await listening();
    const headers = { 'content-type': SHOW_FILE };
    expect(await announce(server, v1('/auth/login'), headers)).toBe(400);
    expect(await announce(server, v1('/setup'), headers)).toBe(400);
    expect(await announce(server, '/nothing/here', headers)).toBe(404);
  });
});
