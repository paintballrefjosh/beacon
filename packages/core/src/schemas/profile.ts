import { z } from 'zod';
import { attributeNameSchema } from '../attributes.js';
import { fixtureModeIdSchema, fixtureProfileIdSchema } from '../ids.js';
import { hexColorSchema, nameSchema, normalizedSchema, vec3Schema } from './common.js';

/** A light-emitting element (SPEC §4.2), with optional CIE 1931 chromaticity. */
export const emitterSchema = z.object({
  name: nameSchema,
  /** The attribute that drives this emitter, e.g. `ColorAdd_R`. */
  attribute: attributeNameSchema.optional(),
  color: hexColorSchema.optional(),
  cie: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).optional(),
});
export type Emitter = z.infer<typeof emitterSchema>;

export const wheelSlotSchema = z.object({
  name: nameSchema,
  color: hexColorSchema.optional(),
  /** Reference to an image/media asset embedded in the profile bundle. */
  mediaRef: z.string().optional(),
  /**
   * Name of the slot's picture (a gobo, say) among the profile's stored resources, e.g.
   * `wheels/Gobo1.png`. Only set when the picture was kept (PNG or SVG, size-capped); fetch it
   * from `GET /profiles/{profileId}/resources/{name}` (URL-encode the name).
   */
  image: z.string().max(260).optional(),
});
export type WheelSlot = z.infer<typeof wheelSlotSchema>;

export const wheelSchema = z.object({
  /** Profile-local identifier, referenced by capabilities. */
  id: z.string().min(1).max(64),
  name: nameSchema,
  kind: z.enum(['color', 'gobo', 'animation', 'other']),
  slots: z.array(wheelSlotSchema).min(1),
});
export type Wheel = z.infer<typeof wheelSchema>;

export const CAPABILITY_KINDS = [
  'generic',
  'open',
  'closed',
  'slot',
  'strobe',
  'rotation',
  'effect',
  'macro',
  'reset',
  'other',
] as const;

export type CapabilityKind = (typeof CAPABILITY_KINDS)[number];

/** A DMX range on a channel with a meaning, e.g. "Strobe slow→fast", "Gobo 3", "Open". */
export const capabilitySchema = z
  .object({
    /** Unique within the channel; this is what `AttributeValue { kind: 'capability' }` refers to. */
    id: z.string().min(1).max(100),
    name: nameSchema,
    kind: z.enum(CAPABILITY_KINDS).default('generic'),
    /** Inclusive range in the channel's native resolution (0..2^bits-1). */
    dmxFrom: z.number().int().min(0),
    dmxTo: z.number().int().min(0),
    /** Optional physical meaning of the range ends (e.g. Hz, degrees, kelvin). */
    physicalFrom: z.number().optional(),
    physicalTo: z.number().optional(),
    physicalUnit: z.string().max(16).optional(),
    wheelId: z.string().optional(),
    slotIndex: z.number().int().min(0).optional(),
  })
  .refine((c) => c.dmxFrom <= c.dmxTo, {
    message: 'dmxFrom must be <= dmxTo',
    path: ['dmxTo'],
  });
export type Capability = z.infer<typeof capabilitySchema>;

/** A multi-instance head or pixel (e.g. one of 12 cells in a bar). */
export const cellDefSchema = z.object({
  index: z.number().int().min(0),
  name: nameSchema,
  /** Offset from the fixture origin, in meters. */
  offset: vec3Schema.optional(),
  /**
   * For a pixel group: the indexes of the cells (pixels) it contains. A group cell has its own
   * channels that address all members at once.
   */
  members: z.array(z.number().int().min(0)).optional(),
});
export type CellDef = z.infer<typeof cellDefSchema>;

export const resolutionSchema = z.union([z.literal(8), z.literal(16), z.literal(24)]);

/**
 * One logical channel. A 16/24-bit channel occupies `resolution / 8` consecutive DMX
 * addresses starting at `offset` (coarse byte first); fine/ultra bytes are not separate defs.
 */
export const channelDefSchema = z.object({
  /** 0-based offset within the mode. */
  offset: z.number().int().min(0).max(511),
  attribute: attributeNameSchema,
  /** Human label of the channel as the manufacturer names it, e.g. "Master dimmer". */
  name: nameSchema.optional(),
  /** How this channel merges between sources. Unset means the engine default for the attribute. */
  precedence: z.enum(['HTP', 'LTP']).optional(),
  cell: z.number().int().min(0).optional(),
  resolution: resolutionSchema.default(8),
  default: normalizedSchema.default(0),
  highlight: normalizedSchema.optional(),
  capabilities: z.array(capabilitySchema).optional(),
  invertable: z.boolean().optional(),
});
export type ChannelDef = z.infer<typeof channelDefSchema>;

/** Number of DMX addresses a channel occupies. */
export function channelByteWidth(channel: Pick<ChannelDef, 'resolution'>): number {
  return channel.resolution / 8;
}

export const fixtureModeSchema = z
  .object({
    id: fixtureModeIdSchema,
    name: nameSchema,
    /** DMX channel count (addresses consumed). */
    footprint: z.number().int().min(1).max(512),
    cells: z.array(cellDefSchema).optional(),
    channels: z.array(channelDefSchema),
  })
  .superRefine((mode, ctx) => {
    const used = new Map<number, number>(); // address offset -> channel index
    mode.cells?.forEach((cell, i) => {
      for (const member of cell.members ?? []) {
        if (!mode.cells?.some((c) => c.index === member)) {
          ctx.addIssue({
            code: 'custom',
            path: ['cells', i, 'members'],
            message: `unknown member cell ${member}`,
          });
          break;
        }
      }
    });
    mode.channels.forEach((channel, i) => {
      const width = channelByteWidth(channel);
      const maxDmx = 2 ** channel.resolution - 1;
      if (channel.offset + width > mode.footprint) {
        ctx.addIssue({
          code: 'custom',
          path: ['channels', i, 'offset'],
          message: `channel ends at address ${channel.offset + width} but footprint is ${mode.footprint}`,
        });
      }
      for (let b = 0; b < width; b++) {
        const clash = used.get(channel.offset + b);
        if (clash !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['channels', i, 'offset'],
            message: `overlaps channel ${clash} at DMX offset ${channel.offset + b}`,
          });
          break;
        }
        used.set(channel.offset + b, i);
      }
      if (
        channel.cell !== undefined &&
        mode.cells &&
        !mode.cells.some((c) => c.index === channel.cell)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['channels', i, 'cell'],
          message: `unknown cell ${channel.cell}`,
        });
      }
      const seen = new Set<string>();
      channel.capabilities?.forEach((cap, j) => {
        if (cap.dmxTo > maxDmx) {
          ctx.addIssue({
            code: 'custom',
            path: ['channels', i, 'capabilities', j, 'dmxTo'],
            message: `exceeds ${channel.resolution}-bit range (max ${maxDmx})`,
          });
        }
        if (seen.has(cap.id)) {
          ctx.addIssue({
            code: 'custom',
            path: ['channels', i, 'capabilities', j, 'id'],
            message: `duplicate capability id "${cap.id}"`,
          });
        }
        seen.add(cap.id);
      });
    });
  });
export type FixtureMode = z.infer<typeof fixtureModeSchema>;

/** Files of a profile's source bundle (GDTF) that a UI or the 3D view may use later. */
export const profileResourcesSchema = z.object({
  /** Thumbnail file name inside the source bundle. */
  thumbnail: z.string().max(260).optional(),
  /** 3D model files, e.g. `models/gltf/base.glb`. */
  models: z.array(z.string().max(260)).optional(),
  /** Wheel slot images and other pictures. */
  images: z.array(z.string().max(260)).optional(),
});
export type ProfileResources = z.infer<typeof profileResourcesSchema>;

export const PROFILE_SOURCES = ['beacon', 'ofl', 'gdtf', 'qlcplus', 'user'] as const;

export const fixtureProfileSchema = z.object({
  id: fixtureProfileIdSchema,
  manufacturer: nameSchema,
  model: nameSchema,
  shortName: z.string().trim().min(1).max(32),
  revision: z.string().max(64).default('1'),
  source: z.enum(PROFILE_SOURCES),
  /** e.g. the OFL fixture key or the GDTF fixture type id. */
  sourceRef: z.string().max(200).optional(),
  rdm: z
    .object({
      manufacturerId: z.number().int().min(0).max(0xffff),
      modelId: z.number().int().min(0).max(0xffff),
    })
    .optional(),
  physical: z
    .object({
      panRangeDeg: z.number().positive().optional(),
      tiltRangeDeg: z.number().positive().optional(),
      beamAngleDeg: z.tuple([z.number().positive(), z.number().positive()]).optional(),
      weightKg: z.number().positive().optional(),
      powerW: z.number().positive().optional(),
    })
    .optional(),
  emitters: z.array(emitterSchema).optional(),
  wheels: z.array(wheelSchema).optional(),
  resources: profileResourcesSchema.optional(),
  modes: z.array(fixtureModeSchema).min(1),
});
export type FixtureProfile = z.infer<typeof fixtureProfileSchema>;
