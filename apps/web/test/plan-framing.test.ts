import { roomObjectSchema, venuePlanSchema } from '@beacon/core';
import type { RoomObjectInput } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import { contentBounds, defaultViewArea, roomObjectsBounds } from '../src/lib/plan/framing.js';

const plan = venuePlanSchema.parse({ widthM: 20, depthM: 12 });
const object = (input: RoomObjectInput, n: number) =>
  roomObjectSchema.parse({
    ...input,
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    order: n,
  });

describe('plan framing', () => {
  it('falls back to the plan width and depth when there is nothing', () => {
    expect(defaultViewArea(plan)).toEqual({ minX: -10, maxX: 10, minY: 0, maxY: 12 });
    expect(contentBounds(plan, [], [])).toEqual(defaultViewArea(plan));
    expect(roomObjectsBounds([])).toBeNull();
  });

  it('follows the room objects and the fixtures', () => {
    const stage = object({ type: 'stage', x: 0, y: 3, widthM: 8, depthM: 6, heightM: 0 }, 1);
    expect(contentBounds(plan, [], [stage])).toEqual({ minX: -4, maxX: 4, minY: 0, maxY: 6 });
    // A fixture outside the deck widens the frame.
    expect(contentBounds(plan, [{ x: 7, y: 9 }], [stage])).toMatchObject({
      minX: -4,
      maxX: 7,
      minY: 0,
      maxY: 9,
    });
    // Fixtures alone frame the fixtures, not the old stage box.
    expect(
      contentBounds(
        plan,
        [
          { x: 1, y: 1 },
          { x: 3, y: 5 },
        ],
        [],
      ),
    ).toMatchObject({ minX: 1, maxX: 3, minY: 1, maxY: 5 });
  });

  it('a moved stage moves the frame', () => {
    const stage = object({ type: 'stage', x: 30, y: 3, widthM: 8, depthM: 6, heightM: 0 }, 1);
    const rect = contentBounds(plan, [], [stage]);
    expect(rect.minX).toBe(26);
    expect(rect.maxX).toBe(34);
  });
});
