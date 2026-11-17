import { z } from 'zod';
import { universeSchema } from './common.js';

const ipSchema = z.union([z.ipv4(), z.ipv6()]);

/** sACN (E1.31) output for one universe (SPEC §8.1). */
export const sacnOutputSchema = z.object({
  protocol: z.literal('sacn'),
  /** sACN universe number on the wire (defaults to the Beacon universe number). */
  sacnUniverse: z.number().int().min(1).max(63999).optional(),
  mode: z.enum(['multicast', 'unicast']).default('multicast'),
  unicastAddresses: z.array(ipSchema).default([]),
  priority: z.number().int().min(0).max(200).default(100),
  sourceName: z.string().min(1).max(63).optional(),
  /** E1.31 synchronization. */
  sync: z.boolean().default(false),
  syncUniverse: z.number().int().min(1).max(63999).optional(),
  /** Mark packets as preview data. */
  previewData: z.boolean().default(false),
  /** Network interface (address or name); default = system choice. */
  interface: z.string().optional(),
});
export type SacnOutput = z.infer<typeof sacnOutputSchema>;

/** Art-Net 4 output for one universe. */
export const artnetOutputSchema = z.object({
  protocol: z.literal('artnet'),
  /** Art-Net 15-bit port-address (net:subnet:universe). */
  portAddress: z.number().int().min(0).max(32767).default(0),
  mode: z.enum(['broadcast', 'unicast']).default('broadcast'),
  unicastAddresses: z.array(ipSchema).default([]),
  sync: z.boolean().default(false),
  interface: z.string().optional(),
});
export type ArtnetOutput = z.infer<typeof artnetOutputSchema>;

/** Enttec DMX USB Pro / Pro Mk2 / protocol-compatible output. */
export const enttecOutputSchema = z.object({
  protocol: z.literal('enttec'),
  /** Serial device path, e.g. `COM3` or `/dev/tty.usbserial-EN123456`. */
  devicePath: z.string().min(1),
  model: z.enum(['pro', 'pro-mk2', 'ultra-dmx']).default('pro'),
  /** Output port on multi-port interfaces (Pro Mk2 has 1 and 2). */
  port: z.union([z.literal(1), z.literal(2)]).default(1),
});
export type EnttecOutput = z.infer<typeof enttecOutputSchema>;

export const outputTargetSchema = z.discriminatedUnion('protocol', [
  sacnOutputSchema,
  artnetOutputSchema,
  enttecOutputSchema,
]);
export type OutputTarget = z.infer<typeof outputTargetSchema>;

/** Beacon universe N → one or more outputs. */
export const universeOutputSchema = z.object({
  universe: universeSchema,
  label: z.string().max(100).optional(),
  enabled: z.boolean().default(true),
  /** Keep re-sending static universes so receivers do not time out. */
  keepAlive: z.boolean().default(true),
  outputs: z.array(outputTargetSchema),
});
export type UniverseOutput = z.infer<typeof universeOutputSchema>;

export const outputConfigSchema = z
  .object({
    /** Engine frame rate in Hz. */
    frameRateHz: z.number().int().min(1).max(44).default(44),
    universes: z.array(universeOutputSchema).default([]),
  })
  .superRefine((cfg, ctx) => {
    const seen = new Set<number>();
    cfg.universes.forEach((u, i) => {
      if (seen.has(u.universe)) {
        ctx.addIssue({
          code: 'custom',
          path: ['universes', i, 'universe'],
          message: `universe ${u.universe} is configured more than once`,
        });
      }
      seen.add(u.universe);
    });
  });
export type OutputConfig = z.infer<typeof outputConfigSchema>;
