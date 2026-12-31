import { z } from 'zod';
import { tokenIdSchema } from '../ids.js';
import { timestampSchema } from './common.js';

// Connected apps (SPEC §12.2): a program that uses an API token and offers macros, such as the
// slides app. The token is the app: its name is the token's, and revoking the token removes it.

/** What a cue keeps of a macro, and what the app gets back. */
const macroRefSchema = z.object({
  /** The app's own id for it; it should stay the same when the macro is renamed. */
  id: z.string().min(1).max(200),
  name: z.string().trim().min(1).max(200),
});

/** Longest `image` of a macro, in characters: about 3 KB of picture. */
export const MAX_MACRO_IMAGE = 4096;

/**
 * Something a connected app can do when Beacon asks for it. Everything but `id` and `name` only
 * helps people choose. Macros are shown in the order of the list.
 */
export const appMacroSchema = macroRefSchema.extend({
  /** Macros with the same group are listed together under it, such as the slides of one song. */
  group: z.string().trim().min(1).max(200).optional(),
  /** Shown under the name, and searched. */
  description: z.string().trim().min(1).max(500).optional(),
  /** A small picture as a `data:` address (no link: screens would have to reach the app). */
  image: z
    .string()
    .max(MAX_MACRO_IMAGE)
    .regex(/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/)
    .optional(),
  /**
   * False: the app keeps it for the cues that have it, but cannot run it now (a slide of another
   * service). It is shown, and cannot be added to a cue.
   */
  available: z.boolean().optional(),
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
export const cueMacroSchema = macroRefSchema.extend({
  app: z.string().trim().min(1).max(200),
});
export type CueMacro = z.infer<typeof cueMacroSchema>;

/** Most macros one cue may run. */
export const MAX_CUE_MACROS = 20;
export const cueMacrosSchema = z.array(cueMacroSchema).max(MAX_CUE_MACROS);

/** Payload of a `macros` event, sent only to the app that has to run it. */
export const macroRunSchema = macroRefSchema.extend({
  cuelistId: z.string(),
  cueId: z.string(),
  cueNumber: z.string(),
  cueName: z.string(),
  at: z.number(),
});
export type MacroRun = z.infer<typeof macroRunSchema>;

/** A cue that runs a macro of the asking app (`GET /apps/me/macros-in-use`). */
export const macroUseSchema = z.object({
  /** The macro's id. */
  id: z.string(),
  showId: z.string(),
  cuelistId: z.string(),
  cueId: z.string(),
});
export type MacroUse = z.infer<typeof macroUseSchema>;

/** Payload of an `app.changed` event, sent only to the app it is about. */
export const appChangedEventSchema = z.object({ direction: appDirectionSchema });
export type AppChangedEvent = z.infer<typeof appChangedEventSchema>;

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
