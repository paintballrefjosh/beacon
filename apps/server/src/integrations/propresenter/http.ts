import { Agent, request } from 'node:http';
import type { IncomingMessage } from 'node:http';

/** A ProPresenter endpoint (the `host` may be an IPv6 literal, with or without brackets). */
export interface Endpoint {
  host: string;
  port: number;
}

export class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    path: string,
  ) {
    super(`ProPresenter answered ${status} for ${path}`);
    this.name = 'HttpStatusError';
  }
}

const hostname = (host: string): string => host.replace(/^\[(.*)\]$/, '$1');

const MAX_BODY_BYTES = 16 * 1024 * 1024;

/** One short-lived HTTP client for a connection: a keep-alive agent for the polling GETs. */
export class PresenterHttp {
  readonly #agent = new Agent({ keepAlive: true, maxSockets: 4 });
  readonly #endpoint: Endpoint;
  readonly #timeoutMs: number;

  constructor(endpoint: Endpoint, timeoutMs: number) {
    this.#endpoint = endpoint;
    this.#timeoutMs = timeoutMs;
  }

  /** Close idle sockets and abort nothing else (streams are owned by their caller). */
  close(): void {
    this.#agent.destroy();
  }

  /** GET a path and parse the JSON body. Rejects on network errors, timeouts and non-2xx. */
  getJson(path: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: hostname(this.#endpoint.host),
          port: this.#endpoint.port,
          path,
          method: 'GET',
          agent: this.#agent,
          headers: { accept: 'application/json' },
          timeout: this.#timeoutMs,
        },
        (res) => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            res.resume();
            reject(new HttpStatusError(res.statusCode ?? 0, path));
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) req.destroy(new Error('response too large'));
            else chunks.push(chunk);
          });
          res.on('end', () => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
            } catch {
              reject(new Error(`ProPresenter sent invalid JSON for ${path}`));
            }
          });
          res.on('error', reject);
        },
      );
      req.on('timeout', () => req.destroy(new Error(`timed out waiting for ${path}`)));
      req.on('error', reject);
      req.end();
    });
  }
}

export interface StreamHandlers {
  /** The response headers arrived: `ok` is false for a non-2xx status. */
  onResponse(status: number): void;
  onData(chunk: Buffer): void;
  /** The stream ended (`error` set when it broke); called at most once, never after `abort`. */
  onEnd(error?: Error): void;
}

/**
 * `POST /v1/status/updates`: the chunked update stream. No timeouts here (it is quiet while
 * nothing changes; the link checks that the machine still answers). Returns a function that aborts it silently.
 */
export function openUpdateStream(
  endpoint: Endpoint,
  endpoints: readonly string[],
  handlers: StreamHandlers,
): () => void {
  const body = JSON.stringify(endpoints);
  let aborted = false;
  let ended = false;
  const finish = (error?: Error): void => {
    if (aborted || ended) return;
    ended = true;
    handlers.onEnd(error);
  };
  const req = request(
    {
      host: hostname(endpoint.host),
      port: endpoint.port,
      path: '/v1/status/updates',
      method: 'POST',
      agent: false,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        accept: 'application/json',
      },
    },
    (res: IncomingMessage) => {
      const status = res.statusCode ?? 0;
      handlers.onResponse(status);
      if (status < 200 || status >= 300) {
        res.resume();
        finish(new HttpStatusError(status, '/v1/status/updates'));
        return;
      }
      res.on('data', (chunk: Buffer) => {
        if (!aborted) handlers.onData(chunk);
      });
      res.on('end', () => finish(new Error('ProPresenter closed the update stream')));
      res.on('close', () => finish(new Error('ProPresenter closed the update stream')));
      res.on('error', (error) => finish(error));
    },
  );
  req.on('error', (error) => finish(error));
  req.setNoDelay(true);
  req.setSocketKeepAlive(true, 10_000);
  req.end(body);
  return () => {
    aborted = true;
    req.destroy();
  };
}
