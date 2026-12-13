import { createServer as createHttpServer } from 'node:http';
import type { RequestListener, Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Server as HttpsServer } from 'node:https';
import type { Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';
import type { TlsMaterial } from './tls-service.js';

/** A client that connects and says nothing is dropped after this long. */
const FIRST_BYTE_TIMEOUT_MS = 10_000;
/** The first byte of a TLS connection (a handshake record). */
const TLS_HANDSHAKE = 0x16;

/**
 * HTTP and HTTPS on one port: the first byte of a connection says which it is. Turning HTTPS on
 * therefore changes no address, and this computer's own HTTP links keep working (see
 * `needsHttps` for who may still use HTTP).
 */
export class SharedPort {
  #material: TlsMaterial;
  readonly #secure = new Set<HttpsServer>();

  constructor(material: TlsMaterial) {
    this.#material = material;
  }

  /** Use another certificate for new connections. */
  update(material: TlsMaterial): void {
    this.#material = material;
    for (const server of this.#secure) server.setSecureContext(material);
  }

  /** The server Fastify listens with (its `serverFactory`). */
  createServer(
    handler: RequestListener,
    timeouts: { keepAliveTimeout?: number; requestTimeout?: number },
  ): Server {
    const plain = createHttpServer(handler);
    const secure = createHttpsServer({ ...this.#material, minVersion: 'TLSv1.2' }, handler);
    for (const server of [plain, secure]) {
      if (timeouts.keepAliveTimeout !== undefined) {
        server.keepAliveTimeout = timeouts.keepAliveTimeout;
      }
      if (timeouts.requestTimeout !== undefined) server.requestTimeout = timeouts.requestTimeout;
    }
    this.#secure.add(secure);

    // `secure` never listens itself: it is handed connections. This starts what it would start
    // when listening (the header and request timeouts, and tracking of idle connections).
    plain.on('listening', () => secure.emit('listening'));
    secure.on('upgrade', (...args) => plain.emit('upgrade', ...args));
    secure.on('tlsClientError', (_error, socket) => socket.destroy());

    const listeners = plain.listeners('connection') as ((socket: Socket) => void)[];
    plain.removeAllListeners('connection');
    plain.on('connection', (socket: Socket) => {
      const drop = (): void => {
        socket.destroy();
      };
      const look = (): void => {
        const data = socket.read() as Buffer | null;
        if (data === null) {
          // The client hung up without a word, or nothing has arrived yet.
          if (socket.readableEnded || socket.destroyed) drop();
          else socket.once('readable', look);
          return;
        }
        socket.setTimeout(0, drop);
        socket.off('error', drop);
        socket.off('end', drop);
        socket.unshift(data);
        if (data[0] === TLS_HANDSHAKE) {
          // Plain HTTP sockets stay half open when the other side is done. Under TLS nobody would
          // notice the end then, so the connection (a refused certificate, a phone that left)
          // would never go away.
          socket.allowHalfOpen = false;
          socket.on('error', drop);
          secure.emit('connection', socket);
        } else for (const listener of listeners) listener.call(plain, socket);
      };
      socket.setTimeout(FIRST_BYTE_TIMEOUT_MS, drop);
      socket.on('error', drop);
      socket.on('end', drop);
      look();
    });

    // Closing is asked of `plain`; the HTTPS connections have to go too.
    const closeIdle = plain.closeIdleConnections.bind(plain);
    const closeAll = plain.closeAllConnections.bind(plain);
    plain.closeIdleConnections = () => {
      closeIdle();
      secure.closeIdleConnections();
    };
    plain.closeAllConnections = () => {
      closeAll();
      secure.closeAllConnections();
    };
    plain.on('close', () => {
      this.#secure.delete(secure);
      // Not listening, so this only reports that; it does stop the timeout checks.
      secure.close(() => undefined);
    });
    return plain;
  }
}

const LOOPBACK = /^(::ffff:)?127\.|^::1$/;

/**
 * Does this connection have to change to HTTPS? This computer itself may keep using HTTP: nobody
 * can listen in, and it shows no certificate warning.
 */
export function needsHttps(socket: Socket | TLSSocket): boolean {
  if ('encrypted' in socket && socket.encrypted) return false;
  const { remoteAddress, localAddress } = socket;
  if (remoteAddress === undefined) return true;
  return !LOOPBACK.test(remoteAddress) && remoteAddress !== localAddress;
}
