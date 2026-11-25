import { z } from 'zod';
import { roomObjectIdSchema } from '../ids.js';
import { hexColorSchema } from './common.js';

/**
 * Room objects (set pieces): the things in the room that are not lights, drawn on the 2D plan
 * and shown in 3D so a venue without a digital floor plan can be sketched in minutes
 * (SPEC §4.1, §10.2).
 *
 * They share the **plan coordinate system** (see `venuePlanSchema`): meters, origin at the
 * downstage centre on the floor, +x audience-right, +y upstage, +z up. An object is positioned
 * by its **centre** (`x`, `y`); `widthM` is its extent along its own x axis, `depthM` along its
 * own y axis and `heightM` its extent upward from `elevationM` (default 0, on the floor).
 *
 * `rotationDeg` turns the object **counter-clockwise as seen from above** (the plan's view, and
 * the same direction as a fixture's yaw `rotation.z`). At 0 the object's front faces downstage
 * (toward the audience): a person faces the house, a chair's back is upstage, a piano's keys
 * are downstage.
 */
export const ROOM_OBJECT_TYPES = [
  'rectangle',
  'ellipse',
  'line',
  'polyline',
  'truss',
  'batten',
  'pipe',
  'person',
  'chair',
  'chair-row',
  'drum-kit',
  'piano',
  'keyboard',
  'podium',
  'screen',
  'label',
] as const;
export const roomObjectTypeSchema = z.enum(ROOM_OBJECT_TYPES);
export type RoomObjectType = z.infer<typeof roomObjectTypeSchema>;

/** Types drawn as a line through `points` rather than as a box. */
export const ROOM_LINE_TYPES: readonly RoomObjectType[] = ['line', 'polyline'];
/** Types that can hang fixtures (a bar with an `elevationM`). */
export const ROOM_BAR_TYPES: readonly RoomObjectType[] = ['truss', 'batten', 'pipe'];

const meters = z.number().min(-10_000).max(10_000);

/** A vertex of a line or polyline, in meters relative to the object's centre (before rotation). */
export const roomPointSchema = z.object({ x: meters, y: meters });
export type RoomPoint = z.infer<typeof roomPointSchema>;

const nameField = z.string().trim().max(100);
const rotationField = z.number().min(-360).max(360);
const orderField = z.number().int().min(-1_000_000).max(1_000_000);

/** Field schemas without defaults, shared by create (with defaults) and update (all optional). */
export const roomFieldSchemas = {
  type: roomObjectTypeSchema,
  /** A label such as "Vocal 1" or "Electric guitar"; the text of a `label`. */
  name: nameField,
  /** Centre, meters (plan coordinates). */
  x: meters,
  y: meters,
  widthM: z.number().min(0.01).max(1000),
  depthM: z.number().min(0.01).max(1000),
  heightM: z.number().min(0).max(100),
  /** Counter-clockwise as seen from above, degrees. */
  rotationDeg: rotationField,
  /** `#rrggbb`; unset uses the type's default color. */
  color: hexColorSchema,
  /** Height of the object's underside above the floor (a truss over the stage); default 0. */
  elevationM: z.number().min(0).max(100),
  /** A locked object cannot be moved, resized or deleted until it is unlocked. */
  locked: z.boolean(),
  /** Drawing order on the plan: higher is drawn later (in front). */
  order: orderField,
  /** `line` (exactly 2) and `polyline` (2 or more) only. */
  points: z.array(roomPointSchema).min(2).max(200),
  /** `chair-row` only: number of chairs. */
  count: z.number().int().min(1).max(200),
  /** `chair-row` only: distance between chair centres, meters. */
  spacingM: z.number().min(0.1).max(5),
};

/** The fields of a room object that a creator may give (everything but the id). */
export const roomObjectFields = {
  type: roomFieldSchemas.type,
  name: nameField.default(''),
  x: roomFieldSchemas.x,
  y: roomFieldSchemas.y,
  widthM: roomFieldSchemas.widthM,
  depthM: roomFieldSchemas.depthM,
  heightM: roomFieldSchemas.heightM,
  rotationDeg: rotationField.default(0),
  color: roomFieldSchemas.color.optional(),
  elevationM: roomFieldSchemas.elevationM.optional(),
  locked: z.boolean().default(false),
  order: orderField.default(0),
  points: roomFieldSchemas.points.optional(),
  count: roomFieldSchemas.count.optional(),
  spacingM: roomFieldSchemas.spacingM.optional(),
};

function checkRoomObject(
  value: {
    type: RoomObjectType;
    points?: readonly RoomPoint[] | undefined;
    count?: number | undefined;
    spacingM?: number | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  const issue = (path: string, message: string) =>
    ctx.addIssue({ code: 'custom', path: [path], message });
  if (value.type === 'line' && value.points?.length !== 2) {
    issue('points', 'a line has exactly 2 points');
  } else if (value.type === 'polyline' && !value.points) {
    issue('points', 'a polyline needs at least 2 points');
  } else if (!ROOM_LINE_TYPES.includes(value.type) && value.points) {
    issue('points', `a ${value.type} has no points`);
  }
  if (value.type !== 'chair-row') {
    if (value.count !== undefined) issue('count', 'only a chair-row has a count');
    if (value.spacingM !== undefined) issue('spacingM', 'only a chair-row has a spacing');
  }
}

export const roomObjectSchema = z
  .object({ id: roomObjectIdSchema, ...roomObjectFields })
  .superRefine(checkRoomObject);
export type RoomObject = z.infer<typeof roomObjectSchema>;

/** What `room.create` takes for one object: a room object without its id. */
export const roomObjectInputSchema = z
  .object({ ...roomObjectFields, order: roomFieldSchemas.order.optional() })
  .superRefine(checkRoomObject);
export type RoomObjectInput = z.input<typeof roomObjectInputSchema>;

/** Starting size of each type, in meters (what the 2D palette places). */
export interface RoomObjectDefaults {
  widthM: number;
  depthM: number;
  heightM: number;
  elevationM?: number;
  count?: number;
  spacingM?: number;
  /** A drawn shape is sized by dragging; an icon is placed with a click. */
  drawn: boolean;
}

export const ROOM_OBJECT_DEFAULTS: Readonly<Record<RoomObjectType, RoomObjectDefaults>> = {
  rectangle: { widthM: 3, depthM: 2, heightM: 0.4, drawn: true },
  ellipse: { widthM: 1.5, depthM: 1.5, heightM: 0.4, drawn: true },
  line: { widthM: 2, depthM: 0.01, heightM: 0.05, drawn: true },
  polyline: { widthM: 2, depthM: 2, heightM: 0.1, drawn: true },
  truss: { widthM: 6, depthM: 0.3, heightM: 0.3, elevationM: 5, drawn: true },
  batten: { widthM: 6, depthM: 0.1, heightM: 0.1, elevationM: 5, drawn: true },
  pipe: { widthM: 6, depthM: 0.05, heightM: 0.05, elevationM: 5, drawn: true },
  person: { widthM: 0.5, depthM: 0.4, heightM: 1.75, drawn: false },
  chair: { widthM: 0.45, depthM: 0.45, heightM: 0.9, drawn: false },
  'chair-row': {
    widthM: 4.4,
    depthM: 0.5,
    heightM: 0.9,
    count: 8,
    spacingM: 0.55,
    drawn: true,
  },
  'drum-kit': { widthM: 2, depthM: 1.8, heightM: 1.1, drawn: false },
  piano: { widthM: 1.5, depthM: 2, heightM: 1, drawn: false },
  keyboard: { widthM: 1.3, depthM: 0.5, heightM: 0.9, drawn: false },
  podium: { widthM: 0.6, depthM: 0.5, heightM: 1.1, drawn: false },
  screen: { widthM: 4, depthM: 0.1, heightM: 2.4, elevationM: 0.4, drawn: true },
  label: { widthM: 2, depthM: 0.5, heightM: 0, drawn: false },
};

/** The bounding box of a line's points, as the size `widthM` x `depthM` of the object. */
function pointsExtent(points: readonly RoomPoint[]): { widthM: number; depthM: number } {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y);
    maxY = Math.max(maxY, p.y);
  }
  return {
    widthM: Math.max(0.01, maxX - minX),
    depthM: Math.max(0.01, maxY - minY),
  };
}

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

/**
 * The derived fields of an object, made consistent: a line's size is the box of its points, and
 * a chair row is `count` chairs `spacingM` apart (its width follows). The server applies this to
 * everything it stores; the plan applies it to what it shows while editing.
 */
export function normalizeRoomObject<T extends Omit<RoomObject, 'id'>>(object: T): T {
  if (object.points && ROOM_LINE_TYPES.includes(object.type)) {
    return { ...object, ...pointsExtent(object.points) };
  }
  if (object.type === 'chair-row') {
    const defaults = ROOM_OBJECT_DEFAULTS['chair-row'];
    const count = object.count ?? defaults.count ?? 8;
    const spacingM = object.spacingM ?? defaults.spacingM ?? 0.55;
    return { ...object, count, spacingM, widthM: round3(count * spacingM) };
  }
  return object;
}

/** Plan-coordinate corners of an object's box (counter-clockwise), rotation applied. */
export function roomObjectCorners(
  object: Pick<RoomObject, 'x' | 'y' | 'widthM' | 'depthM' | 'rotationDeg'>,
): [RoomPoint, RoomPoint, RoomPoint, RoomPoint] {
  const r = (object.rotationDeg * Math.PI) / 180;
  const cos = Math.cos(r);
  const sin = Math.sin(r);
  const hw = object.widthM / 2;
  const hd = object.depthM / 2;
  const at = (lx: number, ly: number): RoomPoint => ({
    x: object.x + lx * cos - ly * sin,
    y: object.y + lx * sin + ly * cos,
  });
  return [at(-hw, -hd), at(hw, -hd), at(hw, hd), at(-hw, hd)];
}
