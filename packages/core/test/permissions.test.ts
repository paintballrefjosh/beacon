import { describe, expect, it } from 'vitest';
import {
  ADMIN_LOCKOUT_PROTECTED,
  DEFAULT_ROLE_PERMISSIONS,
  PERMISSIONS,
  effectivePermissions,
  hasPermission,
  tokenRolePermissions,
} from '../src/index.js';
import type { Permission } from '../src/index.js';

type Cell = boolean | 'open-only';

/** SPEC §2.1 table: [operator, programmer, admin]. */
const SPEC_TABLE: Record<string, [Cell, Cell, Cell]> = {
  'show.view': [true, true, true],
  'playback.run': [true, true, true],
  'programmer.live': [false, true, true],
  'program.edit': [false, true, true],
  'layout.edit': [true, true, true],
  'layout.publish': [false, false, true],
  'patch.edit': [false, false, true],
  'library.edit': [false, true, true],
  'rdm.control': [false, false, true],
  'rdm.view': [true, true, true],
  'output.configure': [false, false, true],
  'surfaces.configure': [false, true, true],
  'show.manage': [false, 'open-only', true],
  'integrations.manage': [false, false, true],
  'users.manage': [false, false, true],
  'system.settings': [false, false, true],
  'show.lock': [true, true, true],
  'limits.manage': [false, false, true],
};

describe('default role permissions match SPEC §2.1', () => {
  it('covers every spec permission key (plus show.open)', () => {
    expect([...PERMISSIONS].sort()).toEqual([...Object.keys(SPEC_TABLE), 'show.open'].sort());
  });

  const roles = ['operator', 'programmer', 'admin'] as const;
  for (const [key, cells] of Object.entries(SPEC_TABLE)) {
    roles.forEach((role, i) => {
      const cell = cells[i] as Cell;
      const expected = cell === true;
      it(`${role} ${expected ? 'has' : 'lacks'} ${key}`, () => {
        expect(DEFAULT_ROLE_PERMISSIONS[role].includes(key as Permission)).toBe(expected);
        expect(hasPermission({ role }, key as Permission)).toBe(expected);
      });
    });
  }

  it('a person edits Live exactly when they may edit cues; a token has its own switch', () => {
    const has = (list: readonly Permission[]) => [
      list.includes('program.edit'),
      list.includes('programmer.live'),
    ];
    // An old "no live" override of a role no longer splits editing for people.
    const noLive = { programmer: { 'programmer.live': false } } as const;
    expect(has(effectivePermissions('programmer', noLive))).toEqual([true, true]);
    expect(has(tokenRolePermissions('programmer', noLive))).toEqual([true, false]);
    // Giving Operators edit rights gives them Live too, but not to Operator tokens.
    const edit = { operator: { 'program.edit': true } } as const;
    expect(has(effectivePermissions('operator', edit))).toEqual([true, true]);
    expect(has(tokenRolePermissions('operator', edit))).toEqual([true, false]);
    // No edit rights: neither.
    const noEdit = { programmer: { 'program.edit': false } } as const;
    expect(has(effectivePermissions('programmer', noEdit))).toEqual([false, false]);
    const onlyLive = { operator: { 'programmer.live': true } } as const;
    expect(has(effectivePermissions('operator', onlyLive))).toEqual([false, false]);
  });

  it('programmer can open shows but not manage them', () => {
    expect(hasPermission({ role: 'programmer' }, 'show.open')).toBe(true);
    expect(hasPermission({ role: 'programmer' }, 'show.manage')).toBe(false);
    expect(hasPermission({ role: 'operator' }, 'show.open')).toBe(false);
  });

  it('show.manage implies show.open', () => {
    expect(hasPermission({ role: null, permissions: ['show.manage'] }, 'show.open')).toBe(true);
    expect(hasPermission({ role: null, permissions: ['show.open'] }, 'show.manage')).toBe(false);
  });

  it('admin has everything', () => {
    for (const p of PERMISSIONS) expect(hasPermission({ role: 'admin' }, p)).toBe(true);
  });
});

describe('hasPermission with overrides', () => {
  it('can grant a permission a role lacks', () => {
    const overrides = { operator: { 'program.edit': true } } as const;
    expect(hasPermission({ role: 'operator' }, 'program.edit')).toBe(false);
    expect(hasPermission({ role: 'operator' }, 'program.edit', overrides)).toBe(true);
    // Other roles are unaffected.
    expect(hasPermission({ role: 'programmer' }, 'patch.edit', overrides)).toBe(false);
  });

  it('can revoke a permission a role has', () => {
    const overrides = { programmer: { 'library.edit': false } } as const;
    expect(hasPermission({ role: 'programmer' }, 'library.edit', overrides)).toBe(false);
    expect(hasPermission({ role: 'programmer' }, 'program.edit', overrides)).toBe(true);
  });

  it('can revoke a permission from admin, except lockout-protected ones', () => {
    const overrides = {
      admin: { 'rdm.control': false, 'users.manage': false, 'system.settings': false },
    } as const;
    expect(hasPermission({ role: 'admin' }, 'rdm.control', overrides)).toBe(false);
    for (const p of ADMIN_LOCKOUT_PROTECTED) {
      expect(hasPermission({ role: 'admin' }, p, overrides)).toBe(true);
    }
  });

  it('an explicit permission list wins over role and overrides', () => {
    const subject = { role: 'admin', permissions: ['show.view'] } as const;
    expect(hasPermission(subject, 'show.view')).toBe(true);
    expect(hasPermission(subject, 'patch.edit')).toBe(false);
    expect(hasPermission(subject, 'patch.edit', { admin: { 'patch.edit': true } })).toBe(false);
  });

  it('a subject without role or permissions has nothing', () => {
    expect(hasPermission({ role: null }, 'show.view')).toBe(false);
  });

  it('effectivePermissions returns a stable, spec-ordered list', () => {
    const perms = effectivePermissions('operator', { operator: { 'program.edit': true } });
    expect(perms).toContain('program.edit');
    expect(perms).toEqual(PERMISSIONS.filter((p) => perms.includes(p)));
  });
});
