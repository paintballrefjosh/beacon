import { z } from 'zod';

export const ERROR_CODES = [
  'VALIDATION',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'SHOW_LOCKED',
  'RATE_LIMITED',
  'INTERNAL',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];
export const errorCodeSchema = z.enum(ERROR_CODES);

/** Canonical HTTP status for each error code (used by REST; WS/MCP carry the code only). */
export const ERROR_HTTP_STATUS: Readonly<Record<ErrorCode, number>> = {
  VALIDATION: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  SHOW_LOCKED: 423,
  RATE_LIMITED: 429,
  INTERNAL: 500,
};

/** One validation problem, mirroring a zod issue but stable and JSON-friendly. */
export const errorIssueSchema = z.object({
  path: z.array(z.union([z.string(), z.number()])),
  message: z.string(),
  code: z.string().optional(),
});
export type ErrorIssue = z.infer<typeof errorIssueSchema>;

/**
 * The single JSON error shape used by REST (`{ error: ErrorShape }`), WebSocket
 * (`result.error` / `error.error`) and MCP tool errors.
 */
export const errorShapeSchema = z.object({
  code: errorCodeSchema,
  message: z.string(),
  issues: z.array(errorIssueSchema).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type ErrorShape = z.infer<typeof errorShapeSchema>;

export interface BeaconErrorOptions {
  issues?: ErrorIssue[];
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class BeaconError extends Error {
  readonly code: ErrorCode;
  readonly issues: ErrorIssue[] | undefined;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, options: BeaconErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'BeaconError';
    this.code = code;
    this.issues = options.issues;
    this.details = options.details;
  }

  get httpStatus(): number {
    return ERROR_HTTP_STATUS[this.code];
  }

  toJSON(): ErrorShape {
    const shape: ErrorShape = { code: this.code, message: this.message };
    if (this.issues && this.issues.length > 0) shape.issues = this.issues;
    if (this.details) shape.details = this.details;
    return shape;
  }

  static validation(message: string, issues?: ErrorIssue[]): BeaconError {
    return new BeaconError('VALIDATION', message, { issues });
  }
  static unauthorized(message = 'Authentication required'): BeaconError {
    return new BeaconError('UNAUTHORIZED', message);
  }
  static forbidden(message = 'You do not have permission to do that'): BeaconError {
    return new BeaconError('FORBIDDEN', message);
  }
  static notFound(message = 'Not found', details?: Record<string, unknown>): BeaconError {
    return new BeaconError('NOT_FOUND', message, { details });
  }
  static conflict(message: string, details?: Record<string, unknown>): BeaconError {
    return new BeaconError('CONFLICT', message, { details });
  }
  static showLocked(message = 'Show Lock is on'): BeaconError {
    return new BeaconError('SHOW_LOCKED', message);
  }
  static rateLimited(
    message = 'Too many requests',
    details?: Record<string, unknown>,
  ): BeaconError {
    return new BeaconError('RATE_LIMITED', message, { details });
  }
  static internal(message = 'Internal error', cause?: unknown): BeaconError {
    return new BeaconError('INTERNAL', message, { cause });
  }

  static is(value: unknown): value is BeaconError {
    return value instanceof BeaconError;
  }

  /** Rebuild a `BeaconError` from its JSON shape (e.g. received over the wire). */
  static fromShape(shape: ErrorShape): BeaconError {
    return new BeaconError(shape.code, shape.message, {
      issues: shape.issues,
      details: shape.details,
    });
  }
}

/** Convert a zod error into stable issues. */
export function issuesFromZod(error: z.ZodError): ErrorIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.filter((p): p is string | number => typeof p !== 'symbol'),
    message: issue.message,
    code: issue.code,
  }));
}

/**
 * Normalise anything thrown into a `BeaconError`. Unknown errors become `INTERNAL` with a
 * generic message (the original is kept as `cause` for server-side logging, never serialized).
 */
export function toBeaconError(error: unknown): BeaconError {
  if (error instanceof BeaconError) return error;
  if (error instanceof z.ZodError) {
    return BeaconError.validation('Validation failed', issuesFromZod(error));
  }
  return BeaconError.internal('Internal error', error);
}
