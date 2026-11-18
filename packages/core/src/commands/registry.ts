import { BeaconError, issuesFromZod, toBeaconError } from '../errors.js';
import { hasPermission } from '../permissions.js';
import type { ShowId } from '../ids.js';
import type { Actor } from './actor.js';
import type {
  AnyCommandDefinition,
  CommandInput,
  CommandOutput,
  CommandRawInput,
} from './define.js';
import { isBlockedByShowLock } from './show-lock.js';

type MaybePromise<T> = T | Promise<T>;

/**
 * Per-call context. The server extends this with its own services (database, engine, ...):
 * `class CommandRegistry<ServerContext>`.
 */
export interface CommandContext {
  actor: Actor;
  /** Whether Show Lock is currently on. Read once by the caller when the command arrives. */
  showLocked: boolean;
  /** The currently open show, if any. */
  showId?: ShowId | null;
  /** Correlation id (REST request id, WS message id, MCP call id). */
  requestId?: string;
}

export type CommandHandler<D extends AnyCommandDefinition, Ctx extends CommandContext> = (
  input: CommandInput<D>,
  ctx: Ctx,
) => MaybePromise<CommandOutput<D>>;

export type CommandOutcome = { ok: true; output: unknown } | { ok: false; error: BeaconError };

/** Mutable state for one command invocation, shared by all middleware. */
export interface CommandCall<Ctx extends CommandContext = CommandContext> {
  readonly def: AnyCommandDefinition;
  readonly rawInput: unknown;
  /** Validated input. Set once validation has passed (always set during `before`). */
  input?: unknown;
  readonly ctx: Ctx;
  /** `Date.now()` when execution began. */
  readonly startedAt: number;
  /** Free-form storage for passing data from `before` to `after` (e.g. undo capture). */
  readonly scratch: Map<string, unknown>;
}

/**
 * Middleware hooks (audit logging, undo capture, rate limiting, metrics).
 *
 * Order, for middleware registered as `[A, B]`:
 *   gates (permission, Show Lock, validation) → `A.before` → `B.before` → handler →
 *   output validation → `B.after` → `A.after`.
 *
 * - `before` runs only for calls that passed every gate. Throwing aborts the call; the thrown
 *   error (normalised to a `BeaconError`) becomes the outcome. Use it for rate limiting.
 * - `after` runs for every call once the command is known — including calls rejected by a gate
 *   (so the audit log can record FORBIDDEN/SHOW_LOCKED attempts) — with the final outcome.
 *   Errors thrown by `after` never change the outcome; they are reported to `onMiddlewareError`.
 */
export interface CommandMiddleware<Ctx extends CommandContext = CommandContext> {
  name: string;
  before?(call: CommandCall<Ctx>): MaybePromise<void>;
  after?(call: CommandCall<Ctx>, outcome: CommandOutcome): MaybePromise<void>;
}

export interface CommandRegistryOptions<Ctx extends CommandContext = CommandContext> {
  /**
   * Validate handler return values against the output schema (a failure is an INTERNAL
   * error). Defaults to on unless `NODE_ENV === 'production'`.
   */
  validateOutput?: boolean;
  /**
   * Called when `run` is asked for a command that does not exist, so the caller can audit the
   * attempt (no middleware runs for unknown commands).
   */
  onUnknownCommand?: (name: string, rawInput: unknown, ctx: Ctx) => void;
  /** Called when a middleware `after` hook throws. */
  onMiddlewareError?: (error: unknown, middleware: string, call: CommandCall<never>) => void;
}

interface Registered<Ctx extends CommandContext> {
  def: AnyCommandDefinition;
  handler: CommandHandler<AnyCommandDefinition, Ctx>;
}

function defaultValidateOutput(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env;
  return env?.['NODE_ENV'] !== 'production';
}

export class CommandRegistry<Ctx extends CommandContext = CommandContext> {
  readonly #commands = new Map<string, Registered<Ctx>>();
  readonly #middleware: CommandMiddleware<Ctx>[] = [];
  readonly #validateOutput: boolean;
  readonly #onMiddlewareError: NonNullable<CommandRegistryOptions['onMiddlewareError']>;
  readonly #onUnknownCommand: CommandRegistryOptions<Ctx>['onUnknownCommand'];

  constructor(options: CommandRegistryOptions<Ctx> = {}) {
    this.#onUnknownCommand = options.onUnknownCommand;
    this.#validateOutput = options.validateOutput ?? defaultValidateOutput();
    this.#onMiddlewareError = options.onMiddlewareError ?? (() => undefined);
  }

  /** Bind a handler to a definition. Each command name can be registered once. */
  register<D extends AnyCommandDefinition>(def: D, handler: CommandHandler<D, Ctx>): this {
    if (this.#commands.has(def.name)) {
      throw new Error(`Command "${def.name}" is already registered`);
    }
    this.#commands.set(def.name, { def, handler });
    return this;
  }

  /** Add middleware. Order matters; see {@link CommandMiddleware}. */
  use(middleware: CommandMiddleware<Ctx>): this {
    this.#middleware.push(middleware);
    return this;
  }

  has(name: string): boolean {
    return this.#commands.has(name);
  }

  get(name: string): AnyCommandDefinition | undefined {
    return this.#commands.get(name)?.def;
  }

  /** All registered definitions, in registration order. */
  list(): AnyCommandDefinition[] {
    return [...this.#commands.values()].map((c) => c.def);
  }

  /** Definitions from `defs` that have no handler registered here (startup sanity check). */
  missing(defs: Iterable<AnyCommandDefinition>): AnyCommandDefinition[] {
    return [...defs].filter((d) => !this.#commands.has(d.name));
  }

  /**
   * Run a command and return its outcome without throwing. Used by transports that
   * serialise errors themselves (WS, REST, MCP).
   */
  async run(name: string, rawInput: unknown, ctx: Ctx): Promise<CommandOutcome> {
    const entry = this.#commands.get(name);
    if (!entry) {
      try {
        this.#onUnknownCommand?.(name, rawInput, ctx);
      } catch {
        // Auditing an attempt must never change its outcome.
      }
      return { ok: false, error: BeaconError.notFound(`Unknown command "${name}"`, { name }) };
    }
    const call: CommandCall<Ctx> = {
      def: entry.def,
      rawInput,
      ctx,
      startedAt: Date.now(),
      scratch: new Map(),
    };

    const outcome = await this.#invoke(entry, call);
    await this.#runAfter(call, outcome);
    return outcome;
  }

  /**
   * Execute a command, throwing a `BeaconError` on any failure. Pass a definition for full
   * type inference, or a name string for dynamic dispatch.
   */
  execute<D extends AnyCommandDefinition>(
    def: D,
    input: CommandRawInput<D>,
    ctx: Ctx,
  ): Promise<CommandOutput<D>>;
  execute(name: string, rawInput: unknown, ctx: Ctx): Promise<unknown>;
  async execute(
    target: string | AnyCommandDefinition,
    rawInput: unknown,
    ctx: Ctx,
  ): Promise<unknown> {
    const outcome = await this.run(
      typeof target === 'string' ? target : target.name,
      rawInput,
      ctx,
    );
    if (!outcome.ok) throw outcome.error;
    return outcome.output;
  }

  async #invoke(entry: Registered<Ctx>, call: CommandCall<Ctx>): Promise<CommandOutcome> {
    const { def } = entry;
    const { ctx } = call;
    try {
      // 1. Authentication / permission.
      if (!ctx.actor) throw BeaconError.unauthorized();
      if (!hasPermission(ctx.actor, def.permission)) {
        throw BeaconError.forbidden(`Missing permission "${def.permission}" for "${def.name}"`);
      }

      // 2. Show Lock.
      if (isBlockedByShowLock(def, ctx.actor, ctx.showLocked)) {
        throw BeaconError.showLocked(`"${def.name}" is blocked while Show Lock is on`);
      }

      // 3. Input validation.
      const parsed = def.input.safeParse(call.rawInput);
      if (!parsed.success) {
        throw BeaconError.validation(
          `Invalid input for "${def.name}"`,
          issuesFromZod(parsed.error),
        );
      }
      call.input = parsed.data;

      // 4. before hooks, handler, output validation.
      for (const mw of this.#middleware) await mw.before?.(call);
      const output: unknown = await entry.handler(parsed.data, ctx);
      if (this.#validateOutput) {
        const checked = def.output.safeParse(output);
        if (!checked.success) {
          throw new BeaconError('INTERNAL', `Command "${def.name}" returned invalid output`, {
            issues: issuesFromZod(checked.error),
          });
        }
      }
      return { ok: true, output };
    } catch (error) {
      return { ok: false, error: toBeaconError(error) };
    }
  }

  async #runAfter(call: CommandCall<Ctx>, outcome: CommandOutcome): Promise<void> {
    for (let i = this.#middleware.length - 1; i >= 0; i--) {
      const mw = this.#middleware[i];
      if (!mw?.after) continue;
      try {
        await mw.after(call, outcome);
      } catch (error) {
        this.#onMiddlewareError(error, mw.name, call as CommandCall<never>);
      }
    }
  }
}
