import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  isInitializeRequest,
} from '@modelcontextprotocol/sdk/types.js';
import { BeaconError, hasPermission, toBeaconError } from '@beacon/core';
import type { Actor, LimitHit, ShowChangeEvent } from '@beacon/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { TokenBucketLimiter } from '../commands/rate-limit.js';
import type { RouteDeps } from '../http/deps.js';
import { createContext } from '../services.js';
import { generatedTools } from './generated.js';
import { MCP_INSTRUCTIONS } from './instructions.js';
import { PROMPTS, findPrompt } from './prompts.js';
import { RESOURCE_MIME, RESOURCE_TEMPLATES, listResources, readResource } from './resources.js';
import { errorResult, okResult } from './results.js';
import type { CallResult } from './results.js';
import { pcoTools } from './tools-pco.js';
import { playbackTools } from './tools-playback.js';
import { readTools } from './tools-read.js';
import { writeTools } from './tools-write.js';
import type { McpTool, ToolEnv } from './types.js';

export const MCP_PATH = '/mcp';

/** Largest request body the endpoint accepts. */
export const MCP_MAX_BODY_BYTES = 1024 * 1024;
/** Open sessions per token; the oldest is closed when a new one would exceed this. */
export const MCP_MAX_SESSIONS_PER_TOKEN = 10;
/** A session nobody has used for this long is closed. */
export const MCP_SESSION_IDLE_MS = 30 * 60_000;

export interface McpGatewayOptions {
  /** Server version reported at `initialize`. */
  version: string;
  /** Idle session timeout (tests shorten it). */
  sessionIdleMs?: number;
}

export interface McpGateway {
  /** Open MCP sessions. */
  sessionCount(): number;
  /** Close every session (and so their streams). */
  closeAll(): Promise<void>;
}

interface Session {
  id: string;
  tokenId: string;
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  lastSeen: number;
  createdAt: number;
}

/** JSON-RPC style error body for failures that happen before a message reaches the protocol layer. */
function rpcError(
  reply: FastifyReply,
  status: number,
  message: string,
  code: number = ErrorCode.InvalidRequest,
  beaconCode?: string,
): FastifyReply {
  return reply
    .code(status)
    .type('application/json')
    .send({
      jsonrpc: '2.0',
      error: { code, message, ...(beaconCode ? { data: { code: beaconCode } } : {}) },
      id: null,
    });
}

const isLoopbackName = (hostname: string): boolean =>
  hostname === 'localhost' || hostname.endsWith('.localhost');

/**
 * DNS-rebinding protection for browser-originated requests (MCP spec: servers must validate
 * `Origin`). Requests without an `Origin` header (every normal MCP client) pass. With one it
 * must be listed in `mcp.allowedOrigins`, or be this server's own origin reached through a
 * loopback name or an IP address (a rebound hostname cannot be an IP literal).
 */
export function originAllowed(
  origin: string,
  hostHeader: string | undefined,
  allowed: readonly string[],
  boundHost: string,
): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (allowed.includes(url.origin)) return true;
  if (url.host !== hostHeader) return false;
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  return isLoopbackName(hostname) || isIP(hostname) !== 0 || hostname === boundHost;
}

/** Map a Beacon error to a JSON-RPC error for resource and prompt requests. */
function toMcpError(error: unknown): McpError {
  if (error instanceof McpError) return error;
  const e = toBeaconError(error);
  const code =
    e.code === 'NOT_FOUND'
      ? -32002
      : e.code === 'VALIDATION'
        ? ErrorCode.InvalidParams
        : e.code === 'INTERNAL'
          ? ErrorCode.InternalError
          : ErrorCode.InvalidRequest;
  return new McpError(code, e.message, { code: e.code });
}

/** The actor a call runs as, from the `AuthInfo` the HTTP layer attached to the request. */
function actorOf(authInfo: AuthInfo | undefined): Actor {
  const actor = authInfo?.extra?.['actor'] as Actor | undefined;
  if (!actor) throw new McpError(ErrorCode.InvalidRequest, 'Not authenticated');
  return actor;
}

/**
 * Mount the MCP server (SPEC §11): Streamable HTTP at `/mcp`, authenticated with an API token.
 *
 * Every call runs as the token with `via: 'mcp'`, so permissions, Show Lock, audit (with the
 * token id), per-token undo and review all apply exactly as for any other client. Sessions
 * (`Mcp-Session-Id`) are bound to the token that opened them.
 */
export function registerMcp(
  app: FastifyInstance,
  deps: RouteDeps,
  options: McpGatewayOptions,
): McpGateway {
  const { services, registry } = deps;
  const settings = services.system.settings;
  const idleMs = options.sessionIdleMs ?? MCP_SESSION_IDLE_MS;

  // ---- tools ---------------------------------------------------------------------------------

  const tools: McpTool[] = [
    ...readTools,
    ...writeTools,
    ...pcoTools,
    ...playbackTools,
    ...generatedTools(registry),
  ];
  const toolsByName = new Map<string, McpTool>();
  for (const tool of tools) {
    if (toolsByName.has(tool.name)) throw new Error(`duplicate MCP tool "${tool.name}"`);
    toolsByName.set(tool.name, tool);
  }
  const visibleTo = (actor: Actor): McpTool[] =>
    tools.filter((t) => t.requires.every((p) => hasPermission(actor, p)));

  // ---- rate limit (per token) ------------------------------------------------------------------

  let limiter = new TokenBucketLimiter({ capacity: 1, refillPerSec: 1, now: services.now });
  let limiterPerMinute = 0;
  const takeToken = (tokenId: string): void => {
    const perMinute = settings.get('mcp.rateLimitPerMinute');
    if (perMinute !== limiterPerMinute) {
      limiterPerMinute = perMinute;
      limiter = new TokenBucketLimiter({
        capacity: perMinute,
        refillPerSec: perMinute / 60,
        now: services.now,
      });
    }
    const result = limiter.take(tokenId);
    if (!result.ok) {
      throw BeaconError.rateLimited(
        `Rate limit exceeded: this token may make ${perMinute} MCP calls per minute`,
        { retryAfterMs: result.retryAfterMs },
      );
    }
  };

  // ---- one protocol server per session -----------------------------------------------------------

  const envFor = (actor: Actor, requestId: string, limitHits: LimitHit[]): ToolEnv => {
    const runWithSummary: ToolEnv['runWithSummary'] = async <T>(name: string, input: unknown) => {
      const ctx = createContext(services, actor, requestId);
      const output = (await registry.execute(name, input, ctx)) as T;
      limitHits.push(...ctx.limitHits);
      return { output, summary: ctx.recorder.summary };
    };
    return {
      services,
      registry,
      actor,
      requestId,
      run: async <T>(name: string, input: unknown) => (await runWithSummary<T>(name, input)).output,
      runWithSummary,
    };
  };

  const createProtocolServer = (): McpServer => {
    const mcp = new McpServer(
      { name: 'beacon', title: 'Beacon Lighting Control', version: options.version },
      {
        instructions: MCP_INSTRUCTIONS,
        capabilities: { tools: { listChanged: false }, resources: {}, prompts: {} },
      },
    );
    const server = mcp.server;

    server.setRequestHandler(ListToolsRequestSchema, (_request, extra) => {
      const actor = actorOf(extra.authInfo);
      return {
        tools: visibleTo(actor).map((t) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: t.inputSchema as { type: 'object'; [key: string]: unknown },
          ...(t.outputSchema
            ? { outputSchema: t.outputSchema as { type: 'object'; [key: string]: unknown } }
            : {}),
          annotations: t.annotations,
        })),
      };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallResult> => {
      const actor = actorOf(extra.authInfo);
      const tool = toolsByName.get(request.params.name);
      if (!tool) {
        throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${request.params.name}`);
      }
      try {
        takeToken(actor.id);
        const missing = tool.requires.filter((p) => !hasPermission(actor, p));
        if (missing.length > 0) {
          throw BeaconError.forbidden(
            `Tool "${tool.name}" needs the "${missing.join('", "')}" permission, which this token does not have`,
          );
        }
        const limitHits: LimitHit[] = [];
        const output = await tool.call(
          request.params.arguments ?? {},
          envFor(actor, String(extra.requestId), limitHits),
        );
        return okResult(output, limitHits);
      } catch (error) {
        return errorResult(error);
      }
    });

    server.setRequestHandler(ListResourcesRequestSchema, (_request, extra) => ({
      resources: listResources(services, actorOf(extra.authInfo)),
    }));
    server.setRequestHandler(ListResourceTemplatesRequestSchema, (_request, extra) => ({
      resourceTemplates: hasPermission(actorOf(extra.authInfo), 'show.view')
        ? RESOURCE_TEMPLATES.map((t) => ({ ...t }))
        : [],
    }));
    server.setRequestHandler(ReadResourceRequestSchema, (request, extra) => {
      const actor = actorOf(extra.authInfo);
      try {
        takeToken(actor.id);
        const value = readResource(services, actor, request.params.uri);
        return {
          contents: [
            {
              uri: request.params.uri,
              mimeType: RESOURCE_MIME,
              text: JSON.stringify(value, null, 2),
            },
          ],
        };
      } catch (error) {
        throw toMcpError(error);
      }
    });

    server.setRequestHandler(ListPromptsRequestSchema, () => ({
      prompts: PROMPTS.map((p) => ({
        name: p.name,
        title: p.title,
        description: p.description,
        arguments: p.arguments,
      })),
    }));
    server.setRequestHandler(GetPromptRequestSchema, (request, extra) => {
      const actor = actorOf(extra.authInfo);
      try {
        takeToken(actor.id);
        return findPrompt(request.params.name).build(request.params.arguments ?? {});
      } catch (error) {
        throw toMcpError(error);
      }
    });
    return mcp;
  };

  // ---- sessions ------------------------------------------------------------------------------------

  const sessions = new Map<string, Session>();

  const closeSession = async (session: Session): Promise<void> => {
    sessions.delete(session.id);
    try {
      await session.server.close();
    } catch {
      // Closing a half-open transport must never throw into the caller.
    }
  };

  const closeAll = async (): Promise<void> => {
    await Promise.all([...sessions.values()].map(closeSession));
  };

  const sweep = setInterval(
    () => {
      const cutoff = services.now() - idleMs;
      for (const session of [...sessions.values()]) {
        if (session.lastSeen < cutoff) void closeSession(session);
      }
    },
    Math.min(60_000, Math.max(1000, idleMs / 4)),
  );
  sweep.unref();

  // Turning MCP off, or revoking a token, ends the sessions it concerns.
  const unsubscribe = services.bus.subscribe((event) => {
    if (event.topic !== 'show.changes') return;
    const change = event.data as ShowChangeEvent;
    if (change.entity === 'settings' && !settings.get('mcp.enabled')) void closeAll();
    if (change.entity === 'token' && change.op === 'update') {
      for (const session of [...sessions.values()]) {
        if (change.ids.includes(session.tokenId)) void closeSession(session);
      }
    }
  });

  app.addHook('onClose', async () => {
    clearInterval(sweep);
    unsubscribe();
    await closeAll();
  });

  // ---- HTTP ----------------------------------------------------------------------------------------

  const authenticate = (
    request: FastifyRequest,
  ): { actor: Actor; tokenId: string } | { status: number; message: string } => {
    const auth = request.beaconAuth;
    if (auth?.token) {
      return { actor: { ...auth.actor, via: 'mcp' }, tokenId: auth.token.id };
    }
    if (request.beaconAuthError) {
      return { status: 401, message: request.beaconAuthError.message };
    }
    if (auth?.sessionIdHash || request.headers.cookie) {
      return {
        status: 401,
        message:
          'The MCP endpoint only accepts API tokens, not browser sessions or cookies. Create a token in Beacon (Admin > API tokens) and send it as "Authorization: Bearer bcn_...".',
      };
    }
    return {
      status: 401,
      message:
        'Authentication required. Send a Beacon API token as "Authorization: Bearer bcn_..." (create one in Beacon under Admin > API tokens).',
    };
  };

  const handle = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply | void> => {
    if (!settings.get('mcp.enabled')) {
      void closeAll();
      return rpcError(
        reply,
        404,
        'The MCP server is turned off on this Beacon (setting "mcp.enabled"). Ask an administrator to turn it on.',
        ErrorCode.InvalidRequest,
        'NOT_FOUND',
      );
    }

    const origin = request.headers.origin;
    if (
      origin !== undefined &&
      !originAllowed(
        origin,
        request.headers.host,
        settings.get('mcp.allowedOrigins'),
        settings.get('network.host'),
      )
    ) {
      return rpcError(
        reply,
        403,
        `Origin "${origin}" is not allowed to use the MCP endpoint. Browser-based clients must be listed in the "mcp.allowedOrigins" setting.`,
        ErrorCode.InvalidRequest,
        'FORBIDDEN',
      );
    }

    const auth = authenticate(request);
    if ('status' in auth) {
      void reply.header('www-authenticate', 'Bearer realm="Beacon MCP"');
      return rpcError(reply, auth.status, auth.message, ErrorCode.InvalidRequest, 'UNAUTHORIZED');
    }

    const raw = request.raw as IncomingMessage & { auth?: AuthInfo };
    raw.auth = { token: '', clientId: auth.tokenId, scopes: [], extra: { actor: auth.actor } };

    const header = request.headers['mcp-session-id'];
    const sessionId = Array.isArray(header) ? header[0] : header;

    if (sessionId) {
      const session = sessions.get(sessionId);
      // A session id is only valid for the token that opened it (and looks unknown otherwise).
      if (!session || session.tokenId !== auth.tokenId) {
        return rpcError(
          reply,
          404,
          'Session not found: it has ended or never existed. Start a new session with initialize.',
          -32001,
          'NOT_FOUND',
        );
      }
      session.lastSeen = services.now();
      reply.hijack();
      await session.transport.handleRequest(raw, reply.raw, request.body);
      return;
    }

    if (request.method !== 'POST') {
      return rpcError(
        reply,
        400,
        'Missing Mcp-Session-Id header. Start a session with an initialize request first.',
      );
    }
    const body = request.body;
    const isInit = Array.isArray(body)
      ? body.some((m) => isInitializeRequest(m))
      : isInitializeRequest(body);
    if (!isInit) {
      return rpcError(
        reply,
        400,
        'Missing Mcp-Session-Id header. Send an initialize request first (POST /mcp), then include the returned Mcp-Session-Id.',
      );
    }

    // New session: bounded per token.
    const mine = [...sessions.values()]
      .filter((s) => s.tokenId === auth.tokenId)
      .sort((a, b) => a.createdAt - b.createdAt);
    while (mine.length >= MCP_MAX_SESSIONS_PER_TOKEN) await closeSession(mine.shift() as Session);

    const server = createProtocolServer();
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, {
          id,
          tokenId: auth.tokenId,
          transport,
          server,
          lastSeen: services.now(),
          createdAt: services.now(),
        });
      },
      onsessionclosed: (id) => {
        sessions.delete(id);
      },
      maxRequestBodySize: MCP_MAX_BODY_BYTES,
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    await server.connect(transport);
    reply.hijack();
    await transport.handleRequest(raw, reply.raw, body);
  };

  app.route({
    method: ['GET', 'POST', 'DELETE'],
    url: MCP_PATH,
    bodyLimit: MCP_MAX_BODY_BYTES,
    errorHandler: (error, _request, reply) => {
      const status =
        error instanceof BeaconError
          ? error.httpStatus
          : ((error as { statusCode?: number }).statusCode ?? 500);
      const message =
        status === 413
          ? `Request body too large (limit ${MCP_MAX_BODY_BYTES} bytes)`
          : status === 415
            ? 'MCP requests must be sent as application/json'
            : error instanceof BeaconError
              ? error.message
              : status >= 500
                ? 'Internal error'
                : error.message;
      void rpcError(
        reply,
        status >= 400 ? status : 500,
        message,
        status >= 500 ? ErrorCode.InternalError : ErrorCode.InvalidRequest,
      );
    },
    handler: async (request, reply) => {
      try {
        return await handle(request, reply);
      } catch (error) {
        request.log.error({ err: error }, 'mcp request failed');
        if (reply.sent) return;
        if (reply.raw.headersSent) {
          reply.raw.end();
          return;
        }
        return rpcError(reply, 500, 'Internal error', ErrorCode.InternalError);
      }
    },
  });

  return { sessionCount: () => sessions.size, closeAll };
}
