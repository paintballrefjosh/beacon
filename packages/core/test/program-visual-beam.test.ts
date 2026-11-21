import { describe, expect, it } from 'vitest';
import {
  buildVisualLayoutFromContext,
  createProgramContext,
  fixtureStateEventSchema,
  fixtureVisualState,
} from '../src/index.js';
import type { Wheel } from '../src/index.js';
import { ch, fixture, profile, wheel } from './program-helpers.js';

type Caps = NonNullable<Parameters<typeof ch>[2]>['capabilities'];

function setup(channels: ReturnType<typeof ch>[], extra: Parameters<typeof profile>[1] = {}) {
  const p = profile(channels, extra);
  const f = fixture(1, p);
  const { ctx } = createProgramContext({ fixtures: [f], profiles: [p] });
  const layout = buildVisualLayoutFromContext(ctx);
  const visual = (set: Record<string, number>) => {
    const values = new Float32Array(ctx.slots.length);
    for (const [attr, v] of Object.entries(set)) {
      const i = ctx.index.slotByKey(f.id, attr);
      if (i < 0) throw new Error(`no slot ${attr}`);
      values[i] = v;
    }
    return fixtureVisualState(values, layout)[0]!;
  };
  return { visual };
}

const dmx = (n: number) => n / 255;

const goboWheel: Wheel = {
  id: 'g1',
  name: 'Gobos',
  kind: 'gobo',
  slots: [{ name: 'Open' }, { name: 'Dots', image: 'wheels/dots.png' }, { name: 'Breakup' }],
};
const goboCaps: Caps = [
  { id: 'o', name: 'Open', kind: 'open', dmxFrom: 0, dmxTo: 9, wheelId: 'g1', slotIndex: 0 },
  { id: 'd', name: 'Dots', kind: 'slot', dmxFrom: 10, dmxTo: 19, wheelId: 'g1', slotIndex: 1 },
  { id: 'b', name: 'Breakup', kind: 'slot', dmxFrom: 20, dmxTo: 29, wheelId: 'g1', slotIndex: 2 },
];

describe('fixtureVisualState beam fields', () => {
  it('omits every beam field for a plain dimmer and for defaults', () => {
    const { visual } = setup([ch(0, 'Dimmer')]);
    const v = visual({ Dimmer: 1 });
    for (const key of ['zoom', 'strobeHz', 'shutterClosed', 'gobo', 'prism', 'iris']) {
      expect(v).not.toHaveProperty(key);
    }
    const head = setup(
      [
        ch(0, 'Dimmer'),
        ch(1, 'Shutter1', {
          capabilities: [
            { id: 'c', name: 'Closed', kind: 'closed', dmxFrom: 0, dmxTo: 3 },
            { id: 'o', name: 'Open', kind: 'open', dmxFrom: 4, dmxTo: 7 },
            { id: 's', name: 'Strobe', kind: 'strobe', dmxFrom: 8, dmxTo: 255 },
          ],
        }),
        ch(2, 'Gobo1', { capabilities: goboCaps }),
        ch(3, 'Prism1', {
          capabilities: [
            { id: 'po', name: 'Open', kind: 'open', dmxFrom: 0, dmxTo: 9 },
            { id: 'p3', name: '3 facet', dmxFrom: 10, dmxTo: 255 },
          ],
        }),
      ],
      { wheels: [goboWheel] },
    );
    const open = head.visual({ Dimmer: 1, Shutter1: dmx(5) });
    expect(open).not.toHaveProperty('strobeHz');
    expect(open).not.toHaveProperty('shutterClosed');
    expect(open).not.toHaveProperty('gobo');
    expect(open).not.toHaveProperty('prism');
  });

  it('zoom is the raw value without physical info and normalized to the angle range with it', () => {
    const plain = setup([ch(0, 'Zoom')]);
    expect(plain.visual({ Zoom: 0.25 }).zoom).toBeCloseTo(0.25);
    // Channel runs wide (40 deg) to narrow (10 deg); profile range 10..40.
    const reversed = setup(
      [
        ch(0, 'Zoom', {
          capabilities: [
            {
              id: 'z',
              name: 'Zoom',
              dmxFrom: 0,
              dmxTo: 255,
              physicalFrom: 40,
              physicalTo: 10,
              physicalUnit: 'deg',
            },
          ],
        }),
      ],
      { physical: { beamAngleDeg: [10, 40] } },
    );
    expect(reversed.visual({ Zoom: 0 }).zoom).toBeCloseTo(1);
    expect(reversed.visual({ Zoom: 1 }).zoom).toBeCloseTo(0);
    expect(reversed.visual({ Zoom: 0.5 }).zoom).toBeCloseTo(0.5, 1);
    // Without physical.beamAngleDeg the capability extremes are used.
    const noRange = setup([
      ch(0, 'Zoom', {
        capabilities: [
          {
            id: 'z',
            name: 'Z',
            dmxFrom: 0,
            dmxTo: 255,
            physicalFrom: 5,
            physicalTo: 25,
            physicalUnit: 'deg',
          },
        ],
      }),
    ]);
    expect(noRange.visual({ Zoom: 1 }).zoom).toBeCloseTo(1);
  });

  const shutter = (attr: string) =>
    setup([
      ch(0, 'Dimmer'),
      ch(1, attr, {
        capabilities: [
          { id: 'c', name: 'Closed', kind: 'closed', dmxFrom: 0, dmxTo: 9 },
          { id: 'o', name: 'Open', kind: 'open', dmxFrom: 10, dmxTo: 99 },
          {
            id: 's',
            name: 'Strobe',
            kind: 'strobe',
            dmxFrom: 100,
            dmxTo: 200,
            physicalFrom: 1,
            physicalTo: 11,
            physicalUnit: 'Hz',
          },
          { id: 's2', name: 'Fast', kind: 'strobe', dmxFrom: 201, dmxTo: 255 },
        ],
      }),
    ]);

  it('derives shutter closed and strobe Hz from capabilities', () => {
    const { visual } = shutter('Shutter1');
    expect(visual({ Shutter1: dmx(3) })).toMatchObject({ shutterClosed: true });
    expect(visual({ Shutter1: dmx(50) })).not.toHaveProperty('shutterClosed');
    expect(visual({ Shutter1: dmx(50) })).not.toHaveProperty('strobeHz');
    expect(visual({ Shutter1: dmx(150) }).strobeHz).toBeCloseTo(6, 0);
    expect(visual({ Shutter1: dmx(255) }).strobeHz).toBeCloseTo(20, 0);
  });

  it('a dedicated strobe channel without capabilities maps 1..20 Hz, a plain shutter stays open', () => {
    const dedicated = setup([ch(0, 'Dimmer'), ch(1, 'Strobe')]);
    expect(dedicated.visual({ Strobe: 0 })).not.toHaveProperty('strobeHz');
    expect(dedicated.visual({ Strobe: 1 }).strobeHz).toBeCloseTo(20, 0);
    const plain = setup([ch(0, 'Dimmer'), ch(1, 'Shutter1')]);
    expect(plain.visual({ Shutter1: 1 })).not.toHaveProperty('strobeHz');
  });

  it('derives the gobo slot and rotation, and omits open slots', () => {
    const { visual } = setup(
      [
        ch(0, 'Dimmer'),
        ch(1, 'Gobo1', { capabilities: goboCaps }),
        ch(2, 'Gobo1Pos', {
          capabilities: [
            {
              id: 'a',
              name: 'Index',
              kind: 'rotation',
              dmxFrom: 0,
              dmxTo: 127,
              physicalFrom: 0,
              physicalTo: 360,
              physicalUnit: 'deg',
            },
            {
              id: 'r',
              name: 'Spin',
              kind: 'rotation',
              dmxFrom: 128,
              dmxTo: 255,
              physicalFrom: 0,
              physicalTo: 120,
              physicalUnit: 'rpm',
            },
          ],
        }),
      ],
      { wheels: [goboWheel] },
    );
    expect(visual({ Gobo1: dmx(3) })).not.toHaveProperty('gobo');
    const dots = visual({ Gobo1: dmx(15) });
    expect(dots.gobo).toEqual({ wheelId: 'g1', slotIndex: 1 });
    const turned = visual({ Gobo1: dmx(25), Gobo1Pos: dmx(64) });
    expect(turned.gobo?.slotIndex).toBe(2);
    expect(turned.gobo?.rotationDeg).toBeCloseTo(181.5, 1);
    const spinning = visual({ Gobo1: dmx(15), Gobo1Pos: 1 });
    expect(spinning.gobo?.spinHz).toBeCloseTo(2, 1);
    expect(spinning.gobo).not.toHaveProperty('rotationDeg');
  });

  it('gobo rotation without capabilities maps to degrees', () => {
    const { visual } = setup([ch(0, 'Gobo1', { capabilities: goboCaps }), ch(1, 'Gobo1Pos')], {
      wheels: [goboWheel],
    });
    expect(visual({ Gobo1: dmx(15), Gobo1Pos: 0.5 }).gobo?.rotationDeg).toBeCloseTo(180, 0);
  });

  it('derives prism from non-open capabilities', () => {
    const { visual } = setup([
      ch(0, 'Prism1', {
        capabilities: [
          { id: 'po', name: 'Open', kind: 'open', dmxFrom: 0, dmxTo: 9 },
          { id: 'p3', name: '3 facet', dmxFrom: 10, dmxTo: 255 },
        ],
      }),
    ]);
    expect(visual({ Prism1: dmx(5) })).not.toHaveProperty('prism');
    expect(visual({ Prism1: dmx(100) }).prism).toBe(true);
  });

  it('derives the iris closed fraction', () => {
    const percent = setup([
      ch(0, 'Iris', {
        capabilities: [
          {
            id: 'i',
            name: 'Iris',
            dmxFrom: 0,
            dmxTo: 255,
            physicalFrom: 100,
            physicalTo: 20,
            physicalUnit: '%',
          },
        ],
      }),
    ]);
    expect(percent.visual({ Iris: 0 })).not.toHaveProperty('iris');
    expect(percent.visual({ Iris: 1 }).iris).toBeCloseTo(0.8, 2);
    const leadingOpen = setup([
      ch(0, 'Iris', {
        capabilities: [
          { id: 'o', name: 'Open', kind: 'open', dmxFrom: 0, dmxTo: 9 },
          { id: 'c', name: 'Closing', dmxFrom: 10, dmxTo: 255 },
        ],
      }),
    ]);
    expect(leadingOpen.visual({ Iris: dmx(9) })).not.toHaveProperty('iris');
    expect(leadingOpen.visual({ Iris: 1 }).iris).toBeCloseTo(1, 2);
    // No hint: not reported.
    expect(setup([ch(0, 'Iris')]).visual({ Iris: 1 })).not.toHaveProperty('iris');
  });

  it('colour wheel slots still colour the fixture and the schema accepts the beam fields', () => {
    const { visual } = setup(
      [
        ch(0, 'Dimmer'),
        ch(1, 'Color1', {
          capabilities: [
            {
              id: 'o',
              name: 'Open',
              kind: 'open',
              dmxFrom: 0,
              dmxTo: 9,
              wheelId: 'w',
              slotIndex: 0,
            },
            {
              id: 'r',
              name: 'Red',
              kind: 'slot',
              dmxFrom: 10,
              dmxTo: 19,
              wheelId: 'w',
              slotIndex: 1,
            },
          ],
        }),
      ],
      { wheels: [wheel('w', 'color', [undefined, '#ff0000'])] },
    );
    const v = visual({ Dimmer: 1, Color1: dmx(15) });
    expect(v.color.r).toBeGreaterThan(0.9);
    expect(v.color.g).toBeLessThan(0.1);
    const parsed = fixtureStateEventSchema.parse({
      programVersion: 1,
      full: true,
      fixtures: [
        {
          ...v,
          fixtureId: crypto.randomUUID(),
          zoom: 0.5,
          strobeHz: 4,
          shutterClosed: false,
          gobo: { wheelId: 'g1', slotIndex: 1, rotationDeg: 30 },
          prism: true,
          iris: 0.3,
        },
      ],
    });
    expect(parsed.fixtures[0]?.gobo?.slotIndex).toBe(1);
  });
});
