import { describe, expect, it } from 'vitest';
import { buildSlotLayout, DIMMER_CURVE_IDS } from '../src/index.js';
import type { FixtureProfile } from '../src/index.js';
import { ch, fixture, fid, profile, rgbProfile, wheel } from './program-helpers.js';

function layout(fixtures: ReturnType<typeof fixture>[], profiles: FixtureProfile[]) {
  return buildSlotLayout(fixtures, profiles);
}

describe('buildSlotLayout', () => {
  it('creates one slot per channel with addresses, keys and defaults', () => {
    const p = profile([
      ch(0, 'Dimmer', { default: 0.25 }),
      ch(1, 'Pan', { resolution: 16 }),
      ch(3, 'Zoom'),
    ]);
    const f = fixture(1, p, { patch: { universe: 2, address: 10 } });
    const { slots, index, diagnostics } = layout([f], [p]);
    expect(diagnostics).toEqual([]);
    expect(slots.map((s) => s.key)).toEqual([`${f.id}/Dimmer`, `${f.id}/Pan`, `${f.id}/Zoom`]);
    expect(slots[0]).toMatchObject({
      universe: 2,
      address: 10,
      resolution: 8,
      default: 0.25,
      intensity: true,
      category: 'Intensity',
      scaledBy: -1,
    });
    expect(slots[1]).toMatchObject({ address: 11, resolution: 16, category: 'Position' });
    expect(slots[2]).toMatchObject({ address: 13, category: 'Beam', intensity: false });
    expect(index.fixtureSlots(f.id)).toEqual([0, 1, 2]);
    expect(index.intensitySlots(f.id)).toEqual([0]);
    expect(index.indexOfKey(`${f.id}/Zoom`)).toBe(2);
    expect(index.fixtureSlots('nope')).toEqual([]);
  });

  it('gives unpatched fixtures slots at universe 0 / address 0', () => {
    const p = profile([ch(0, 'Dimmer'), ch(1, 'Zoom')]);
    const f = fixture(1, p, { patch: null });
    const { slots } = layout([f], [p]);
    expect(slots).toHaveLength(2);
    expect(slots.every((s) => s.universe === 0 && s.address === 0)).toBe(true);
  });

  it('adds a virtual dimmer to emitter-only fixtures and scales the emitters', () => {
    const p = rgbProfile();
    const f = fixture(1, p);
    const { slots, index } = layout([f], [p]);
    expect(slots.map((s) => s.attribute)).toEqual([
      'ColorAdd_R',
      'ColorAdd_G',
      'ColorAdd_B',
      'Dimmer',
    ]);
    const dimmer = slots[3];
    expect(dimmer).toMatchObject({
      key: `${f.id}/Dimmer`,
      universe: 0,
      address: 0,
      intensity: true,
      default: 0,
      scaledBy: -1,
    });
    expect(slots.slice(0, 3).every((s) => s.scaledBy === 3)).toBe(true);
    expect(index.intensitySlots(f.id)).toEqual([3]);
    expect(index.channelOf(3)).toBeUndefined();
    expect(index.slotsForKey(f.id, 'Dimmer')).toEqual([3]);
  });

  it('keeps global indexes right with several fixtures and a virtual dimmer', () => {
    const rgb = rgbProfile();
    const par = profile([ch(0, 'Dimmer')]);
    const { slots, index } = layout(
      [fixture(1, par), fixture(2, rgb), fixture(3, rgb, { patch: null })],
      [rgb, par],
    );
    expect(slots).toHaveLength(1 + 4 + 4);
    expect(slots[1]?.scaledBy).toBe(4); // fixture 2 virtual dimmer is slot 4
    expect(slots[5]?.scaledBy).toBe(8);
    expect(index.intensitySlots(fid(2))).toEqual([4]);
  });

  it('does not add a virtual dimmer when the profile has a real Dimmer', () => {
    const p = profile([ch(0, 'Dimmer'), ch(1, 'ColorAdd_R'), ch(2, 'ColorAdd_G')]);
    const { slots } = layout([fixture(1, p)], [p]);
    expect(slots).toHaveLength(3);
    expect(slots.every((s) => s.scaledBy === -1)).toBe(true);
  });

  it('handles 16-bit and 24-bit channels', () => {
    const p = profile([ch(0, 'Dimmer', { resolution: 16 }), ch(2, 'Pan', { resolution: 24 })]);
    const { slots } = layout([fixture(1, p, { patch: { universe: 1, address: 100 } })], [p]);
    expect(slots[0]).toMatchObject({ address: 100, resolution: 16 });
    expect(slots[1]).toMatchObject({ address: 102, resolution: 24 });
  });

  it('keys per-cell channels with .cell and resolves bare vs cell keys', () => {
    const p = profile(
      [
        ch(0, 'Dimmer'),
        ch(1, 'ColorAdd_R', { cell: 0 }),
        ch(2, 'ColorAdd_G', { cell: 0 }),
        ch(3, 'ColorAdd_R', { cell: 1 }),
        ch(4, 'ColorAdd_G', { cell: 1 }),
      ],
      { cells: 2 },
    );
    const f = fixture(1, p);
    const { slots, index } = layout([f], [p]);
    expect(slots.map((s) => s.attribute)).toEqual([
      'Dimmer',
      'ColorAdd_R.0',
      'ColorAdd_G.0',
      'ColorAdd_R.1',
      'ColorAdd_G.1',
    ]);
    expect(index.slotsForKey(f.id, 'ColorAdd_R')).toEqual([1, 3]);
    expect(index.slotsForKey(f.id, 'ColorAdd_R.1')).toEqual([3]);
    expect(index.slotsForKey(f.id, 'ColorAdd_R.2')).toEqual([]);
    expect(index.slotsForKey(f.id, 'Dimmer')).toEqual([0]);
    expect(index.slotByKey(f.id, 'ColorAdd_G.1')).toBe(4);
    expect(index.slotByKey(f.id, 'ColorAdd_G')).toBe(-1);
    expect(index.cellOf(3)).toBe(1);
    expect(index.cellOf(0)).toBe(-1);
  });

  it('gives a pixel bar one virtual dimmer scaling every cell emitter', () => {
    const p = profile([ch(0, 'ColorAdd_R', { cell: 0 }), ch(1, 'ColorAdd_R', { cell: 1 })], {
      cells: 2,
    });
    const { slots } = layout([fixture(1, p)], [p]);
    expect(slots).toHaveLength(3);
    expect(slots[0]?.scaledBy).toBe(2);
    expect(slots[1]?.scaledBy).toBe(2);
  });

  it('classifies snap channels', () => {
    const p = profile([
      ch(0, 'Dimmer'),
      ch(1, 'Pan'),
      ch(2, 'Gobo1'),
      ch(3, 'Gobo1Pos'),
      ch(4, 'Color1'),
      ch(5, 'Control1'),
      ch(6, 'Shutter1', {
        capabilities: [
          { id: 'c', name: 'Closed', kind: 'closed', dmxFrom: 0, dmxTo: 9 },
          { id: 'o', name: 'Open', kind: 'open', dmxFrom: 10, dmxTo: 19 },
          { id: 's', name: 'Strobe', kind: 'strobe', dmxFrom: 20, dmxTo: 255 },
        ],
      }),
      ch(7, 'Prism1', {
        capabilities: [
          { id: 'o', name: 'Open', kind: 'open', dmxFrom: 0, dmxTo: 9 },
          { id: 'p', name: 'Prism', kind: 'slot', dmxFrom: 10, dmxTo: 255 },
        ],
      }),
      ch(8, 'Zoom', {
        capabilities: [{ id: 'z', name: 'Wide', kind: 'slot', dmxFrom: 0, dmxTo: 255 }],
      }),
      ch(9, 'DisplayIntensity'),
    ]);
    const { slots } = layout([fixture(1, p)], [p]);
    const snap = Object.fromEntries(slots.map((s) => [s.attribute, s.snap]));
    expect(snap).toEqual({
      Dimmer: false,
      Pan: false,
      Gobo1: true,
      Gobo1Pos: false,
      Color1: true,
      Control1: true,
      Shutter1: false, // contains a continuous strobe range
      Prism1: true,
      Zoom: true, // every capability is a discrete slot
      DisplayIntensity: false,
    });
  });

  it('applies pan/tilt invert, dimmer curve, and swapPanTilt', () => {
    const p = profile([
      ch(0, 'Pan', { resolution: 16, default: 0.5 }),
      ch(2, 'Tilt', { default: 0.3 }),
      ch(3, 'Dimmer'),
    ]);
    const f = fixture(1, p, {
      invertPan: true,
      invertTilt: false,
      dimmerCurve: 'square',
      patch: { universe: 1, address: 1 },
    });
    const { slots } = layout([f], [p]);
    expect(slots[0]).toMatchObject({ invert: true, address: 1, resolution: 16 });
    expect(slots[1]).toMatchObject({ invert: false, address: 3 });
    expect(slots[2]).toMatchObject({ curve: DIMMER_CURVE_IDS.square, intensity: true });
    expect(slots[0]?.curve).toBe(0);

    const swapped = layout([{ ...f, swapPanTilt: true, invertTilt: true }], [p]).slots;
    // Pan attribute now drives the tilt channel and vice versa; invert stays with the attribute.
    expect(swapped[0]).toMatchObject({
      attribute: 'Pan',
      address: 3,
      resolution: 8,
      default: 0.3,
      invert: true,
    });
    expect(swapped[1]).toMatchObject({
      attribute: 'Tilt',
      address: 1,
      resolution: 16,
      default: 0.5,
      invert: true,
    });
  });

  it('does not swap when only one of Pan/Tilt exists', () => {
    const p = profile([ch(0, 'Pan')]);
    const { slots } = layout([fixture(1, p, { swapPanTilt: true })], [p]);
    expect(slots[0]?.address).toBe(1);
  });

  describe('pan/tilt offset', () => {
    const panTilt = () => [
      ch(0, 'Pan', { resolution: 16 }),
      ch(2, 'Tilt', { resolution: 16 }),
      ch(4, 'Dimmer'),
    ];

    it('is the offset in degrees over the profile range, per axis', () => {
      const p = profile(panTilt(), { physical: { panRangeDeg: 540, tiltRangeDeg: 270 } });
      const f = fixture(1, p, { panOffsetDeg: 27, tiltOffsetDeg: -13.5 });
      const { slots, diagnostics } = layout([f], [p]);
      expect(diagnostics).toEqual([]);
      expect(slots[0]?.offset).toBeCloseTo(0.05, 10);
      expect(slots[1]?.offset).toBeCloseTo(-0.05, 10);
      expect(slots[2]?.offset).toBe(0); // not a pan/tilt slot
    });

    it('is 0 without an offset, and does not need a range then', () => {
      const p = profile(panTilt());
      const { slots, diagnostics } = layout([fixture(1, p)], [p]);
      expect(diagnostics).toEqual([]);
      expect(slots.map((s) => s.offset)).toEqual([0, 0, 0]);
    });

    it('clamps to -1..1', () => {
      const p = profile(panTilt(), { physical: { panRangeDeg: 100, tiltRangeDeg: 100 } });
      const { slots } = layout([fixture(1, p, { panOffsetDeg: 250, tiltOffsetDeg: -250 })], [p]);
      expect(slots[0]?.offset).toBe(1);
      expect(slots[1]?.offset).toBe(-1);
    });

    it('is ignored with a warning when the range is unknown', () => {
      const p = profile(panTilt(), { physical: { panRangeDeg: 540 } });
      const f = fixture(1, p, { panOffsetDeg: 54, tiltOffsetDeg: 10 });
      const { slots, diagnostics } = layout([f], [p]);
      expect(slots[0]?.offset).toBeCloseTo(0.1, 10); // pan range known
      expect(slots[1]?.offset).toBe(0); // no tiltRangeDeg
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toMatchObject({
        level: 'warning',
        ref: { fixtureId: f.id },
      });
      expect(diagnostics[0]?.message).toContain('tilt offset');
      expect(diagnostics[0]?.message).toContain('physical.tiltRangeDeg');
    });

    it('does not warn about an axis the fixture does not have', () => {
      const p = profile([ch(0, 'Pan'), ch(1, 'Dimmer')]);
      const { diagnostics } = layout([fixture(1, p, { tiltOffsetDeg: 10 })], [p]);
      expect(diagnostics).toEqual([]);
    });

    it('uses the range of the DMX channel the attribute drives with swapPanTilt', () => {
      const p = profile(panTilt(), { physical: { panRangeDeg: 540, tiltRangeDeg: 270 } });
      const f = fixture(1, p, { swapPanTilt: true, panOffsetDeg: 27, tiltOffsetDeg: 27 });
      const { slots } = layout([f], [p]);
      // The Pan attribute drives the tilt channel (270 deg), the Tilt attribute the pan channel.
      expect(slots[0]).toMatchObject({ attribute: 'Pan', address: 3 });
      expect(slots[0]?.offset).toBeCloseTo(0.1, 10);
      expect(slots[1]).toMatchObject({ attribute: 'Tilt', address: 1 });
      expect(slots[1]?.offset).toBeCloseTo(0.05, 10);
    });

    it('keeps the own range when swapPanTilt cannot swap (only one axis)', () => {
      const p = profile([ch(0, 'Pan')], { physical: { panRangeDeg: 360, tiltRangeDeg: 90 } });
      const { slots } = layout([fixture(1, p, { swapPanTilt: true, panOffsetDeg: 36 })], [p]);
      expect(slots[0]?.offset).toBeCloseTo(0.1, 10);
    });

    it('applies to every cell of a multi-cell fixture, with inversion kept separate', () => {
      const p = profile([ch(0, 'Pan', { cell: 0 }), ch(1, 'Pan', { cell: 1 }), ch(2, 'Dimmer')], {
        cells: 2,
        physical: { panRangeDeg: 200 },
      });
      const { slots } = layout([fixture(1, p, { panOffsetDeg: 20, invertPan: true })], [p]);
      expect(slots[0]).toMatchObject({ attribute: 'Pan.0', invert: true });
      expect(slots[0]?.offset).toBeCloseTo(0.1, 10);
      expect(slots[1]?.offset).toBeCloseTo(0.1, 10);
    });
  });

  it('reports fixtures with a missing profile or mode and skips them', () => {
    const p = profile([ch(0, 'Dimmer')]);
    const missingProfile = fixture(1, profile([ch(0, 'Dimmer')]));
    const missingMode = { ...fixture(2, p), modeId: 'nope' as never };
    const ok = fixture(3, p);
    const { slots, diagnostics, index } = layout([missingProfile, missingMode, ok], [p]);
    expect(slots).toHaveLength(1);
    expect(index.hasFixture(ok.id)).toBe(true);
    expect(index.hasFixture(missingProfile.id)).toBe(false);
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics.every((d) => d.level === 'error')).toBe(true);
    expect(diagnostics[0]?.ref?.fixtureId).toBe(missingProfile.id);
  });

  it('accepts a Map of profiles and ignores duplicate attribute keys', () => {
    const p = profile([ch(0, 'Dimmer'), ch(1, 'Dimmer')]);
    const { slots, diagnostics } = buildSlotLayout([fixture(1, p)], new Map([[p.id, p]]));
    expect(slots).toHaveLength(1);
    expect(diagnostics[0]?.level).toBe('warning');
  });

  it('builds wheel colour data only for coloured wheels', () => {
    const p = profile(
      [
        ch(0, 'Color1', {
          capabilities: [
            { id: 'a', name: 'Red', dmxFrom: 0, dmxTo: 9, wheelId: 'w', slotIndex: 0 },
          ],
        }),
      ],
      { wheels: [wheel('w', 'color', ['#ff0000'])] },
    );
    const f = fixture(1, p);
    const { index } = layout([f], [p]);
    expect(index.colorModel(f.id).cells).toHaveLength(1);
    expect(index.colorModel('unknown').cells).toHaveLength(0);
  });
});
