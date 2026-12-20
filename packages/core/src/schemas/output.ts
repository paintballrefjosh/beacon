import { z } from 'zod';
import { universeSchema } from './common.js';

const ipSchema = z.union([z.ipv4(), z.ipv6()]);
const portSchema = z.number().int().min(1).max(65535);

/** sACN (E1.31) output for one universe (SPEC §8.1). */
export const sacnOutputSchema = z
  .object({
    protocol: z.literal('sacn'),
    /** sACN universe number on the wire (defaults to the Beacon universe number). */
    sacnUniverse: z.number().int().min(1).max(63999).optional(),
    mode: z.enum(['multicast', 'unicast']).default('multicast'),
    unicastAddresses: z.array(ipSchema).default([]),
    /** Destination UDP port for unicast (default 5568). Multicast always uses 5568. */
    port: portSchema.optional(),
    priority: z.number().int().min(0).max(200).default(100),
    sourceName: z.string().min(1).max(63).optional(),
    /** E1.31 synchronization. */
    sync: z.boolean().default(false),
    syncUniverse: z.number().int().min(1).max(63999).optional(),
    /** Mark packets as preview data. */
    previewData: z.boolean().default(false),
    /** Network interface (address or name); default = system choice. */
    interface: z.string().optional(),
  })
  .refine((o) => o.mode !== 'unicast' || o.unicastAddresses.length > 0, {
    message: 'unicast mode needs at least one unicast address',
    path: ['unicastAddresses'],
  });
export type SacnOutput = z.infer<typeof sacnOutputSchema>;

/** Art-Net 4 output for one universe. */
export const artnetOutputSchema = z
  .object({
    protocol: z.literal('artnet'),
    /**
     * Art-Net 15-bit port-address (net:subnet:universe). Default: the Beacon universe number
     * minus one (universe 1 = port-address 0), so outputs that omit it never collide.
     */
    portAddress: z.number().int().min(0).max(32767).optional(),
    /**
     * `broadcast` is the automatic mode: the universe goes by unicast to the Art-Net nodes an
     * Admin has mapped (SPEC §8.1.1). `unicast` sends to the listed addresses only.
     */
    mode: z.enum(['broadcast', 'unicast']).default('broadcast'),
    unicastAddresses: z.array(ipSchema).default([]),
    /** Destination UDP port for unicast (default 6454). Broadcast always uses 6454. */
    port: portSchema.optional(),
    /**
     * Also broadcast the universe on the network (automatic mode only), for receivers that
     * cannot be discovered. Off by default: Beacon never broadcasts by itself.
     */
    broadcast: z.boolean().default(false),
    sync: z.boolean().default(false),
    interface: z.string().optional(),
  })
  .refine((o) => o.mode !== 'unicast' || o.unicastAddresses.length > 0, {
    message: 'unicast mode needs at least one unicast address',
    path: ['unicastAddresses'],
  });
export type ArtnetOutput = z.infer<typeof artnetOutputSchema>;

/** Enttec DMX USB Pro / Pro Mk2 / protocol-compatible output. */
export const enttecOutputSchema = z.object({
  protocol: z.literal('enttec'),
  /**
   * Stable id of this output (RDM line ids, status). Default `enttec-<universe>` (a second
   * Enttec output on the same universe entry gets `-2`, `-3`, ...).
   */
  id: z.string().min(1).max(64).optional(),
  /**
   * Which widget: the USB serial number (survives unplugging and replugging into another port;
   * preferred), or a serial device path, e.g. `COM3` or `/dev/ttyUSB0`. With neither the first
   * Enttec/DMXking widget found is used.
   */
  serialNumber: z.string().min(1).max(64).optional(),
  path: z.string().min(1).max(260).optional(),
  /** Legacy name of `path` (earlier configurations); `path` wins when both are given. */
  devicePath: z.string().max(260).default(''),
  model: z.enum(['pro', 'pro-mk2', 'ultra-dmx']).default('pro'),
  /** Output port on multi-port interfaces (Pro Mk2 has 1 and 2). Only port 1 is driven. */
  port: z.union([z.literal(1), z.literal(2)]).default(1),
  /** DMX break length in microseconds (widget limits 96-1355). Default: the widget's. */
  breakUs: z.number().int().min(96).max(1355).optional(),
  /** DMX mark-after-break in microseconds (widget limits 12-1355). Default: the widget's. */
  mabUs: z.number().int().min(12).max(1355).optional(),
  /** Frames per second written to the widget (1-40). Default 40. */
  rateHz: z.number().int().min(1).max(40).optional(),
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
    /**
     * Art-Net discovery routing (SPEC §8.1.1): Beacon finds Art-Net nodes and sends each output
     * port of a node an Admin has mapped its universe by unicast. Nothing goes to a node that is
     * not mapped, and an automatic output broadcasts only when its `broadcast` is on. Off: only
     * unicast outputs and broadcasts send, and per-port overrides are ignored.
     */
    artnetDiscovery: z.boolean().default(true),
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

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Universes configured on a fresh install (the v1 supported count, SPEC §5.6). */
export const DEFAULT_OUTPUT_UNIVERSE_COUNT = 16;

/**
 * Output configuration of a fresh install: universes 1-16, each sent as sACN (E1.31) multicast
 * at priority 100 with the source name "Beacon", on the system's default network interface, at
 * 44 Hz. Always obtain a copy with {@link defaultOutputConfig} before modifying anything.
 */
export const DEFAULT_OUTPUT_CONFIG: Readonly<OutputConfig> = deepFreeze(
  outputConfigSchema.parse({
    frameRateHz: 44,
    universes: Array.from({ length: DEFAULT_OUTPUT_UNIVERSE_COUNT }, (_, i) => ({
      universe: i + 1,
      outputs: [{ protocol: 'sacn', mode: 'multicast', priority: 100, sourceName: 'Beacon' }],
    })),
  }),
);

/** A fresh, mutable copy of {@link DEFAULT_OUTPUT_CONFIG}. */
export function defaultOutputConfig(): OutputConfig {
  // Parsing builds new objects all the way down, so the copy shares nothing with the frozen one.
  return outputConfigSchema.parse(DEFAULT_OUTPUT_CONFIG);
}
