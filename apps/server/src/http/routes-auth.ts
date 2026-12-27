import { BeaconError, actorSchema, apiTokenSchema, nameSchema, userSchema } from '@beacon/core';
import { SERVER_VERSION } from '../version.js';
import type { Actor } from '@beacon/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CREDENTIAL_MESSAGE,
  exactlyOneCredential,
  newCredentialShape,
  pickCredential,
} from '../auth/passwords.js';
import type { LoginResult } from '../auth/auth-service.js';
import { AUTH_CHANGED_TOPIC } from '../events/bus.js';
import { audited } from './deps.js';
import type { RouteDeps } from './deps.js';
import { defineRoute, sessionCookieName } from './route.js';
import type { RouteDef } from './route.js';

const loginBodySchema = z
  .object({
    name: nameSchema,
    pin: z.string().min(1).max(256).optional(),
    password: z.string().min(1).max(256).optional(),
  })
  .refine(exactlyOneCredential, { message: CREDENTIAL_MESSAGE });

const setupBodySchema = z
  .object({ name: nameSchema, ...newCredentialShape })
  .refine(exactlyOneCredential, { message: CREDENTIAL_MESSAGE });

const ownCredentialSchema = z
  .object({ current: z.string().min(1).max(256), ...newCredentialShape })
  .refine(exactlyOneCredential, { message: CREDENTIAL_MESSAGE });

const userResponse = z.object({ user: userSchema });

function setSessionCookie(reply: FastifyReply, login: LoginResult): void {
  void reply.setCookie(sessionCookieName(reply.request), login.sessionId, {
    httpOnly: true,
    sameSite: 'strict',
    secure: 'auto',
    path: '/',
    expires: login.expiresAt,
  });
}

/** The raw session id from the request's cookie, if any. */
export function sessionCookie(request: FastifyRequest): string | undefined {
  return request.cookies[sessionCookieName(request)] || undefined;
}

export function authRoutes(deps: RouteDeps): RouteDef[] {
  const { services } = deps;
  const { auth } = services;

  return [
    defineRoute({
      method: 'GET',
      path: '/health',
      summary: 'Liveness probe',
      tags: ['System'],
      auth: 'public',
      response: z.object({ ok: z.literal(true), version: z.string() }),
      handler: () => ({ ok: true, version: SERVER_VERSION }),
    }),

    defineRoute({
      method: 'GET',
      path: '/setup',
      summary: 'Is first-run setup still needed?',
      description: 'True until the first Admin exists.',
      tags: ['Auth'],
      auth: 'public',
      response: z.object({ needsSetup: z.boolean() }),
      handler: () => ({ needsSetup: auth.needsSetup() }),
    }),

    defineRoute({
      method: 'POST',
      path: '/setup',
      summary: 'Create the first Admin',
      description:
        'First-run bootstrap. Only accepted from the server machine itself (loopback), and only ' +
        'while no user exists; afterwards it returns 409. Signs the new Admin in.',
      tags: ['Auth'],
      auth: 'loopback',
      body: setupBodySchema,
      response: userResponse,
      status: 201,
      responses: { 403: 'Not called from the server machine', 409: 'Setup already completed' },
      async handler({ request, reply, body }) {
        const credential = pickCredential(body);
        if (!credential) throw BeaconError.validation(CREDENTIAL_MESSAGE);
        const user = await audited(
          services,
          { kind: 'system', id: 'setup', displayName: 'First-run setup', via: 'api' },
          'auth.setup',
          { name: body.name },
          () => auth.bootstrapAdmin({ name: body.name, credential }),
        );
        const login = auth.openSession(user.id, {
          ip: request.ip,
          ...(request.headers['user-agent'] ? { userAgent: request.headers['user-agent'] } : {}),
        });
        setSessionCookie(reply, login);
        services.changes.emit({
          entity: 'user',
          op: 'create',
          ids: [user.id],
          patch: [],
          actor: { kind: 'system', id: 'setup', displayName: 'First-run setup', via: 'api' },
        });
        return { user };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/auth/login',
      summary: 'Sign in with name and PIN/password',
      description:
        'Sets an HTTP-only, SameSite=Strict session cookie. Repeated failures for the same ' +
        'name and address are locked out with exponential backoff (429, `Retry-After`). ' +
        '`adminPinLength` is there when an Admin signed in with a PIN shorter than that, the ' +
        'length the `security.adminPinLength` setting now asks for.',
      tags: ['Auth'],
      auth: 'public',
      body: loginBodySchema,
      response: userResponse.extend({ adminPinLength: z.number().int().optional() }),
      responses: { 401: 'Wrong name or PIN/password', 429: 'Locked out after repeated failures' },
      async handler({ request, reply, body }) {
        const secret = body.pin ?? body.password ?? '';
        const attemptActor = {
          kind: 'user' as const,
          id: 'anonymous',
          displayName: body.name,
          via: 'ui' as const,
        };
        const login = await audited(services, attemptActor, 'auth.login', { name: body.name }, () =>
          auth.login({
            name: body.name,
            secret,
            ip: request.ip,
            userAgent: request.headers['user-agent'],
          }),
        );
        setSessionCookie(reply, login);
        const { user, adminPinLength } = login;
        return { user, ...(adminPinLength !== undefined ? { adminPinLength } : {}) };
      },
    }),

    defineRoute({
      method: 'PUT',
      path: '/auth/credential',
      summary: 'Change your own PIN or password',
      description:
        'For a signed-in user (not an API token). Needs the `current` PIN or password and the new ' +
        '`pin` or `password`. Ends every other session of the user. Wrong attempts count towards ' +
        'the sign-in lockout.',
      tags: ['Auth'],
      auth: 'authenticated',
      body: ownCredentialSchema,
      response: userResponse,
      responses: { 400: 'The current PIN or password is wrong', 429: 'Locked out' },
      async handler({ request, body, actor, auth: caller }) {
        const sessionId = sessionCookie(request);
        const user = caller?.user;
        const credential = pickCredential(body);
        if (!user || caller.token || !sessionId) {
          throw BeaconError.forbidden('Only a signed-in user can change their PIN or password');
        }
        if (!credential) throw BeaconError.validation(CREDENTIAL_MESSAGE);
        const updated = await audited(services, actor as Actor, 'auth.credential', {}, () =>
          auth.changeOwnCredential({
            userId: user.id,
            sessionId,
            current: body.current,
            credential,
            ip: request.ip,
          }),
        );
        services.bus.publish({ topic: AUTH_CHANGED_TOPIC, data: null });
        return { user: updated };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/auth/logout',
      summary: 'Sign out',
      description: 'Ends the current session and clears the cookie. Always succeeds.',
      tags: ['Auth'],
      auth: 'public',
      status: 204,
      async handler({ request, reply }) {
        const sessionId = sessionCookie(request);
        if (sessionId) {
          const current = auth.authenticate({ sessionId });
          auth.logout(sessionId);
          if (current) {
            await audited(services, current.actor, 'auth.logout', {}, () => undefined);
          }
        }
        void reply.clearCookie(sessionCookieName(reply.request), { path: '/' });
        services.bus.publish({ topic: AUTH_CHANGED_TOPIC, data: null });
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/auth/me',
      summary: 'The calling user or token',
      description: 'Includes the effective permission list, which the UI uses to hide actions.',
      tags: ['Auth'],
      auth: 'authenticated',
      response: z.object({
        actor: actorSchema,
        user: userSchema.nullable(),
        token: apiTokenSchema.nullable(),
      }),
      handler({ actor, auth: current }) {
        return {
          actor: actor as Actor,
          user: current?.user ?? null,
          token: current?.token ?? null,
        };
      },
    }),
  ];
}
