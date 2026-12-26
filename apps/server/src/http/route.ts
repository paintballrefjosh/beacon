import { BeaconError, hasPermission, issuesFromZod } from '@beacon/core';
import type { Actor, Permission } from '@beacon/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { Authenticated } from '../auth/auth-service.js';

export const API_PREFIX = '/api/v1';
export const SESSION_COOKIE = 'beacon_session';

/**
 * The session cookie's name for a request. HTTPS has its own: a browser does not let an HTTP page
 * replace a cookie that was set over HTTPS, so with one name nobody could sign in over HTTP
 * after HTTPS was used on the same address.
 */
export const sessionCookieName = (request: FastifyRequest): string =>
  request.protocol === 'https' ? `${SESSION_COOKIE}_https` : SESSION_COOKIE;

declare module 'fastify' {
  interface FastifyRequest {
    /** Credentials resolved for this request, if any (see `authenticateRequest`). */
    beaconAuth: Authenticated | null;
    /** Why a presented credential was rejected (bad/revoked/expired token). */
    beaconAuthError: BeaconError | null;
  }
}

/**
 * Who may call a route:
 * - `public`: anyone;
 * - `loopback`: anyone connecting from this machine (first-run setup);
 * - `authenticated`: any signed-in user or token;
 * - `{ permission }`: an actor holding that permission.
 */
export type RouteAuth = 'public' | 'loopback' | 'authenticated' | { permission: Permission };

type Out<T> = T extends z.ZodType ? z.output<T> : undefined;

export interface RouteContext<P, Q, B> {
  request: FastifyRequest;
  reply: FastifyReply;
  /** `null` only on `public` and `loopback` routes. */
  actor: Actor | null;
  auth: Authenticated | null;
  params: P;
  query: Q;
  body: B;
}

export interface RouteSpec<
  P extends z.ZodType | undefined,
  Q extends z.ZodType | undefined,
  B extends z.ZodType | undefined,
  R extends z.ZodType | undefined,
> {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Path relative to `/api/v1`, Fastify style (`/shows/:id`). */
  path: string;
  summary: string;
  description?: string;
  tags: string[];
  auth: RouteAuth;
  params?: P;
  query?: Q;
  body?: B;
  /**
   * Content types of a raw (non-JSON) request body that the handler reads from `request.body`
   * itself (file uploads). Documented in OpenAPI as binary; no schema validation is applied.
   */
  rawBody?: string[];
  /** Largest request body in bytes, when the server's default is too small. */
  bodyLimit?: number;
  /** Success body schema (documentation, and the output when no `status` override). */
  response?: R;
  /** Success status. Default 200; use 204 for no content. */
  status?: number;
  /** Extra documented responses. */
  responses?: Record<number, string>;
  /** Not listed in the OpenAPI document. */
  hidden?: boolean;
  handler(ctx: RouteContext<Out<P>, Out<Q>, Out<B>>): unknown;
}

/** A route with its types erased, as stored and mounted. */
export interface RouteDef {
  method: RouteSpec<undefined, undefined, undefined, undefined>['method'];
  url: string;
  path: string;
  summary: string;
  description?: string | undefined;
  tags: string[];
  auth: RouteAuth;
  params?: z.ZodType | undefined;
  query?: z.ZodType | undefined;
  body?: z.ZodType | undefined;
  rawBody?: string[] | undefined;
  bodyLimit?: number | undefined;
  response?: z.ZodType | undefined;
  status: number;
  responses: Record<number, string>;
  hidden: boolean;
  run(request: FastifyRequest, reply: FastifyReply): Promise<void>;
}

export function parseWith<S extends z.ZodType>(
  schema: S,
  data: unknown,
  what: string,
): z.output<S> {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw BeaconError.validation(`Invalid ${what}`, issuesFromZod(result.error));
  }
  return result.data;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** Is the TCP peer this machine? (Never consults forwarded headers.) */
export function isLoopback(request: FastifyRequest): boolean {
  return LOOPBACK.has(request.socket.remoteAddress ?? '');
}

/** A browser cookie session must come from our own origin (defence in depth over SameSite). */
export function isSameOrigin(request: FastifyRequest): boolean {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Resolve the actor for a request according to a route's auth rule, or throw. */
export function authorize(request: FastifyRequest, rule: RouteAuth): Actor | null {
  if (rule === 'public') return null;
  if (rule === 'loopback') {
    if (!isLoopback(request)) {
      throw BeaconError.forbidden('This endpoint is only available from the server machine');
    }
    return null;
  }
  const auth = request.beaconAuth;
  if (!auth) throw request.beaconAuthError ?? BeaconError.unauthorized();
  if (auth.sessionIdHash && !SAFE_METHODS.has(request.method) && !isSameOrigin(request)) {
    throw BeaconError.forbidden('Cross-origin request rejected');
  }
  if (rule !== 'authenticated' && !hasPermission(auth.actor, rule.permission)) {
    throw BeaconError.forbidden(`Missing permission "${rule.permission}"`);
  }
  return auth.actor;
}

export function defineRoute<
  P extends z.ZodType | undefined = undefined,
  Q extends z.ZodType | undefined = undefined,
  B extends z.ZodType | undefined = undefined,
  R extends z.ZodType | undefined = undefined,
>(spec: RouteSpec<P, Q, B, R>): RouteDef {
  const status = spec.status ?? 200;
  return {
    method: spec.method,
    url: API_PREFIX + spec.path,
    path: spec.path,
    summary: spec.summary,
    description: spec.description,
    tags: spec.tags,
    auth: spec.auth,
    params: spec.params,
    query: spec.query,
    body: spec.body,
    rawBody: spec.rawBody,
    bodyLimit: spec.bodyLimit,
    response: spec.response,
    status,
    responses: spec.responses ?? {},
    hidden: spec.hidden ?? false,
    async run(request, reply) {
      const actor = authorize(request, spec.auth);
      const params = (
        spec.params ? parseWith(spec.params, request.params, 'path parameters') : undefined
      ) as Out<P>;
      const query = (
        spec.query ? parseWith(spec.query, request.query, 'query string') : undefined
      ) as Out<Q>;
      const body = (
        spec.body ? parseWith(spec.body, request.body ?? {}, 'request body') : undefined
      ) as Out<B>;
      const result: unknown = await spec.handler({
        request,
        reply,
        actor,
        auth: request.beaconAuth,
        params,
        query,
        body,
      });
      if (reply.sent) return;
      reply.status(status);
      if (status === 204 || result === undefined) await reply.send();
      else await reply.send(result);
    },
  };
}

/** Largest body of a route that takes no upload and names no limit of its own. */
const DEFAULT_BODY_BYTES = 1024 * 1024;

export function mountRoutes(app: FastifyInstance, routes: readonly RouteDef[]): void {
  for (const route of routes) {
    app.route({
      method: route.method,
      url: route.url,
      // Only upload routes may use the (large) limits of the content-type parsers.
      ...(route.bodyLimit === undefined && route.rawBody
        ? {}
        : { bodyLimit: route.bodyLimit ?? DEFAULT_BODY_BYTES }),
      // Turn a caller away before their body is read into memory.
      preParsing: (request, _reply, payload, done) => {
        try {
          authorize(request, route.auth);
          done(null, payload);
        } catch (error) {
          done(error as Error);
        }
      },
      handler: (request, reply) => route.run(request, reply),
    });
  }
}

/** Fastify decorators a route module needs; call once per app. */
export function decorateRequests(app: FastifyInstance): void {
  app.decorateRequest('beaconAuth', null);
  app.decorateRequest('beaconAuthError', null);
}
