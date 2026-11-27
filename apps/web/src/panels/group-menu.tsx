import { groupDelete, groupDuplicate, groupUpdate } from '@beacon/core';
import type { Group } from '@beacon/core';
import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useGroupIcons } from '../api/group-icons.js';
import { useGroups, useProgramAction, useProgramRun } from '../api/program.js';
import { useFixtures } from '../api/rig.js';
import { useCan } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { groupFixtures, holdsFixture, withFixtures, withoutFixtures } from '../lib/groups.js';
import { fixtureSelection, useFixtureSelection } from '../state/selection.js';
import type { ContextMenuItem } from '../ui/context-menu.js';
import { ConfirmDialog, PromptDialog } from '../ui/dialog.js';
import { useToast } from '../ui/toast.js';
import { EditGroupDialog, GroupColorDialog } from './group-dialogs.js';

type GroupDialog = { kind: 'edit' | 'rename' | 'color' | 'delete'; group: Group };

/**
 * The right-click menu of one group (SPEC §4.4, §10.2) and the dialogs its items open. The Groups
 * panel's tiles and the group icons on the 2D plan use it, so the two menus are the same list and
 * every item does the same in both. `itemsFor(group)` gives the items for a `ContextMenu`;
 * `dialogs` is rendered once next to it; `openEdit` is what F2 on a tile does.
 *
 * Items follow the actor's rights: without `program.edit` only "Select fixtures" is offered;
 * showing a group on the plan or taking it off needs `patch.edit`.
 */
export function useGroupMenu(options: { onRemovedFromPlan?: (groupId: string) => void } = {}) {
  const { t } = useTranslation();
  const can = useCan();
  const toast = useToast();
  const run = useProgramRun();
  const action = useProgramAction();
  const icons = useGroupIcons();
  const groups = useGroups();
  const fixtures = useFixtures();
  const selection = useFixtureSelection();
  const [dialog, setDialog] = useState<GroupDialog | null>(null);
  const [busy, setBusy] = useState(false);
  const { onRemovedFromPlan } = options;

  const groupList = useMemo<readonly Group[]>(
    () => (Array.isArray(groups.data) ? groups.data : []),
    [groups.data],
  );
  const existing = useMemo(
    () => (fixtures.data ? new Set(fixtures.data.map((f) => f.id as string)) : null),
    [fixtures.data],
  );
  /** The dialogs work on the latest copy of their group (the list refreshes after each change). */
  const current = (shown: Group): Group => groupList.find((g) => g.id === shown.id) ?? shown;

  const selectGroup = useCallback(
    (group: Group, additive = false) => {
      const members = groupFixtures(group, groupList, existing);
      if (additive) fixtureSelection.add(members);
      else fixtureSelection.set(members);
    },
    [groupList, existing],
  );

  const toastError = (error: unknown) =>
    toast.push({ kind: 'error', message: errorMessage(t, error) });

  const itemsFor = (group: Group): ContextMenuItem[] => {
    const editGroups = can('program.edit');
    const editPlan = can('patch.edit');
    const chosen = [...selection];
    const addable = chosen.filter((f) => !holdsFixture(group, f));
    const removable = chosen.filter((f) => holdsFixture(group, f));
    const fixturesText = (n: number): string => t('fixtureClip.fixtureCount', { count: n });
    const items: ContextMenuItem[] = [
      { id: 'select', label: t('groups.menu.select'), onSelect: () => selectGroup(group) },
    ];
    if (editGroups) {
      items.push(
        {
          id: 'edit',
          label: t('groups.menu.edit'),
          shortcut: 'F2',
          separatorBefore: true,
          onSelect: () => setDialog({ kind: 'edit', group }),
        },
        {
          id: 'rename',
          label: t('groups.menu.rename'),
          onSelect: () => setDialog({ kind: 'rename', group }),
        },
        {
          id: 'color',
          label: t('groups.menu.color'),
          onSelect: () => setDialog({ kind: 'color', group }),
        },
        {
          id: 'duplicate',
          label: t('groups.menu.duplicate'),
          onSelect: () => {
            void action(groupDuplicate, { groupId: group.id }).then((copy) => {
              if (copy) {
                toast.push({
                  kind: 'success',
                  message: t('groups.duplicated', { name: copy.name }),
                });
              }
            });
          },
        },
        {
          id: 'add',
          label: t('groups.menu.addSelected'),
          separatorBefore: true,
          ...(addable.length === 0
            ? {
                disabled: true,
                title: t(
                  chosen.length === 0
                    ? 'groups.menu.reason.noSelection'
                    : 'groups.menu.reason.alreadyIn',
                ),
              }
            : {}),
          onSelect: () => {
            void action(groupUpdate, {
              groupId: group.id,
              members: withFixtures(group, addable),
            }).then((out) => {
              if (out) {
                toast.push({
                  kind: 'success',
                  message: t('fixtureMenu.addedToGroup', {
                    fixtures: fixturesText(addable.length),
                    group: group.name,
                  }),
                });
              }
            });
          },
        },
        {
          id: 'remove',
          label: t('groups.menu.removeSelected'),
          ...(removable.length === 0
            ? {
                disabled: true,
                title: t(
                  chosen.length === 0
                    ? 'groups.menu.reason.noSelection'
                    : 'groups.menu.reason.notIn',
                ),
              }
            : {}),
          onSelect: () => {
            void action(groupUpdate, {
              groupId: group.id,
              members: withoutFixtures(group, new Set(removable)),
            }).then((out) => {
              if (out) {
                toast.push({
                  kind: 'success',
                  message: t('fixtureMenu.removedFromGroup', {
                    fixtures: fixturesText(removable.length),
                    group: group.name,
                  }),
                });
              }
            });
          },
        },
      );
    }
    if (editPlan) {
      items.push(
        group.planIcon
          ? {
              id: 'plan',
              label: t('groups.menu.removeFromPlan'),
              separatorBefore: true,
              onSelect: () => {
                onRemovedFromPlan?.(group.id);
                icons
                  .remove([group.id])
                  .then(() =>
                    toast.push({
                      kind: 'success',
                      message: t('groups.removedFromPlan', { name: group.name }),
                    }),
                  )
                  .catch(toastError);
              },
            }
          : {
              id: 'plan',
              label: t('groups.menu.showOnPlan'),
              separatorBefore: true,
              onSelect: () => {
                icons
                  .place(group)
                  .then(() =>
                    toast.push({
                      kind: 'success',
                      message: t('groups.shownOnPlan', { name: group.name }),
                    }),
                  )
                  .catch(toastError);
              },
            },
      );
    }
    if (editGroups) {
      items.push({
        id: 'delete',
        label: t('groups.menu.delete'),
        separatorBefore: !editPlan,
        onSelect: () => setDialog({ kind: 'delete', group }),
      });
    }
    return items;
  };

  const confirmDelete = async (group: Group) => {
    setBusy(true);
    try {
      // The server also takes the group out of every group that listed it.
      await run(groupDelete, { groupId: group.id });
      setDialog(null);
      toast.push({ kind: 'success', message: t('groups.deleted', { name: group.name }) });
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  const dialogs = (
    <>
      <EditGroupDialog
        group={dialog?.kind === 'edit' ? current(dialog.group) : null}
        groups={groupList}
        fixtures={fixtures.data ?? []}
        onClose={() => setDialog(null)}
        onDelete={(group) => setDialog({ kind: 'delete', group })}
      />
      <PromptDialog
        open={dialog?.kind === 'rename'}
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
        title={t('groups.menu.renameTitle')}
        label={t('groups.name')}
        initialValue={dialog?.group.name ?? ''}
        confirmLabel={t('groups.menu.rename')}
        onSubmit={(name) => {
          const group = dialog?.group;
          setDialog(null);
          if (group && name.trim() !== '' && name.trim() !== group.name) {
            void action(groupUpdate, { groupId: group.id, name: name.trim() });
          }
        }}
      />
      <GroupColorDialog
        group={dialog?.kind === 'color' ? dialog.group : null}
        onClose={() => setDialog(null)}
      />
      <ConfirmDialog
        open={dialog?.kind === 'delete'}
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
        title={t('groups.deleteTitle', { name: dialog?.group.name ?? '' })}
        message={t('groups.deleteMessage')}
        confirmLabel={t('groups.delete')}
        danger
        busy={busy}
        onConfirm={() => dialog?.kind === 'delete' && void confirmDelete(dialog.group)}
      />
    </>
  );

  return {
    itemsFor,
    dialogs,
    selectGroup,
    openEdit: (group: Group) => setDialog({ kind: 'edit', group }),
  };
}
