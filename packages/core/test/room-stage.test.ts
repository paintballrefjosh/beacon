import { describe, expect, it } from 'vitest';
import {
  ROOM_OBJECT_DEFAULTS,
  defaultStageObjects,
  roomLabelWidth,
  roomObjectInputSchema,
  roomObjectSchema,
  stageArea,
} from '../src/index.js';

describe('the stage as a room object', () => {
  it('is a plain rectangle type with a deck height of 0 by default', () => {
    expect(ROOM_OBJECT_DEFAULTS.stage).toMatchObject({ heightM: 0, drawn: true });
    const parsed = roomObjectInputSchema.parse({
      type: 'stage',
      x: 0,
      y: 3,
      widthM: 8,
      depthM: 6,
      heightM: 0,
    });
    expect(parsed).toMatchObject({ type: 'stage', rotationDeg: 0, locked: false, name: '' });
    // Only lines have points.
    expect(
      roomObjectInputSchema.safeParse({
        type: 'stage',
        x: 0,
        y: 0,
        widthM: 1,
        depthM: 1,
        heightM: 0,
        points: [
          { x: 0, y: 0 },
          { x: 1, y: 1 },
        ],
      }).success,
    ).toBe(false);
  });

  it('is seeded as one stage and the UPSTAGE and AUDIENCE labels', () => {
    const [stage, upstage, audience] = defaultStageObjects({ widthM: 20, depthM: 12 });
    expect(stage).toMatchObject({
      type: 'stage',
      x: 0,
      y: 6,
      widthM: 20,
      depthM: 12,
      heightM: 0,
    });
    expect(upstage).toMatchObject({ type: 'label', name: 'UPSTAGE', x: 0 });
    expect(audience).toMatchObject({ type: 'label', name: 'AUDIENCE', x: 0 });
    // The captions sit just outside the two edges.
    expect(upstage?.y).toBeGreaterThan(12);
    expect(upstage?.y).toBeLessThan(14);
    expect(audience?.y).toBeLessThan(0);
    expect(audience?.y).toBeGreaterThan(-2);
    // The stage is behind its captions, which are behind everything the user adds.
    const orders = [stage?.order, upstage?.order, audience?.order].map(Number);
    expect(orders).toEqual([...orders].sort((a, b) => a - b));
    expect(orders[2]).toBeLessThan(1);
    // They are all valid objects (the label is as wide as its text).
    for (const input of [stage, upstage, audience]) {
      expect(roomObjectSchema.safeParse({ ...input, id: crypto.randomUUID() }).success).toBe(true);
    }
    expect(upstage?.widthM).toBe(roomLabelWidth('UPSTAGE', upstage?.depthM ?? 0));
  });

  it('takes other texts and another drawing order', () => {
    const objects = defaultStageObjects(
      { widthM: 4, depthM: 3 },
      { upstage: 'FOND', audience: 'PUBLIC' },
      -10,
    );
    expect(objects.map((o) => o.name)).toEqual(['', 'FOND', 'PUBLIC']);
    expect(objects.map((o) => o.order)).toEqual([-10, -9, -8]);
  });
});

describe('stageArea', () => {
  const stage = (x: number, y: number, widthM: number, depthM: number, rotationDeg = 0) => ({
    type: 'stage' as const,
    x,
    y,
    widthM,
    depthM,
    rotationDeg,
  });

  it('is the plan default when there is no stage object', () => {
    expect(stageArea([], { widthM: 20, depthM: 12 })).toEqual({
      x: 0,
      y: 6,
      widthM: 20,
      depthM: 12,
    });
    // Other objects are not the stage.
    expect(
      stageArea([{ ...stage(0, 0, 3, 3), type: 'rectangle' }], { widthM: 8, depthM: 4 }),
    ).toMatchObject({ widthM: 8, depthM: 4 });
  });

  it('is the box around every stage object, rotation included', () => {
    expect(stageArea([stage(0, 6, 20, 12)], { widthM: 1, depthM: 1 })).toEqual({
      x: 0,
      y: 6,
      widthM: 20,
      depthM: 12,
    });
    // A riser at the back widens the area upstage.
    const area = stageArea([stage(0, 3, 10, 6), stage(0, 8, 4, 4)], { widthM: 1, depthM: 1 });
    expect(area).toMatchObject({ x: 0, y: 5, widthM: 10, depthM: 10 });
    // A deck turned 90 degrees swaps its sides.
    const turned = stageArea([stage(0, 0, 10, 2, 90)], { widthM: 1, depthM: 1 });
    expect(turned.widthM).toBeCloseTo(2, 6);
    expect(turned.depthM).toBeCloseTo(10, 6);
  });
});
