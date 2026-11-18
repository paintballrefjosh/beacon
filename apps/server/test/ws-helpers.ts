import WebSocket from 'ws';
import { makeServer } from './helpers.js';
import type { TestServer } from './helpers.js';

export type Msg = Record<string, unknown> & { type: string };

const sockets: WebSocket[] = [];

/** Terminate every socket opened with {@link TestSocket.connect}; call from `afterEach`. */
export function closeSockets(): void {
  while (sockets.length > 0) sockets.pop()?.terminate();
}

/** A minimal WebSocket test client that records every message. */
export class TestSocket {
  readonly messages: Msg[] = [];
  readonly #waiters: { test: (m: Msg) => boolean; resolve: (m: Msg) => void }[] = [];

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => {
      const message = JSON.parse((data as Buffer).toString()) as Msg;
      this.messages.push(message);
      for (const waiter of [...this.#waiters]) {
        if (waiter.test(message)) {
          this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
          waiter.resolve(message);
        }
      }
    });
  }

  static connect(
    baseUrl: string,
    options: { cookie?: string; token?: string },
  ): Promise<TestSocket> {
    return new Promise((resolve, reject) => {
      const url = `${baseUrl.replace('http', 'ws')}/api/v1/ws${options.token ? `?token=${options.token}` : ''}`;
      const ws = new WebSocket(url, {
        headers: options.cookie ? { cookie: options.cookie } : {},
      });
      const socket = new TestSocket(ws);
      sockets.push(ws);
      ws.once('open', () => resolve(socket));
      ws.once('error', reject);
    });
  }

  send(message: unknown): void {
    this.ws.send(JSON.stringify(message));
  }

  waitFor(test: (m: Msg) => boolean, timeoutMs = 4000): Promise<Msg> {
    const existing = this.messages.find(test);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timed out; got ${JSON.stringify(this.messages)}`)),
        timeoutMs,
      );
      this.#waiters.push({
        test,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  }

  async request(message: { id: string } & Record<string, unknown>): Promise<Msg> {
    this.send(message);
    return this.waitFor((m) => m.id === message.id && (m.type === 'result' || m.type === 'error'));
  }

  /** Events of a topic received so far. */
  events(topic: string): Msg[] {
    return this.messages.filter((m) => m.type === 'event' && m.topic === topic);
  }

  /** `data` of the events of a topic received so far. */
  data<T = unknown>(topic: string): T[] {
    return this.events(topic).map((m) => m.data as T);
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A server listening on a free port. */
export async function listening(
  options: Parameters<typeof makeServer>[0] = {},
): Promise<{ server: TestServer; url: string }> {
  const server = await makeServer({ port: 0, ...options });
  return { server, url: await server.listen() };
}
