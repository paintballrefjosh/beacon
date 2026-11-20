// A copy of apps/server/test/mock-propresenter.ts for the browser specs (e2e does not import
// from the server's tests). Keep the two in step by hand.
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

export interface MockSlide {
  text?: string;
  label?: string;
}
export interface MockGroup {
  name: string;
  slides: MockSlide[];
}
export interface MockPresentation {
  uuid: string;
  name: string;
  groups: MockGroup[];
}

export interface MockOptions {
  /** Serve `POST /v1/status/updates` (default true; false answers 404 like an older build). */
  stream?: boolean;
  version?: string;
  /** Write each stream message in pieces of this many bytes (tests chunk-boundary parsing). */
  pieceBytes?: number;
  /** Text between stream messages (default CRLF CRLF). */
  delimiter?: string;
}

/**
 * A stand-in for the ProPresenter 7 network API: `GET /version`,
 * `GET /v1/presentation/{active|slide_index|<uuid>}` and the chunked `POST /v1/status/updates`
 * stream, over a real local HTTP server. The shapes follow the documentation as far as it is
 * known (see `integrations/propresenter/protocol.ts`).
 */
export class MockProPresenter {
  readonly presentations = new Map<string, MockPresentation>();
  /** Every request received, `"GET /version"`. */
  readonly requests: string[] = [];
  readonly options: Required<MockOptions>;
  #active: string | null = null;
  #index: number | null = null;
  #server: Server | undefined;
  readonly #streams = new Set<ServerResponse>();
  readonly #sockets = new Set<Socket>();
  /** While true, every request is answered 500 (simulates a machine that is up but unwell). */
  failing = false;
  port = 0;

  constructor(options: MockOptions = {}) {
    this.options = {
      stream: true,
      version: '7.16.0',
      pieceBytes: 0,
      delimiter: '\r\n\r\n',
      ...options,
    };
  }

  add(presentation: MockPresentation): this {
    this.presentations.set(presentation.uuid, presentation);
    return this;
  }

  get streamCount(): number {
    return this.#streams.size;
  }

  async listen(port = 0): Promise<number> {
    const server = createServer((req, res) => this.#handle(req, res));
    server.on('connection', (socket) => {
      this.#sockets.add(socket);
      socket.on('close', () => this.#sockets.delete(socket));
    });
    this.#server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    this.port = (server.address() as AddressInfo).port;
    return this.port;
  }

  /** Stop answering and drop every connection. The port can be re-opened with `listen(port)`. */
  async close(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    this.#streams.clear();
    for (const socket of this.#sockets) socket.destroy();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Drop the update streams but keep serving (a network blip). */
  dropStreams(): void {
    for (const res of this.#streams) res.socket?.destroy();
    this.#streams.clear();
  }

  // ---- state -------------------------------------------------------------------------------

  /** Select a slide without telling stream clients (a poller finds it). */
  select(uuid: string | null, index: number | null): void {
    this.#active = uuid;
    this.#index = uuid === null ? null : index;
  }

  /** The operator clicks a slide: state changes and stream clients are told. */
  async setSlide(uuid: string, index: number, opts: { announcePresentation?: boolean } = {}) {
    const changed = this.#active !== uuid;
    this.select(uuid, index);
    if (changed && opts.announcePresentation) {
      await this.#broadcast('presentation/active', this.#activeBody());
    }
    await this.#broadcast('presentation/slide_index', this.#slideIndexBody());
  }

  /** A presentation becomes active without a slide selected yet. */
  async setActive(uuid: string | null): Promise<void> {
    this.#active = uuid;
    this.#index = null;
    await this.#broadcast('presentation/active', this.#activeBody());
  }

  /** Re-send the current slide index (the same slide re-sent). */
  async resend(): Promise<void> {
    await this.#broadcast('presentation/slide_index', this.#slideIndexBody());
  }

  /** Write raw text to every stream client (tests of odd framing). */
  async writeRaw(text: string): Promise<void> {
    for (const res of this.#streams) await this.#write(res, text);
  }

  // ---- HTTP --------------------------------------------------------------------------------

  #ref(uuid: string): { uuid: string; name: string; index: number } {
    const p = this.presentations.get(uuid);
    return { uuid, name: p?.name ?? '', index: 0 };
  }

  #slideIndexBody(): unknown {
    if (this.#active === null) return { presentation_index: null };
    return {
      presentation_index: { index: this.#index, presentation_id: this.#ref(this.#active) },
    };
  }

  #presentationBody(uuid: string): unknown {
    const p = this.presentations.get(uuid);
    if (!p) return undefined;
    return {
      presentation: {
        id: this.#ref(uuid),
        groups: p.groups.map((g) => ({
          name: g.name,
          color: null,
          slides: g.slides.map((s) => ({
            enabled: true,
            notes: '',
            text: s.text ?? '',
            label: s.label ?? '',
            size: { width: 1920, height: 1080 },
          })),
        })),
        has_timeline: false,
        destination: 'presentation',
      },
    };
  }

  #activeBody(): unknown {
    return this.#active === null ? { presentation: null } : this.#presentationBody(this.#active);
  }

  #json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  #handle(req: IncomingMessage, res: ServerResponse): void {
    const url = req.url ?? '';
    this.requests.push(`${req.method} ${url}`);
    if (this.failing) {
      res.writeHead(500).end();
      return;
    }
    if (req.method === 'GET' && url === '/version') {
      this.#json(res, 200, {
        api_version: 'v1',
        name: 'ProPresenter',
        platform: 'mac',
        version: this.options.version,
      });
      return;
    }
    if (req.method === 'GET' && url === '/v1/presentation/slide_index') {
      this.#json(res, 200, this.#slideIndexBody());
      return;
    }
    if (req.method === 'GET' && url === '/v1/presentation/active') {
      this.#json(res, 200, this.#activeBody());
      return;
    }
    const byUuid = /^\/v1\/presentation\/([^/?]+)$/.exec(url);
    if (req.method === 'GET' && byUuid) {
      const body = this.#presentationBody(decodeURIComponent(byUuid[1] as string));
      if (body) this.#json(res, 200, body);
      else this.#json(res, 404, { error: 'not found' });
      return;
    }
    if (req.method === 'POST' && url === '/v1/status/updates' && this.options.stream) {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.flushHeaders();
        this.#streams.add(res);
        res.on('close', () => this.#streams.delete(res));
      });
      return;
    }
    this.#json(res, 404, { error: 'not found' });
  }

  async #broadcast(url: string, data: unknown): Promise<void> {
    const text = JSON.stringify({ url, data }) + this.options.delimiter;
    for (const res of [...this.#streams]) await this.#write(res, text);
  }

  async #write(res: ServerResponse, text: string): Promise<void> {
    const size = this.options.pieceBytes;
    const pieces = size > 0 ? (text.match(new RegExp(`[\\s\\S]{1,${size}}`, 'g')) ?? []) : [text];
    for (const piece of pieces) {
      await new Promise<void>((resolve) => {
        if (res.destroyed) return resolve();
        res.write(piece, () => resolve());
      });
      // Give the socket a turn so pieces really arrive as separate chunks.
      if (size > 0) await new Promise((resolve) => setTimeout(resolve, 1));
    }
  }
}
