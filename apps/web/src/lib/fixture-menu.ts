import { NEEDS_TWO } from './selection-tools.js';
import type { SelectTool } from './selection-tools.js';

/**
 * Which items of the fixture right-click menu (SPEC §10.2) are shown and which are usable.
 * An item an actor could never use (no `program.edit`) is not shown; one that is only
 * unusable right now (Show Lock, an empty clipboard, no cue chosen) is shown disabled with the
 * reason in its tooltip. Pure, so the rules are tested without a panel.
 */

/** Why an item is disabled; the menu turns each into a sentence (`fixtureMenu.reason.*`). */
export type DisabledReason =
  | 'noClip'
  | 'locked'
  | 'selectOne'
  | 'loading'
  | 'noLive'
  | 'needTwo'
  | 'noGroups'
  | 'inEveryGroup'
  | 'noMemberGroups'
  | 'alreadyInGroup';

export interface Rule {
  /** Shown in the menu at all. */
  visible: boolean;
  /** Why it is disabled, or `null` when it can be used. */
  reason: DisabledReason | null;
}

export interface MenuInput {
  /** How many fixtures the menu acts on. */
  count: number;
  can: { programEdit: boolean; programLive: boolean; patchEdit: boolean };
  /** The edit target (SPEC §5.4): where a change lands, and why it may not. */
  target: {
    kind: 'live' | 'cue' | 'many';
    blocked: 'readOnly' | 'locked' | 'selectOne' | 'loading' | null;
  };
  /** Fixture settings are on the clipboard. */
  hasClip: boolean;
  /** The plan is in Edit layout (Unplace is offered there only). */
  layoutActive: boolean;
  groups: {
    /** Groups that exist. */
    total: number;
    /** Groups that hold at least one selected fixture. */
    containing: number;
    /** Groups that do not hold every selected fixture yet. */
    addable: number;
  };
}

export interface MenuRules {
  copy: Rule;
  paste: Rule;
  pasteSpecial: Rule;
  release: Rule;
  home: Rule;
  fan: Rule;
  highlight: Rule;
  createGroup: Rule;
  addToGroup: Rule;
  removeFromGroup: Rule;
  recordPreset: Rule;
  unplace: Rule;
  fixtureDetails: Rule;
  select: (tool: SelectTool) => Rule;
}

const SHOWN: Rule = { visible: true, reason: null };
const HIDDEN: Rule = { visible: false, reason: null };

/** Why the edit target cannot take a change right now, if it cannot. */
export function writeReason(input: Pick<MenuInput, 'target' | 'can'>): DisabledReason | null {
  const { target, can } = input;
  if (target.blocked === 'selectOne' || target.kind === 'many') return 'selectOne';
  if (target.blocked === 'locked') return 'locked';
  if (target.blocked === 'loading') return 'loading';
  if (target.kind === 'live' && !can.programLive) return 'noLive';
  return null;
}

export function menuRules(input: MenuInput): MenuRules {
  const { can, groups } = input;
  const edit = can.programEdit;
  const write = edit ? writeReason(input) : null;
  const show = (visible: boolean, reason: DisabledReason | null = null): Rule =>
    visible ? { visible, reason } : HIDDEN;
  return {
    // Copy only reads the target, so Show Lock and Live permission do not matter.
    copy: show(edit, input.target.kind === 'many' ? 'selectOne' : null),
    paste: show(edit, !input.hasClip ? 'noClip' : write),
    pasteSpecial: show(edit, !input.hasClip ? 'noClip' : write),
    release: show(edit, write),
    home: show(edit, write),
    // A fan spreads values over the selection, so it needs at least two fixtures.
    fan: show(edit, input.count < 2 ? 'needTwo' : write),
    highlight: show(edit && can.programLive),
    createGroup: show(edit),
    addToGroup: show(
      edit,
      groups.total === 0 ? 'noGroups' : groups.addable === 0 ? 'inEveryGroup' : null,
    ),
    removeFromGroup: show(edit, groups.containing === 0 ? 'noMemberGroups' : null),
    recordPreset: show(edit),
    unplace: show(input.layoutActive && can.patchEdit),
    fixtureDetails: SHOWN,
    select: (tool) => show(true, NEEDS_TWO.has(tool) && input.count < 2 ? 'needTwo' : null),
  };
}
