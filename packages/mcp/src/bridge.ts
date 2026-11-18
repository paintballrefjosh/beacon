import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

export interface BridgeOptions {
  /** Beacon's MCP endpoint, e.g. `http://beacon.local:3000/mcp`. */
  url: URL;
  /** The API token (`bcn_...`). Sent as a bearer token; never logged. */
  token: string;
  /** The local side, normally `StdioServerTransport`. */
  local: Transport;
  /** Diagnostics for the person running the client (stderr). Tokens are redacted. */
  log?: (message: string) => void;
  /** Custom fetch (tests). */
  fetch?: FetchLike;
  /** Reconnect attempts for dropped event streams, passed to the HTTP transport. */
  maxStreamRetries?: number;
}

const REINIT_ID = 'beacon-mcp-reinit';
const REINIT_TIMEOUT_MS = 30_000;
const INTERNAL_ERROR = -32603;

const isRequest = (
  m: JSONRPCMessage,
): m is JSONRPCMessage & { id: string | number; method: string } => 'method' in m && 'id' in m;

/**
 * A transparent bridge between a local stdio MCP client and Beacon's Streamable HTTP endpoint.
 *
 * Messages are forwarded unchanged in both directions, so everything Beacon offers (tools,
 * resources, prompts, notifications) reaches the client without the shim knowing about it. The
 * shim adds what stdio clients cannot do themselves: it keeps the `Mcp-Session-Id`, follows
 * the server's event stream (and resumes it when it drops), and starts a fresh session when
 * Beacon has restarted or expired the old one, replaying `initialize` so the client never
 * notices.
 */
export class Bridge {
  readonly #options: BridgeOptions;
  #remote: StreamableHTTPClientTransport;
  #initRequest: JSONRPCMessage | undefined;
  #initializedNotification: JSONRPCMessage | undefined;
  #reinitializing: Promise<void> | undefined;
  #reinitResolve: (() => void) | undefined;
  #closed = false;
  readonly #closedPromise: Promise<void>;
  #markClosed: () => void = () => undefined;

  constructor(options: BridgeOptions) {
    this.#options = options;
    this.#closedPromise = new Promise<void>((resolve) => {
      this.#markClosed = resolve;
    });
    this.#remote = this.#newRemote();
  }

  /** Remove the token from anything that might be printed. */
  redact(text: string): string {
    return text.split(this.#options.token).join('[token]');
  }

  #log(message: string): void {
    this.#options.log?.(`beacon-mcp: ${this.redact(message)}`);
  }

  #newRemote(): StreamableHTTPClientTransport {
    const remote = new StreamableHTTPClientTransport(this.#options.url, {
      requestInit: { headers: { authorization: `Bearer ${this.#options.token}` } },
      reconnectionOptions: {
        maxRetries: this.#options.maxStreamRetries ?? 10,
        initialReconnectionDelay: 500,
        maxReconnectionDelay: 15_000,
        reconnectionDelayGrowFactor: 1.8,
      },
      ...(this.#options.fetch ? { fetch: this.#options.fetch } : {}),
    });
    remote.onmessage = (message) => this.#fromRemote(message);
    remote.onerror = (error) => this.#log(`connection problem: ${error.message}`);
    remote.onclose = () => {
      if (!this.#closed && remote === this.#remote) {
        this.#log('the connection to Beacon was closed');
        void this.close();
      }
    };
    return remote;
  }

  async start(): Promise<void> {
    const local = this.#options.local;
    local.onmessage = (message) => void this.#toRemote(message);
    local.onerror = (error) => this.#log(`stdio problem: ${error.message}`);
    local.onclose = () => {
      void this.close();
    };
    await this.#remote.start();
    await local.start();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    try {
      if (this.#remote.sessionId) await this.#remote.terminateSession();
    } catch {
      // The session may already be gone.
    }
    await this.#remote.close().catch(() => undefined);
    await this.#options.local.close().catch(() => undefined);
    this.#markClosed();
  }

  /** Resolves once the bridge has shut down (the client left or the connection ended). */
  whenClosed(): Promise<void> {
    return this.#closedPromise;
  }

  // ---- client -> Beacon ----------------------------------------------------------------------------

  async #toRemote(message: JSONRPCMessage): Promise<void> {
    if (isInitializeRequest(message)) this.#initRequest = message;
    else if ('method' in message && message.method === 'notifications/initialized') {
      this.#initializedNotification = message;
    }
    try {
      if (this.#reinitializing) await this.#reinitializing;
      try {
        await this.#remote.send(message);
      } catch (error) {
        if (!this.#sessionLost(error, message)) throw error;
        this.#log('the Beacon session ended (restarted or expired); starting a new one');
        await this.#reinitialize();
        await this.#remote.send(message);
      }
    } catch (error) {
      await this.#fail(message, error);
    }
  }

  #sessionLost(error: unknown, message: JSONRPCMessage): boolean {
    return (
      error instanceof StreamableHTTPError &&
      error.code === 404 &&
      this.#initRequest !== undefined &&
      !isInitializeRequest(message)
    );
  }

  /** Tell the client a request failed (a notification just gets logged). */
  async #fail(message: JSONRPCMessage, error: unknown): Promise<void> {
    const text = error instanceof Error ? error.message : String(error);
    const code = error instanceof StreamableHTTPError ? error.code : undefined;
    const hint =
      code === 401
        ? ' Check the API token (Beacon > Admin > API tokens): it may be wrong, revoked or expired.'
        : code === 404
          ? ' Is the MCP server enabled in Beacon (setting "mcp.enabled") and the URL correct?'
          : '';
    const reason = this.redact(`Could not reach Beacon: ${text}.${hint}`);
    this.#log(reason);
    if (isRequest(message)) {
      await this.#options.local
        .send({ jsonrpc: '2.0', id: message.id, error: { code: INTERNAL_ERROR, message: reason } })
        .catch(() => undefined);
    }
  }

  // ---- Beacon -> client ----------------------------------------------------------------------------

  #fromRemote(message: JSONRPCMessage): void {
    if ('id' in message && message.id === REINIT_ID && !('method' in message)) {
      // The replayed initialize: learn the version for the next requests, keep it from the client.
      const result = (message as { result?: { protocolVersion?: string } }).result;
      if (result?.protocolVersion) this.#remote.setProtocolVersion?.(result.protocolVersion);
      this.#reinitResolve?.();
      return;
    }
    if (
      'id' in message &&
      !('method' in message) &&
      this.#initRequest &&
      'id' in this.#initRequest
    ) {
      if (message.id === this.#initRequest.id) {
        const result = (message as { result?: { protocolVersion?: string } }).result;
        if (result?.protocolVersion) this.#remote.setProtocolVersion?.(result.protocolVersion);
      }
    }
    this.#options.local.send(message).catch((error: unknown) => {
      this.#log(
        `could not write to the client: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  // ---- new session after a restart --------------------------------------------------------------

  #reinitialize(): Promise<void> {
    this.#reinitializing ??= (async () => {
      try {
        const old = this.#remote;
        this.#remote = this.#newRemote();
        old.onclose = undefined;
        await old.close().catch(() => undefined);
        await this.#remote.start();
        const done = new Promise<void>((resolve, reject) => {
          this.#reinitResolve = resolve;
          setTimeout(
            () => reject(new Error('timed out starting a new session')),
            REINIT_TIMEOUT_MS,
          ).unref();
        });
        await this.#remote.send({
          ...(this.#initRequest as object),
          id: REINIT_ID,
        } as JSONRPCMessage);
        await done;
        if (this.#initializedNotification) await this.#remote.send(this.#initializedNotification);
      } finally {
        this.#reinitializing = undefined;
        this.#reinitResolve = undefined;
      }
    })();
    return this.#reinitializing;
  }
}
