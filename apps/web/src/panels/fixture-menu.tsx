import {
  cuePasteValues,
  cueSetValues,
  directFixtureIds,
  groupUpdate,
  programmerHighlight,
  programmerSetValues,
} from '@beacon/core';
import type { Group } from '@beacon/core';
import { useCallback, useMemo, useState } from 'react';
import type { KeyboardEvent, MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useFixtureCopyPaste } from '../api/fixture-clipboard.js';
import { useLiveCommand } from '../api/live-command.js';
import { useLiveRelease } from '../api/live-holds.js';
import { useProgrammer } from '../api/programmer.js';
import { useGroups, useProgramAction } from '../api/program.js';
import { useEditTarget } from '../api/edit-target.js';
import { useFixtures, useProfiles } from '../api/rig-queries.js';
import { useCan, useMe } from '../api/session.js';
import { countValues } from '../lib/fixture-clipboard.js';
import { holdsFixture, withFixtures, withoutFixtures } from '../lib/groups.js';
import { menuRules } from '../lib/fixture-menu.js';
import type { DisabledReason } from '../lib/fixture-menu.js';
import { HOME_FAMILIES, heldKeys, homeValues } from '../lib/home-values.js';
import type { HomeFamily } from '../lib/home-values.js';
import { liveHolds } from '../lib/live-holds.js';
import { SELECT_TOOLS, applySelectTool } from '../lib/selection-tools.js';
import type { SelectTool } from '../lib/selection-tools.js';
import { useFixtureClip } from '../state/fixture-clipboard.js';
import { fixtureSelection, useFixtureSelection } from '../state/selection.js';
import { flushSelectionSync } from '../state/selection-sync.js';
import { ContextMenu } from '../ui/context-menu.js';
import type { ContextMenuItem } from '../ui/context-menu.js';
import { BRIEF_TOAST_MS, useToast } from '../ui/toast.js';
import { RecordGroupDialog } from './group-dialogs.js';
import { useOpenPanel } from './open-panel.js';
import { FanDialog } from './fan-dialog.js';
import { PasteSpecialDialog } from './paste-special-dialog.js';
import { RecordPresetDialog } from './preset-record-dialog.js';

/**
 * The right-click menu of fixtures (SPEC §10.2): in the 2D plan and in the lists of fixtures.
 * It acts on the whole selection (a right-click on a fixture that is not selected selects it
 * first, as in a file manager) and uses the same code as the keyboard shortcuts: Copy and Paste
 * are Ctrl+C / Ctrl+V, edits go to the edit target (SPEC §5.4), Show Lock and permissions are
 * respected. The 3D view has no menu: it shows the room only.
 */

/** Where the menu is open (viewport pixels), or `null` when it is closed. */
export interface FixtureMenuAt {
  x: number;
  y: number;
}

export interface FixtureMenuProps {
  at: FixtureMenuAt | null;
  onClose: () => void;
  /**
   * The fixtures Invert and Same type choose among: those the list or plan shows. Omitted: every
   * fixture.
   */
  universe?: readonly string[] | undefined;
  /** The plan's Edit layout: offers "Unplace from plan" and does it. */
  onUnplace?: ((ids: readonly string[]) => void) | undefined;
  /** The plan: a group made from this menu (new, not overwritten) gets its icon placed there. */
  onGroupCreated?: ((group: Group, fixtureIds: readonly string[]) => void) | undefined;
}

type DialogKind = 'group' | 'preset' | 'special' | 'fan';

/** Is this the key press that opens a context menu from the keyboard? */
export const opensContextMenu = (event: { key: string; shiftKey: boolean }): boolean =>
  event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');

/** Where a keyboard-opened menu appears: just under the element. */
export function anchorBelow(element: Element): FixtureMenuAt {
  const rect = element.getBoundingClientRect();
  return { x: rect.left + 12, y: rect.bottom - 8 };
}

/**
 * The state of a fixture menu for a list or plan: `menu` is the element to render, `openAt`
 * opens it for a right-click on `fixtureId` (selecting it first when it is not selected), and
 * `onKeyDown` opens it for the selection from the keyboard (the context-menu key, Shift+F10).
 */
export function useFixtureMenu(
  options: {
    universe?: readonly string[];
    onUnplace?: (ids: readonly string[]) => void;
    onGroupCreated?: (group: Group, fixtureIds: readonly string[]) => void;
  } = {},
) {
  const [at, setAt] = useState<FixtureMenuAt | null>(null);
  const close = useCallback(() => setAt(null), []);
  const openAt = useCallback((x: number, y: number, fixtureId?: string) => {
    if (fixtureId !== undefined && !fixtureSelection.get().includes(fixtureId)) {
      fixtureSelection.set([fixtureId]);
    }
    if (fixtureSelection.get().length === 0) return;
    setAt({ x, y });
  }, []);
  /** Right-click on an element that stands for one fixture. */
  const onContextMenu = useCallback(
    (fixtureId: string) => (event: MouseEvent) => {
      // A text box keeps the browser's own menu (cut, copy, paste).
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) {
        return;
      }
      event.preventDefault();
      openAt(event.clientX, event.clientY, fixtureId);
    },
    [openAt],
  );
  /** The context-menu key or Shift+F10 on `anchor` (the focused row or cell); true when used. */
  const onKeyDown = useCallback(
    (event: KeyboardEvent, anchor: Element | null, fixtureId?: string): boolean => {
      if (!opensContextMenu(event) || !anchor) return false;
      if (fixtureId !== undefined && !fixtureSelection.get().includes(fixtureId)) {
        fixtureSelection.set([fixtureId]);
      }
      if (fixtureSelection.get().length === 0) return false;
      event.preventDefault();
      setAt(anchorBelow(anchor));
      return true;
    },
    [],
  );
  const menu = (
    <FixtureMenu
      at={at}
      onClose={close}
      universe={options.universe}
      onUnplace={options.onUnplace}
      onGroupCreated={options.onGroupCreated}
    />
  );
  return { menu, openAt, onContextMenu, onKeyDown, close, isOpen: at !== null };
}

/** The menu and the dialogs it opens (they stay after the menu closes). */
export function FixtureMenu(props: FixtureMenuProps) {
  const [dialog, setDialog] = useState<DialogKind | null>(null);
  if (!props.at && !dialog) return null;
  return <FixtureMenuBody {...props} dialog={dialog} setDialog={setDialog} />;
}

function FixtureMenuBody(
  props: FixtureMenuProps & {
    dialog: DialogKind | null;
    setDialog: (dialog: DialogKind | null) => void;
  },
) {
  const { t } = useTranslation();
  const toast = useToast();
  const can = useCan();
  const me = useMe();
  const selection = useFixtureSelection();
  const fixtures = useFixtures();
  const profiles = useProfiles();
  const groupsQuery = useGroups();
  const target = useEditTarget();
  const buffer = useProgrammer();
  const copyPaste = useFixtureCopyPaste();
  const clip = useFixtureClip(me.actor.id);
  const live = useLiveCommand();
  const program = useProgramAction();
  const releaseLive = useLiveRelease();
  const openPanel = useOpenPanel();
  const { onClose, setDialog } = props;
  const groups = useMemo<readonly Group[]>(() => groupsQuery.data ?? [], [groupsQuery.data]);
  const count = selection.length;

  const profilesById = useMemo(
    () => new Map((profiles.data ?? []).map((p) => [p.id as string, p])),
    [profiles.data],
  );
  const fixtureById = useMemo(
    () => new Map((fixtures.data ?? []).map((f) => [f.id as string, f])),
    [fixtures.data],
  );

  const chosen = useMemo(() => new Set<string>(selection), [selection]);
  // The menu works on a group's own fixtures: a fixture that is only in a nested group is not
  // "in" this group here (open the group in the Groups panel to change what it contains).
  const holds = holdsFixture;
  const containing = groups.filter((g) => directFixtureIds(g).some((id) => chosen.has(id)));
  const addable = groups.filter((g) => selection.some((id) => !holds(g, id)));

  const rules = menuRules({
    count,
    can: {
      programEdit: can('program.edit'),
      programLive: can('programmer.live'),
      patchEdit: can('patch.edit'),
    },
    target: { kind: target.kind, blocked: target.blocked },
    hasClip: clip !== null,
    layoutActive: props.onUnplace !== undefined,
    groups: { total: groups.length, containing: containing.length, addable: addable.length },
  });

  const reasonText = (reason: DisabledReason | null): string | undefined =>
    reason ? t(`fixtureMenu.reason.${reason}`) : undefined;
  const where = (): string =>
    target.kind === 'cue'
      ? t('fixtureClip.cue', { number: target.cueNumber })
      : t('fixtureClip.live');
  const fixturesText = (n: number): string => t('fixtureClip.fixtureCount', { count: n });

  // ---- actions ------------------------------------------------------------------------------

  const release = async () => {
    const ids = [...fixtureSelection.get()];
    if (target.kind === 'cue' && target.cueId) {
      const keys = heldKeys(target.values, ids);
      if (keys.length === 0) {
        toast.push({ kind: 'info', message: t('fixtureMenu.nothingToRelease', { to: where() }) });
        return;
      }
      const out = await program(cueSetValues, {
        cueId: target.cueId,
        fixtureIds: ids,
        release: keys,
      });
      if (!out) return;
    } else {
      const held = liveHolds(buffer?.values, ids);
      if (held.fixtureIds.length === 0) {
        toast.push({ kind: 'info', message: t('fixtureMenu.nothingToRelease', { to: where() }) });
        return;
      }
      await releaseLive(held.attributes, held.fixtureIds);
    }
    toast.push({
      kind: 'success',
      durationMs: BRIEF_TOAST_MS,
      message: t('fixtureMenu.released', { fixtures: fixturesText(ids.length), from: where() }),
    });
  };

  const home = async (families: readonly HomeFamily[]) => {
    const ids = [...fixtureSelection.get()];
    const values = homeValues({
      fixtureIds: ids,
      families,
      fixtureOf: (id) => {
        const fixture = fixtureById.get(id);
        const profile = fixture ? profilesById.get(fixture.profileId) : undefined;
        return fixture && profile ? { profile, modeId: fixture.modeId } : undefined;
      },
    });
    const written = countValues(values);
    if (written === 0) {
      toast.push({ kind: 'info', message: t('fixtureMenu.nothingToHome') });
      return;
    }
    const out =
      target.kind === 'cue' && target.cueId
        ? await program(cuePasteValues, { cueIds: [target.cueId], values })
        : await live(programmerSetValues, { values });
    if (!out) return;
    toast.push({
      kind: 'success',
      durationMs: BRIEF_TOAST_MS,
      message: t('fixtureMenu.homed', {
        fixtures: fixturesText(Object.keys(values).length),
        what:
          families.length === HOME_FAMILIES.length
            ? t('fixtureMenu.home.all').toLowerCase()
            : families.map((f) => t(`fixtureMenu.home.${f}`).toLowerCase()).join(', '),
        to: where(),
      }),
    });
  };

  const highlight = async () => {
    // The server's highlight follows its copy of the selection: make sure it is up to date.
    await flushSelectionSync();
    await live(programmerHighlight, { on: !(buffer?.highlight ?? false) });
  };

  const addToGroup = async (group: Group) => {
    const ids = [...fixtureSelection.get()];
    const missing = ids.filter((id) => !holds(group, id));
    if (missing.length === 0) return;
    const out = await program(groupUpdate, {
      groupId: group.id,
      members: withFixtures(group, missing),
    });
    if (out) {
      toast.push({
        kind: 'success',
        durationMs: BRIEF_TOAST_MS,
        message: t('fixtureMenu.addedToGroup', {
          fixtures: fixturesText(missing.length),
          group: group.name,
        }),
      });
    }
  };

  const removeFromGroup = async (group: Group) => {
    const ids = new Set(fixtureSelection.get());
    const kept = withoutFixtures(group, ids);
    const removed = group.members.length - kept.length;
    if (removed === 0) return;
    const out = await program(groupUpdate, { groupId: group.id, members: kept });
    if (out) {
      toast.push({
        kind: 'success',
        durationMs: BRIEF_TOAST_MS,
        message: t('fixtureMenu.removedFromGroup', {
          fixtures: fixturesText(removed),
          group: group.name,
        }),
      });
    }
  };

  const select = (tool: SelectTool) => {
    const pool = props.universe ?? (fixtures.data ?? []).map((f) => f.id);
    const candidates = pool.flatMap((id) => {
      const fixture = fixtureById.get(id);
      return fixture ? [{ id, profileId: fixture.profileId }] : [];
    });
    // Same type looks at the selected fixtures' profiles even when the plan shows fewer.
    const withSelected = [
      ...candidates,
      ...selection.flatMap((id) => {
        const fixture = fixtureById.get(id);
        return fixture && !candidates.some((c) => c.id === id)
          ? [{ id, profileId: fixture.profileId }]
          : [];
      }),
    ];
    fixtureSelection.set(applySelectTool(tool, selection, withSelected));
  };

  // ---- items --------------------------------------------------------------------------------

  const item = (
    id: string,
    label: string,
    rule: { reason: DisabledReason | null },
    extra: Partial<ContextMenuItem>,
  ): ContextMenuItem => ({
    id,
    label,
    ...(rule.reason ? { disabled: true, title: reasonText(rule.reason) } : {}),
    ...extra,
  });

  const groupItems = (list: readonly Group[], run: (group: Group) => void, skipFull: boolean) =>
    list.map<ContextMenuItem>((group) => {
      const full = skipFull && selection.every((id) => holds(group, id));
      return {
        id: `group-${group.id}`,
        label: t('fixtureMenu.groupItem', { number: group.number, name: group.name }),
        ...(full ? { disabled: true, title: t('fixtureMenu.reason.alreadyInGroup') } : {}),
        onSelect: () => run(group),
      };
    });

  const items: ContextMenuItem[] = [];
  const add = (entry: ContextMenuItem | null, visible: boolean, separatorBefore = false) => {
    if (!entry || !visible) return;
    items.push(separatorBefore && items.length > 0 ? { ...entry, separatorBefore: true } : entry);
  };
  add(
    item('copy', t('fixtureMenu.copy'), rules.copy, {
      shortcut: 'Ctrl+C',
      onSelect: () => void copyPaste.copy(),
    }),
    rules.copy.visible,
  );
  add(
    item('paste', t('fixtureMenu.paste'), rules.paste, {
      shortcut: 'Ctrl+V',
      onSelect: () => void copyPaste.paste(),
    }),
    rules.paste.visible,
  );
  add(
    item('pasteSpecial', t('fixtureMenu.pasteSpecial'), rules.pasteSpecial, {
      onSelect: () => setDialog('special'),
    }),
    rules.pasteSpecial.visible,
  );
  add(
    item('release', t('fixtureMenu.release'), rules.release, { onSelect: () => void release() }),
    rules.release.visible,
    true,
  );
  add(
    item('home', t('fixtureMenu.home.label'), rules.home, {
      submenu: [
        {
          id: 'home-all',
          label: t('fixtureMenu.home.all'),
          onSelect: () => void home(HOME_FAMILIES),
        },
        ...HOME_FAMILIES.map<ContextMenuItem>((family) => ({
          id: `home-${family}`,
          label: t(`fixtureMenu.home.${family}`),
          onSelect: () => void home([family]),
        })),
      ],
    }),
    rules.home.visible,
  );
  add(
    item('fan', t('fixtureMenu.fan'), rules.fan, { onSelect: () => setDialog('fan') }),
    rules.fan.visible,
  );
  add(
    {
      id: 'highlight',
      label: buffer?.highlight ? t('fixtureMenu.highlightOff') : t('fixtureMenu.highlight'),
      onSelect: () => void highlight(),
    },
    rules.highlight.visible,
    true,
  );
  add(
    item('createGroup', t('fixtureMenu.createGroup'), rules.createGroup, {
      onSelect: () => setDialog('group'),
    }),
    rules.createGroup.visible,
    true,
  );
  add(
    item('addToGroup', t('fixtureMenu.addToGroup'), rules.addToGroup, {
      submenu: groupItems(groups, (group) => void addToGroup(group), true),
    }),
    rules.addToGroup.visible,
  );
  add(
    item('removeFromGroup', t('fixtureMenu.removeFromGroup'), rules.removeFromGroup, {
      submenu: groupItems(containing, (group) => void removeFromGroup(group), false),
    }),
    rules.removeFromGroup.visible,
  );
  add(
    item('recordPreset', t('fixtureMenu.recordPreset'), rules.recordPreset, {
      onSelect: () => setDialog('preset'),
    }),
    rules.recordPreset.visible,
    true,
  );
  add(
    {
      id: 'select',
      label: t('fixtureMenu.select.label'),
      submenu: SELECT_TOOLS.map<ContextMenuItem>((tool) => {
        const rule = rules.select(tool);
        return {
          id: `select-${tool}`,
          label: t(`fixtureMenu.select.${tool}`),
          ...(rule.reason ? { disabled: true, title: reasonText(rule.reason) } : {}),
          onSelect: () => select(tool),
        };
      }),
    },
    true,
    true,
  );
  add(
    {
      id: 'fixtureDetails',
      label: t('fixtureMenu.fixtureDetails'),
      onSelect: () => openPanel('fixtureDetails'),
    },
    rules.fixtureDetails.visible,
    true,
  );
  const unplace = props.onUnplace;
  add(
    {
      id: 'unplace',
      label: t('fixtureMenu.unplace'),
      onSelect: () => unplace?.([...fixtureSelection.get()]),
    },
    rules.unplace.visible && unplace !== undefined,
  );

  return (
    <>
      {props.at ? (
        <ContextMenu
          x={props.at.x}
          y={props.at.y}
          label={t('fixtureMenu.label')}
          heading={fixturesText(count)}
          items={items}
          onClose={onClose}
        />
      ) : null}
      {props.dialog === 'group' ? (
        <RecordGroupDialog
          open
          onOpenChange={(open) => !open && setDialog(null)}
          groups={groups}
          selection={selection}
          onRecorded={(group, created) => {
            if (created) props.onGroupCreated?.(group, selection);
          }}
        />
      ) : null}
      {props.dialog === 'preset' ? (
        <RecordPresetDialog
          open
          onClose={() => setDialog(null)}
          effectCount={buffer?.effects.length ?? 0}
        />
      ) : null}
      {props.dialog === 'fan' ? (
        <FanDialog open onOpenChange={(open) => !open && setDialog(null)} fixtureIds={selection} />
      ) : null}
      {props.dialog === 'special' ? (
        <PasteSpecialDialog
          open
          onOpenChange={(open) => !open && setDialog(null)}
          copied={0}
          live
          targets={count}
          busy={false}
          description={t('fixtureMenu.specialDescription', { to: where() })}
          onPaste={(parts) => {
            setDialog(null);
            void copyPaste.pasteSpecial({ families: parts.families, effects: parts.effects });
          }}
        />
      ) : null}
    </>
  );
}
