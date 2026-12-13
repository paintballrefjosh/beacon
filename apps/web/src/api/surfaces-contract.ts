import {
  bindingApplyTemplate,
  bindingCreate,
  bindingDelete,
  bindingSchema,
  bindingUpdate,
  surfaceCancelLearn,
  surfaceCreate,
  surfaceDelete,
  surfaceLearn,
  surfaceSchema,
  surfaceUpdate,
} from '@beacon/core';
import type { Binding, Surface } from '@beacon/core';
import { surfaceTemplateSchema } from '@beacon/surfaces';
import type { SurfaceTemplate } from '@beacon/surfaces';
import { z } from 'zod';

/**
 * The web's view of the control-surface contract (SPEC §12, M7). Schemas and commands come from
 * `@beacon/core` and `@beacon/surfaces`; what the server adds on top (the REST read models and
 * the `surfaces` WebSocket topic) is described here, in one file, so it is easy to swap for the
 * shared definitions once they are merged.
 *
 *   GET /surfaces               -> SurfaceView[]
 *   GET /surfaces/{id}          -> SurfaceView
 *   GET /surfaces/{id}/bindings -> Binding[]
 *   GET /surfaces/ports         -> SurfacePorts
 *   GET /surfaces/templates     -> SurfaceTemplate[]
 *   WS topic `surfaces`         -> SurfaceEvent
 */

export {
  bindingApplyTemplate,
  bindingCreate,
  bindingDelete,
  bindingSchema,
  bindingUpdate,
  surfaceCancelLearn,
  surfaceCreate,
  surfaceDelete,
  surfaceLearn,
  surfaceSchema,
  surfaceUpdate,
};
export type { Binding, Surface, SurfaceTemplate };

export const surfaceStatusSchema = z.object({
  connected: z.boolean(),
  lastInputAt: z.string().nullable().default(null),
  error: z.string().optional(),
});
export type SurfaceStatus = z.infer<typeof surfaceStatusSchema>;

/** A surface with its bindings and live connection status (`GET /surfaces`). */
export const surfaceViewSchema = surfaceSchema.and(
  z.object({
    bindings: z.array(bindingSchema).default([]),
    status: surfaceStatusSchema.default({ connected: false, lastInputAt: null }),
  }),
);
export type SurfaceView = Surface & { bindings: Binding[]; status: SurfaceStatus };

/** MIDI and OSC availability on the server machine (`GET /surfaces/ports`). */
export const surfacePortsSchema = z.object({
  midi: z.object({
    available: z.boolean(),
    error: z.string().optional(),
    inputs: z.array(z.string()).default([]),
    outputs: z.array(z.string()).default([]),
  }),
  osc: z.object({ available: z.boolean(), addresses: z.array(z.string()).default([]) }),
  /** Network MIDI (RTP-MIDI); absent from a server without it. */
  networkMidi: z
    .object({
      enabled: z.boolean(),
      listening: z.boolean(),
      port: z.number(),
      name: z.string(),
      error: z.string().optional(),
      portInUse: z.boolean().optional(),
      peers: z
        .array(z.object({ portName: z.string(), name: z.string(), address: z.string() }))
        .default([]),
      waiting: z.array(z.object({ name: z.string(), address: z.string() })).default([]),
    })
    .optional(),
});
export type SurfacePorts = z.infer<typeof surfacePortsSchema>;

export const surfaceTemplatesSchema = z.array(surfaceTemplateSchema);

/** One event of the `surfaces` topic (input events arrive at most 20 times a second). */
export const surfaceEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('status'),
    surfaceId: z.string(),
    connected: z.boolean(),
    error: z.string().optional(),
  }),
  z.object({ type: z.literal('learned'), surfaceId: z.string(), binding: bindingSchema }),
  z.object({
    type: z.literal('pending'),
    consoles: z.array(z.unknown()),
    ignored: z.array(z.unknown()),
  }),
  z.object({
    type: z.literal('input'),
    surfaceId: z.string(),
    event: z.object({
      kind: z.string(),
      channel: z.number().optional(),
      number: z.number().optional(),
      address: z.string().optional(),
      value: z.number(),
    }),
  }),
]);
export type SurfaceEvent = z.infer<typeof surfaceEventSchema>;
export type SurfaceInput = Extract<SurfaceEvent, { type: 'input' }>['event'];

/** Parse a raw `surfaces` event; `null` for anything this UI does not understand. */
export function parseSurfaceEvent(data: unknown): SurfaceEvent | null {
  const parsed = surfaceEventSchema.safeParse(data);
  return parsed.success ? parsed.data : null;
}
