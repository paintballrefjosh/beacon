import { z } from 'zod';
import { tokenIdSchema } from '../ids.js';
import { timestampSchema } from './common.js';

// Connected apps (SPEC §12.2): a program that uses an API token and offers macros, such as the
// slides app. The token is the app: its name is the token's, and revoking the token removes it.

/** Something a connected app can do when Beacon asks for it. */
export const appMacroSchema = z.object({
  /** The app's own id for it; it should stay the same when the macro is renamed. */
  id: z.string().min(1).max(200),
  name: z.string().trim().min(1).max(200),
});
export type AppMacro = z.infer<typeof appMacroSchema>;

/**
 * Which way Beacon works with an app: `send` = tell it about cues and run its macros, `receive` =
 * let it run playback (GO, release, masters).
 */
export const APP_DIRECTIONS = ['both', 'send', 'receive', 'off'] as const;
export const appDirectionSchema = z.enum(APP_DIRECTIONS);
export type AppDirection = z.infer<typeof appDirectionSchema>;

export const connectedAppSchema = z.object({
  /** The id of its API token. */
  id: tokenIdSchema,
  name: z.string(),
  direction: appDirectionSchema,
  macros: z.array(appMacroSchema),
  /** Whether it is listening for macros now. */
  connected: z.boolean(),
  /** When it last offered its macros. */
  seenAt: timestampSchema,
});
export type ConnectedApp = z.infer<typeof connectedAppSchema>;

/**
 * A macro a cue runs when it starts. The app is named, not identified, so a new token with the same
 * name (or a second computer) takes over. `name` is what the macro was called when it was chosen.
 */
export const cueMacroSchema = appMacroSchema.extend({
  app: z.string().trim().min(1).max(200),
});
export type CueMacro = z.infer<typeof cueMacroSchema>;

/** Most macros one cue may run. */
export const MAX_CUE_MACROS = 20;
export const cueMacrosSchema = z.array(cueMacroSchema).max(MAX_CUE_MACROS);

/** Payload of a `macros` event, sent only to the app that has to run it. */
export const macroRunSchema = appMacroSchema.extend({
  cuelistId: z.string(),
  cueId: z.string(),
  cueNumber: z.string(),
  cueName: z.string(),
  at: z.number(),
});
export type MacroRun = z.infer<typeof macroRunSchema>;

/** Payload of an `apps` event. */
export const appsEventSchema = z.discriminatedUnion('type', [
  /** The list of apps (or one's connection, macros or direction) changed: read it again. */
  z.object({ type: z.literal('changed') }),
  /** Macros of a cue that started did not run, because the app is not connected. */
  z.object({
    type: z.literal('missed'),
    app: z.string(),
    macros: z.array(z.string()),
    cueNumber: z.string(),
    cueName: z.string(),
  }),
]);
export type AppsEvent = z.infer<typeof appsEventSchema>;
