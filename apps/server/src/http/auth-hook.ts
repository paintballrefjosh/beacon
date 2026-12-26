import { BeaconError } from '@beacon/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuthService, Credentials } from '../auth/auth-service.js';
import { noRoute } from './errors.js';
import { sessionCookieName } from './route.js';

/** The bearer token from `Authorization: Bearer ...`, if present. */
function bearerToken(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (!header) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match?.[1];
}

/**
 * Credentials a request presents. `?token=` is honoured only when `allowQueryToken` is set
 * (the WebSocket upgrade, where browsers cannot set headers); elsewhere tokens in URLs would end
 * up in access logs.
 */
export function credentialsFromRequest(
  request: FastifyRequest,
  allowQueryToken = false,
): Credentials {
  const credentials: Credentials = {};
  const bearer = bearerToken(request);
  if (bearer) credentials.token = bearer;
  else if (allowQueryToken) {
    const query = request.query as { token?: unknown } | undefined;
    if (typeof query?.token === 'string' && query.token.length > 0) {
      credentials.token = query.token;
    }
  }
  const cookie = request.cookies[sessionCookieName(request)];
  if (cookie) credentials.sessionId = cookie;
  return credentials;
}

/**
 * Resolve credentials for every request up front. A bad token does not fail here (public routes
 * must still work); the reason is kept so protected routes can report it. This runs before the
 * request body is read, so a route can turn an upload away without taking it in; a body sent to
 * an address that does not exist is never read.
 */
export function registerAuthHook(app: FastifyInstance, auth: AuthService): void {
  app.addHook('preParsing', (request, _reply, payload, done) => {
    try {
      request.beaconAuth = auth.authenticate(credentialsFromRequest(request));
    } catch (error) {
      request.beaconAuth = null;
      request.beaconAuthError = BeaconError.is(error) ? error : BeaconError.unauthorized();
    }
    if (request.is404 && request.method !== 'GET' && request.method !== 'HEAD') {
      done(noRoute(request));
      return;
    }
    done(null, payload);
  });
}
