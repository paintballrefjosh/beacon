import { BeaconError, ERROR_HTTP_STATUS, toBeaconError } from '@beacon/core';
import type { ErrorShape } from '@beacon/core';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

/** Seconds a client should wait, derived from `RATE_LIMITED` details. */
function retryAfterSeconds(error: BeaconError): number | undefined {
  const details = error.details;
  if (!details) return undefined;
  if (typeof details['retryAfterSec'] === 'number') return Math.ceil(details['retryAfterSec']);
  if (typeof details['retryAfterMs'] === 'number') return Math.ceil(details['retryAfterMs'] / 1000);
  return undefined;
}

/** Send a `BeaconError` as `{ error: ErrorShape }` with the canonical status for its code. */
export function sendError(reply: FastifyReply, error: BeaconError): FastifyReply {
  if (error.code === 'RATE_LIMITED') {
    const seconds = retryAfterSeconds(error);
    if (seconds !== undefined) void reply.header('retry-after', String(Math.max(1, seconds)));
  }
  const body: { error: ErrorShape } = { error: error.toJSON() };
  return reply.status(ERROR_HTTP_STATUS[error.code]).send(body);
}

/** The error for a request to an address that does not exist. */
export function noRoute(request: FastifyRequest): BeaconError {
  return BeaconError.notFound(`No route for ${request.method} ${request.url.split('?')[0] ?? ''}`);
}

/** Map any thrown value (including Fastify's own parsing errors) onto the core error shape. */
function normalize(error: FastifyError | Error): BeaconError {
  if (error instanceof BeaconError) return error;
  const statusCode = (error as Partial<FastifyError>).statusCode;
  if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
    return BeaconError.validation(error.message);
  }
  return toBeaconError(error);
}

export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError | Error, request, reply) => {
    const beaconError = normalize(error);
    if (beaconError.code === 'INTERNAL') {
      request.log.error({ err: beaconError.cause ?? error }, 'unhandled error');
    }
    return sendError(reply, beaconError);
  });

  app.setNotFoundHandler((request, reply) => sendError(reply, noRoute(request)));

  // An empty body with `Content-Type: application/json` (e.g. `POST .../open`) means "no input".
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    if (text.trim() === '') {
      done(null, undefined);
      return;
    }
    try {
      done(null, JSON.parse(text) as unknown);
    } catch {
      done(BeaconError.validation('Request body is not valid JSON'), undefined);
    }
  });
}
