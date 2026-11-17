import { describe, expect, it } from 'vitest';
import {
  buildRows,
  formatAddress,
  parseAddressInput,
  selectionAfterArrow,
  selectionAfterClick,
} from '../src/lib/patch-rows.js';
import { makeFixture, makeProfile } from './rig-helpers.js';

describe('formatAddress', () => {
  it('pads the address to three digits', () => {
    expect(formatAddress(1, 1)).toBe('1.001');
    expect(formatAddress(12, 345)).toBe('12.345');
  });
});

describe('buildRows', () => {
  const profile = makeProfile();
  const a = makeFixture(profile, { number: 102, name: 'Back', universe: 1, address: 10 });
  const b = makeFixture(profile, { number: 101, name: 'Front', universe: 1, address: 1 });
  const c = makeFixture(profile, { number: 5, name: 'Spare' });
  const wide = makeFixture(profile, { number: 103, name: 'Edge', universe: 2, address: 511 });

  it('sorts by number, separates unpatched fixtures and computes spans', () => {
    const { patched, unpatched } = buildRows([a, b, c, wide], [profile], []);
    expect(patched.map((r) => r.number)).toEqual([101, 102, 103]);
    expect(unpatched.map((r) => r.number)).toEqual([5]);
    const front = patched[0];
    expect(front).toMatchObject({
      universe: 1,
      address: 1,
      endAddress: 3,
      footprint: 3,
      profileLabel: 'Chauvet SlimPAR 56',
      modeName: '3-channel',
      overflow: false,
    });
    expect(patched[2]?.overflow).toBe(true);
  });

  it('marks both fixtures of a conflict and survives a missing profile', () => {
    const conflict = {
      universe: 1,
      from: 1,
      to: 3,
      fixtures: [
        { id: a.id, number: a.number, name: a.name },
        { id: b.id, number: b.number, name: b.name },
      ],
    };
    const { patched } = buildRows([a, b], [], [conflict] as never);
    expect(patched[0]?.conflictsWith.map((f) => f.number)).toEqual([102]);
    expect(patched[1]?.conflictsWith.map((f) => f.number)).toEqual([101]);
    expect(patched[0]?.profileLabel).toBe('');
    expect(patched[0]?.footprint).toBe(0);
  });
});

describe('parseAddressInput', () => {
  it('reads universe.address in the usual spellings', () => {
    for (const text of ['2.045', '2/45', '2:45', ' 2 . 45 ']) {
      expect(parseAddressInput(text, 1)).toEqual({ kind: 'patch', universe: 2, address: 45 });
    }
  });

  it('keeps the current universe for a bare address and defaults to universe 1', () => {
    expect(parseAddressInput('45', 3)).toEqual({ kind: 'patch', universe: 3, address: 45 });
    expect(parseAddressInput('45', null)).toEqual({ kind: 'patch', universe: 1, address: 45 });
  });

  it('treats an empty cell as unpatch and rejects nonsense with a reason', () => {
    expect(parseAddressInput('  ', 1)).toEqual({ kind: 'unpatch' });
    expect(parseAddressInput('abc', 1)).toEqual({ kind: 'error', reason: 'format' });
    expect(parseAddressInput('1.513', 1)).toEqual({ kind: 'error', reason: 'address' });
    expect(parseAddressInput('1.0', 1)).toEqual({ kind: 'error', reason: 'address' });
    expect(parseAddressInput('0.5', 1)).toEqual({ kind: 'error', reason: 'universe' });
    expect(parseAddressInput('64000.5', 1)).toEqual({ kind: 'error', reason: 'universe' });
  });
});

describe('selection helpers', () => {
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const none = { shift: false, toggle: false };

  it('plain click selects one row and sets the anchor', () => {
    expect(selectionAfterClick(['a', 'b'], ids, 'c', none, 'a')).toEqual({
      selection: ['c'],
      anchor: 'c',
    });
  });

  it('ctrl-click toggles a row', () => {
    const toggle = { shift: false, toggle: true };
    expect(selectionAfterClick(['a'], ids, 'c', toggle, 'a').selection).toEqual(['a', 'c']);
    expect(selectionAfterClick(['a', 'c'], ids, 'c', toggle, 'c').selection).toEqual(['a']);
  });

  it('shift-click selects the range from the anchor, in either direction', () => {
    const shift = { shift: true, toggle: false };
    expect(selectionAfterClick(['b'], ids, 'd', shift, 'b')).toEqual({
      selection: ['b', 'c', 'd'],
      anchor: 'b',
    });
    expect(selectionAfterClick(['d'], ids, 'b', shift, 'd').selection).toEqual(['b', 'c', 'd']);
  });

  it('ctrl+shift adds the range to what was selected', () => {
    const both = { shift: true, toggle: true };
    expect(selectionAfterClick(['a', 'd'], ids, 'e', both, 'd').selection).toEqual(['a', 'd', 'e']);
  });

  it('arrow keys move the selection and clamp at the ends', () => {
    expect(selectionAfterArrow(['b'], ids, 1, false, 'b')).toMatchObject({
      selection: ['c'],
      focus: 'c',
    });
    expect(selectionAfterArrow(['a'], ids, -1, false, 'a').selection).toEqual(['a']);
    expect(selectionAfterArrow(['e'], ids, 1, false, 'e').selection).toEqual(['e']);
    expect(selectionAfterArrow([], ids, 1, false, null).selection).toEqual(['a']);
    expect(selectionAfterArrow([], ids, -1, false, null).selection).toEqual(['e']);
  });

  it('shift+arrow extends from the anchor', () => {
    const first = selectionAfterArrow(['b'], ids, 1, true, 'b');
    expect(first.selection).toEqual(['b', 'c']);
    const second = selectionAfterArrow(first.selection, ids, 1, true, first.anchor);
    expect(second.selection).toEqual(['b', 'c', 'd']);
    const back = selectionAfterArrow(second.selection, ids, -1, true, second.anchor);
    expect(back.selection).toEqual(['b', 'c']);
  });
});
