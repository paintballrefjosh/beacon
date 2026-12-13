import { X509Certificate } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { Agent, request as httpRequest } from 'node:http';
import { Agent as TlsAgent, createServer as createHttpsServer, request } from 'node:https';
import type { RequestOptions } from 'node:https';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { TlsStatus } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createServerCertificate, isCovered } from '../src/tls/certificates.js';
import { TlsService } from '../src/tls/tls-service.js';
import {
  api,
  createShow,
  createUserAndLogin,
  createVenue,
  disposeAll,
  makeServer,
  makeTempDir,
  v1,
} from './helpers.js';
import type { TestServer } from './helpers.js';

afterEach(disposeAll);

interface Answer {
  status: number;
  headers: Record<string, unknown>;
  text: string;
}

function fetchRaw(
  url: string,
  options: RequestOptions = {},
  body?: Buffer | string,
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const send = url.startsWith('https:') ? request : httpRequest;
    const req = send(url, options, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8'),
        }),
      );
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** A listening server with HTTPS on (the setting is read when the server is made). */
async function httpsServer(options: Parameters<typeof makeServer>[0] = {}) {
  const dataDir = makeTempDir();
  const first = await makeServer({ dataDir });
  first.services.system.settings.set('network.https', true);
  await first.dispose();
  const server = await makeServer({ dataDir, host: '127.0.0.1', ...options });
  await server.listen();
  const { port } = server.app.server.address() as AddressInfo;
  const ca = server.services.https.authorityPem() ?? '';
  return { server, dataDir, port, ca };
}

describe('HTTPS', () => {
  it('serves HTTPS and HTTP on one port, with a certificate that clients can trust', async () => {
    const { port, ca, dataDir, server } = await httpsServer();
    for (const host of ['127.0.0.1', 'localhost']) {
      const res = await fetchRaw(`https://${host}:${port}/api/v1/health`, { ca, family: 4 });
      expect(res.status).toBe(200);
    }
    await expect(fetchRaw(`https://127.0.0.1:${port}/api/v1/health`)).rejects.toThrow();
    // This computer itself may keep using HTTP.
    expect((await fetchRaw(`http://127.0.0.1:${port}/api/v1/health`)).status).toBe(200);
    if (process.platform !== 'win32') {
      expect(statSync(join(dataDir, 'tls', 'ca.key')).mode & 0o077).toBe(0);
    }
    const { cookie } = await createUserAndLogin(server, 'operator');
    const status = (await api<TlsStatus>(server, 'GET', v1('/tls'), { cookie })).body;
    expect(status).toEqual({
      active: true,
      ownCertificate: false,
      fingerprint: new X509Certificate(ca).fingerprint256,
      error: null,
    });
  });

  it('sends other computers to HTTPS, and refuses their API calls over HTTP', async () => {
    const { server, ca } = await httpsServer();
    const inject = (method: 'GET' | 'POST', url: string, headers = {}) =>
      server.app.inject({
        method,
        url,
        remoteAddress: '192.168.1.50',
        headers: { host: '192.168.1.20:8080', ...headers },
      });
    const page = await inject('GET', '/remote?x=1');
    expect(page.statusCode).toBe(307);
    expect(page.headers.location).toBe('https://192.168.1.20:8080/remote?x=1');
    expect((await inject('GET', v1('/status'))).statusCode).toBe(403);
    expect((await inject('POST', v1('/auth/login'))).statusCode).toBe(403);
    expect((await inject('POST', '/mcp')).statusCode).toBe(403);
    expect((await inject('GET', '/', { host: 'a"b' })).statusCode).not.toBe(307);
    const crt = await inject('GET', v1('/tls/ca.crt'));
    expect(crt.statusCode).toBe(200);
    expect(crt.body).toBe(ca);
  });

  it('takes large uploads and WebSockets over both', async () => {
    const { server, port, ca } = await httpsServer();
    const { cookie } = await createUserAndLogin(server, 'admin');
    const venue = await createVenue(server, cookie);
    const show = await createShow(server, cookie, venue.id);
    await api(server, 'POST', v1('/commands/show.open'), { cookie, body: { showId: show.id } });
    const [name, value] = cookie.split('=') as [string, string];
    const junk = Buffer.alloc(8 * 1024 * 1024, 7);
    for (const scheme of ['http', 'https']) {
      const own = scheme === 'https' ? `${name}_https=${value}` : cookie;
      const res = await fetchRaw(
        `${scheme}://127.0.0.1:${port}/api/v1/shows/parts`,
        {
          method: 'POST',
          ca,
          headers: { cookie: own, 'content-type': 'application/x-beaconshow' },
        },
        junk,
      );
      expect(res.text).toContain('not a Beacon show file');
      const socket = new WebSocket(
        `${scheme === 'https' ? 'wss' : 'ws'}://127.0.0.1:${port}/api/v1/ws`,
        {
          ca,
          headers: { cookie: own },
        },
      );
      await new Promise((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      });
      // A client that vanishes is noticed over HTTPS too.
      expect(server.hub.sessionCount).toBe(1);
      socket.terminate();
      await expect.poll(() => server.hub.sessionCount, { timeout: 4000 }).toBe(0);
    }
  });

  it('keeps the sessions of HTTP and HTTPS apart', async () => {
    const { server, port, ca } = await httpsServer();
    await server.services.auth.createUser({
      name: 'Sam',
      role: 'operator',
      credential: { kind: 'pin', secret: '2468' },
    });
    const login = (scheme: string) =>
      fetchRaw(
        `${scheme}://127.0.0.1:${port}/api/v1/auth/login`,
        { method: 'POST', ca, headers: { 'content-type': 'application/json' } },
        JSON.stringify({ name: 'Sam', pin: '2468' }),
      );
    const secure = String((await login('https')).headers['set-cookie']);
    expect(secure).toMatch(/^beacon_session_https=/);
    expect(secure).toContain('Secure');
    const plain = String((await login('http')).headers['set-cookie']);
    expect(plain).toMatch(/^beacon_session=/);
    expect(plain).not.toContain('Secure');
  });

  it('survives garbage and silent clients, and closes with connections open', async () => {
    const { server, port, ca } = await httpsServer();
    const silent = connect(port, '127.0.0.1');
    const garbage = connect(port, '127.0.0.1');
    for (const socket of [silent, garbage]) socket.on('error', () => undefined);
    garbage.write(Buffer.from([0x16, 1, 2, 3, 4, 5, 6, 7, 8, 9]));
    const tlsAgent = new TlsAgent({ keepAlive: true, ca });
    const agent = new Agent({ keepAlive: true });
    expect(
      (await fetchRaw(`https://127.0.0.1:${port}/api/v1/health`, { agent: tlsAgent })).status,
    ).toBe(200);
    expect((await fetchRaw(`http://127.0.0.1:${port}/api/v1/health`, { agent })).status).toBe(200);
    silent.destroy();
    const started = performance.now();
    await server.close();
    expect(performance.now() - started).toBeLessThan(5000);
    tlsAgent.destroy();
    agent.destroy();
  });

  it('is off by default, and starts over HTTP when the certificate cannot be used', async () => {
    const server = await makeServer();
    expect(server.services.https.status()).toMatchObject({ active: false, error: null });
    expect((await api(server, 'GET', v1('/tls/ca.crt'))).status).toBe(404);
    const dir = makeTempDir();
    const broken: TestServer = await makeServer({
      tls: { cert: join(dir, 'none.crt'), key: join(dir, 'none.key') },
    });
    expect(broken.services.https.status()).toMatchObject({ active: false });
    expect(broken.services.https.status().error).toContain('none.crt');
    expect((await api(broken, 'GET', v1('/health'))).status).toBe(200);
  });

  it('serves a certificate of your own', async () => {
    const dir = makeTempDir();
    const made = new TlsService({ dataDir: dir, addresses: () => [], hostname: 'desk' });
    const material = made.refresh();
    writeFileSync(join(dir, 'own.crt'), material?.cert ?? '');
    writeFileSync(join(dir, 'own.key'), material?.key ?? '');
    const server = await makeServer({
      host: '127.0.0.1',
      tls: { cert: join(dir, 'own.crt'), key: join(dir, 'own.key') },
    });
    await server.listen();
    const { port } = server.app.server.address() as AddressInfo;
    const ca = made.authority()?.pem ?? '';
    expect((await fetchRaw(`https://127.0.0.1:${port}/api/v1/health`, { ca })).status).toBe(200);
    expect(server.services.https.status()).toMatchObject({
      active: true,
      ownCertificate: true,
      fingerprint: null,
    });
  });
});

describe('TlsService', () => {
  const DAY = 24 * 60 * 60 * 1000;

  it('keeps its certificates, and makes a new one for a new address or close to the end', () => {
    const dataDir = makeTempDir();
    let now = Date.now();
    let addresses = ['192.168.1.20', '8.8.8.8'];
    const open = () =>
      new TlsService({ dataDir, hostname: 'Booth-PC', addresses: () => addresses, now: () => now });
    const service = open();
    const first = service.refresh();
    const cert = new X509Certificate(first?.cert ?? '');
    expect(cert.checkIP('192.168.1.20')).toBe('192.168.1.20');
    expect(cert.checkHost('booth-pc.local')).toBe('booth-pc.local');
    // Not a private address: Beacon's authority may not vouch for it.
    expect(cert.checkIP('8.8.8.8')).toBeUndefined();
    expect(service.refresh()).toBeUndefined();
    const again = open();
    expect(again.refresh()).toEqual(first);
    expect(again.authority()).toEqual(service.authority());

    addresses = ['10.0.0.7'];
    const moved = new X509Certificate(again.refresh()?.cert ?? '');
    expect(moved.checkIP('10.0.0.7')).toBe('10.0.0.7');
    expect(moved.checkIP('192.168.1.20')).toBe('192.168.1.20');
    expect(again.authority()).toEqual(service.authority());

    now += 380 * DAY;
    const renewed = new X509Certificate(again.refresh()?.cert ?? '');
    expect(Date.parse(renewed.validTo)).toBeGreaterThan(now + 300 * DAY);
  });

  it('starts over when its files are damaged', () => {
    const dataDir = makeTempDir();
    const open = () => new TlsService({ dataDir, hostname: 'desk', addresses: () => [] });
    const before = open();
    before.refresh();
    writeFileSync(join(dataDir, 'tls', 'ca.crt'), 'damaged');
    const after = open();
    const material = after.refresh();
    expect(after.authority()?.fingerprint).not.toBe(before.authority()?.fingerprint);
    const ca = new X509Certificate(after.authority()?.pem ?? '');
    expect(new X509Certificate(material?.cert ?? '').verify(ca.publicKey)).toBe(true);
  });

  it('cannot be misused: clients refuse what its authority signs for the internet', async () => {
    expect(['192.168.0.9', 'fe80::1', 'desk.local', 'localhost'].every(isCovered)).toBe(true);
    expect(['8.8.8.8', '2001:db8::1', 'example.com', 'local.example.com'].some(isCovered)).toBe(
      false,
    );
    const dataDir = makeTempDir();
    const service = new TlsService({ dataDir, hostname: 'desk', addresses: () => [] });
    service.refresh();
    const ca = service.authority()?.pem ?? '';
    const authority = new X509Certificate(ca);
    const { createPrivateKey } = await import('node:crypto');
    const forged = createServerCertificate(
      {
        key: createPrivateKey(readFileSync(join(dataDir, 'tls', 'ca.key'))),
        publicKey: authority.publicKey,
        name: authority.subject.replace(/^CN=/, ''),
      },
      ['example.com'],
      Date.now(),
    );
    const server = createHttpsServer({
      key: forged.key.export({ type: 'pkcs8', format: 'pem' }),
      cert: forged.cert,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await expect(
      fetchRaw(`https://127.0.0.1:${port}/`, { ca, servername: 'example.com' }),
    ).rejects.toThrow(/permitted subtree/i);
    server.close();
  });
});
