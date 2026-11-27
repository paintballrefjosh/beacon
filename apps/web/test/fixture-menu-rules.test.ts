import { describe, expect, it } from 'vitest';
import { menuRules, writeReason } from '../src/lib/fixture-menu.js';
import type { MenuInput } from '../src/lib/fixture-menu.js';

/** Which items of the fixture menu are shown, and which are disabled and why. */

const base: MenuInput = {
  count: 3,
  can: { programEdit: true, programLive: true, patchEdit: false },
  target: { kind: 'live', blocked: null },
  hasClip: true,
  layoutActive: false,
  groups: { total: 2, containing: 1, addable: 2 },
};
const rules = (over: Partial<MenuInput> = {}) => menuRules({ ...base, ...over });

describe('permissions', () => {
  it('a programmer sees every editing item', () => {
    const r = rules();
    for (const key of [
      'copy',
      'paste',
      'pasteSpecial',
      'release',
      'home',
      'fan',
      'highlight',
      'createGroup',
      'addToGroup',
      'removeFromGroup',
      'recordPreset',
    ] as const) {
      expect(r[key]).toEqual({ visible: true, reason: null });
    }
  });

  it('an operator sees only Select and Fixture details', () => {
    const operator = rules({ can: { programEdit: false, programLive: false, patchEdit: false } });
    for (const key of [
      'copy',
      'paste',
      'pasteSpecial',
      'release',
      'home',
      'fan',
      'highlight',
      'createGroup',
      'addToGroup',
      'removeFromGroup',
      'recordPreset',
      'unplace',
    ] as const) {
      expect(operator[key].visible).toBe(false);
    }
    expect(operator.fixtureDetails.visible).toBe(true);
    expect(operator.select('invert')).toEqual({ visible: true, reason: null });
  });

  it('Highlight needs both program.edit and programmer.live', () => {
    expect(rules({ can: { ...base.can, programLive: false } }).highlight.visible).toBe(false);
    expect(rules({ can: { ...base.can, programEdit: false } }).highlight.visible).toBe(false);
  });

  it('Unplace is for Edit layout with patch.edit only', () => {
    expect(rules({ layoutActive: true }).unplace.visible).toBe(false);
    expect(
      rules({ layoutActive: true, can: { ...base.can, patchEdit: true } }).unplace.visible,
    ).toBe(true);
    expect(rules({ can: { ...base.can, patchEdit: true } }).unplace.visible).toBe(false);
  });
});

describe('the edit target', () => {
  it('Live without programmer.live disables every change but still allows Copy', () => {
    const r = rules({ can: { ...base.can, programLive: false } });
    expect(r.paste.reason).toBe('noLive');
    expect(r.release.reason).toBe('noLive');
    expect(r.home.reason).toBe('noLive');
    expect(r.copy.reason).toBeNull();
    expect(r.createGroup.reason).toBeNull();
  });

  it('a cue with Show Lock on disables changes with that reason', () => {
    const r = rules({ target: { kind: 'cue', blocked: 'locked' } });
    expect(r.paste.reason).toBe('locked');
    expect(r.pasteSpecial.reason).toBe('locked');
    expect(r.release.reason).toBe('locked');
    expect(r.home.reason).toBe('locked');
    expect(r.copy.reason).toBeNull();
  });

  it('a cue target is written even without programmer.live', () => {
    const r = rules({
      target: { kind: 'cue', blocked: null },
      can: { ...base.can, programLive: false },
    });
    expect(r.paste.reason).toBeNull();
    expect(r.home.reason).toBeNull();
  });

  it('several cues selected: nothing can be copied or changed', () => {
    const r = rules({ target: { kind: 'many', blocked: 'selectOne' } });
    expect(r.copy.reason).toBe('selectOne');
    expect(r.paste.reason).toBe('selectOne');
    expect(r.release.reason).toBe('selectOne');
    expect(r.home.reason).toBe('selectOne');
  });

  it('a cue that is still loading is not written', () => {
    expect(rules({ target: { kind: 'cue', blocked: 'loading' } }).home.reason).toBe('loading');
  });

  it('Paste says the clipboard is empty before anything else', () => {
    const r = rules({ hasClip: false, target: { kind: 'cue', blocked: 'locked' } });
    expect(r.paste.reason).toBe('noClip');
    expect(r.pasteSpecial.reason).toBe('noClip');
    expect(r.release.reason).toBe('locked');
  });

  it('writeReason is null for a writable target', () => {
    expect(writeReason(base)).toBeNull();
  });
});

describe('fan', () => {
  it('needs program.edit, two fixtures and a writable target', () => {
    expect(rules().fan).toEqual({ visible: true, reason: null });
    expect(rules({ count: 1 }).fan.reason).toBe('needTwo');
    expect(rules({ can: { ...base.can, programEdit: false } }).fan.visible).toBe(false);
    expect(rules({ target: { kind: 'cue', blocked: 'locked' } }).fan.reason).toBe('locked');
    expect(rules({ can: { ...base.can, programLive: false } }).fan.reason).toBe('noLive');
    expect(rules({ target: { kind: 'many', blocked: 'selectOne' } }).fan.reason).toBe('selectOne');
  });
});

describe('groups and selection tools', () => {
  it('Add to group needs a group that does not hold the selection yet', () => {
    expect(rules({ groups: { total: 0, containing: 0, addable: 0 } }).addToGroup.reason).toBe(
      'noGroups',
    );
    expect(rules({ groups: { total: 2, containing: 2, addable: 0 } }).addToGroup.reason).toBe(
      'inEveryGroup',
    );
  });

  it('Remove from group needs a group that holds a selected fixture', () => {
    expect(rules({ groups: { total: 2, containing: 0, addable: 2 } }).removeFromGroup.reason).toBe(
      'noMemberGroups',
    );
  });

  it('Odd, Even and the halves need two fixtures; the others do not', () => {
    const one = rules({ count: 1 });
    for (const tool of ['odd', 'even', 'firstHalf', 'secondHalf'] as const) {
      expect(one.select(tool).reason).toBe('needTwo');
      expect(rules({ count: 2 }).select(tool).reason).toBeNull();
    }
    for (const tool of ['sameType', 'invert', 'clear'] as const) {
      expect(one.select(tool).reason).toBeNull();
    }
  });
});
