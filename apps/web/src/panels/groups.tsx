import type { Group } from '@beacon/core';
import { useMemo, useState } from 'react';
import type { KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { HistoryButtons, useProgramHistory } from '../api/history.js';
import { useGroups } from '../api/program.js';
import { useSelectionAssignments } from '../api/selection-assignments.js';
import { useFixtures } from '../api/rig.js';
import { useCan } from '../api/session.js';
import { GROUP_DRAG_TYPE, groupFixtures, nestedGroupCount } from '../lib/groups.js';
import { useWatchChanges } from '../state/change-watch.js';
import { fixtureSelection, useFixtureSelection } from '../state/selection.js';
import { Button } from '../ui/button.js';
import { ContextMenu } from '../ui/context-menu.js';
import { PlusIcon } from '../ui/icons.js';
import { useLongPress } from '../ui/long-press.js';
import panel from '../ui/panel.module.css';
import { GroupIcon } from '../ui/program-icons.js';
import { SetMark } from '../ui/set-mark.js';
import { RecordGroupDialog } from './group-dialogs.js';
import { useGroupMenu } from './group-menu.js';
import { definePanel } from './panel-definition.js';
import styles from './pool.module.css';

/** Where a keyboard-opened menu appears: just under the tile. */
function anchorOf(element: HTMLElement): { x: number; y: number } {
  const rect = element.getBoundingClientRect();
  return { x: rect.left + 12, y: rect.bottom - 8 };
}

/** Is this the key press that opens a context menu from the keyboard? */
const opensMenu = (event: KeyboardEvent): boolean =>
  event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');

interface TileProps {
  group: Group;
  count: number;
  active: boolean;
  /** A selected fixture is in the group (nested groups included). */
  assigned: boolean;
  canEdit: boolean;
  onSelect: (event: MouseEvent) => void;
  onMenu: (x: number, y: number) => void;
  onEdit: () => void;
}

/** One tile of the pool: a tap selects the group, a right-click or long press opens its menu. */
function GroupTile(props: TileProps) {
  const { t } = useTranslation();
  const { group, canEdit } = props;
  const longPress = useLongPress(props.onMenu);
  return (
    <div role="listitem" style={{ display: 'contents' }}>
      <button
        type="button"
        className={`${styles.tile} ${props.active ? styles.active : ''} ${
          props.assigned ? styles.assigned : ''
        }`}
        data-assigned={props.assigned ? 'true' : undefined}
        aria-pressed={props.active}
        aria-haspopup={canEdit ? 'menu' : undefined}
        data-number={group.number}
        title={t('groups.tapTitle')}
        draggable
        onDragStart={(event) => {
          // Drop it on the 2D plan in Edit layout to show the group there (an icon).
          event.dataTransfer.setData(GROUP_DRAG_TYPE, group.id);
          event.dataTransfer.effectAllowed = 'copyMove';
        }}
        onClick={props.onSelect}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onMenu(event.clientX, event.clientY);
        }}
        onKeyDown={(event) => {
          if (event.key === 'F2' && canEdit) {
            event.preventDefault();
            props.onEdit();
          } else if (opensMenu(event)) {
            event.preventDefault();
            const at = anchorOf(event.currentTarget);
            props.onMenu(at.x, at.y);
          }
        }}
        {...longPress}
      >
        <span
          className={styles.bar}
          style={group.color ? { background: group.color } : undefined}
          aria-hidden="true"
        />
        <span className={styles.number}>{group.number}</span>
        <span className={styles.name}>{group.name}</span>
        <span className={styles.meta}>
          <span>{t('groups.fixtureCount', { count: props.count })}</span>
          {nestedGroupCount(group) > 0 ? (
            <span data-testid="group-contains">
              {t('groups.containsGroups', { count: nestedGroupCount(group) })}
            </span>
          ) : null}
          {group.planIcon ? <span data-testid="group-on-plan">{t('groups.onPlan')}</span> : null}
        </span>
      </button>
    </div>
  );
}

/** Groups pool: tap a tile to select the group's fixtures (SPEC §10.2). */
function GroupsPanel() {
  const { t } = useTranslation();
  const can = useCan();
  const canEdit = can('program.edit');
  const history = useProgramHistory();
  const groups = useGroups();
  const fixtures = useFixtures();
  const selection = useFixtureSelection();
  const assignments = useSelectionAssignments();
  const menu = useGroupMenu();
  const [recording, setRecording] = useState(false);
  const [open, setOpen] = useState<{ x: number; y: number; group: Group } | null>(null);
  useWatchChanges({ entity: 'group' });

  const existing = useMemo(
    () => (fixtures.data ? new Set(fixtures.data.map((f) => f.id)) : null),
    [fixtures.data],
  );
  /** A group's fixtures that still exist in the venue: nested groups expanded, in selection order. */
  const membersOf = (group: Group): string[] => groupFixtures(group, groups.data ?? [], existing);

  const selectionSet = useMemo(() => new Set(selection), [selection]);
  const isActive = (group: Group): boolean => {
    const members = membersOf(group);
    return (
      members.length > 0 &&
      members.length === selectionSet.size &&
      members.every((id) => selectionSet.has(id))
    );
  };

  const onTile = (event: MouseEvent, group: Group) => {
    const members = membersOf(group);
    if (event.shiftKey || event.ctrlKey || event.metaKey) fixtureSelection.add(members);
    else fixtureSelection.set(members);
  };

  let body;
  if (groups.isError) {
    body = (
      <div className={panel.empty} role="alert">
        {t('errors.loadFailed')}
      </div>
    );
  } else if (groups.isPending) {
    body = <p className={panel.muted}>{t('common.loading')}</p>;
  } else if (groups.data.length === 0) {
    body = (
      <div className={panel.empty}>
        <p>{canEdit ? t('groups.emptyEdit') : t('groups.emptyView')}</p>
      </div>
    );
  } else {
    body = (
      <div className={styles.pool} role="list" aria-label={t('groups.poolLabel')}>
        {groups.data.map((group) => (
          <GroupTile
            key={group.id}
            group={group}
            count={membersOf(group).length}
            active={isActive(group)}
            assigned={assignments.groupIds.has(group.id)}
            canEdit={canEdit}
            onSelect={(event) => onTile(event, group)}
            onMenu={(x, y) => setOpen({ x, y, group })}
            onEdit={() => menu.openEdit(group)}
          />
        ))}
      </div>
    );
  }

  return (
    <div className={panel.root} onKeyDown={history.onKeyDown}>
      <div className={panel.toolbar} role="toolbar" aria-label={t('groups.toolbar')}>
        {canEdit ? (
          <>
            <Button
              variant="primary"
              size="touch"
              disabled={selection.length === 0}
              title={selection.length === 0 ? t('groups.recordNeedsSelection') : undefined}
              onClick={() => setRecording(true)}
            >
              <PlusIcon size={16} />
              {t('groups.record')}
            </Button>
            <span className={styles.divider} aria-hidden="true" />
            <HistoryButtons history={history} />
          </>
        ) : null}
        <span className={panel.spacer} />
        <span className={panel.muted} aria-live="polite">
          {t('groups.summary', { selected: selection.length })}
        </span>
      </div>
      {canEdit ? <p className={styles.hint}>{t('groups.hint')}</p> : null}
      {body}

      {open ? (
        <ContextMenu
          x={open.x}
          y={open.y}
          label={t('groups.menu.label', { name: open.group.name })}
          items={menu.itemsFor(open.group)}
          onClose={() => setOpen(null)}
        />
      ) : null}
      {canEdit ? (
        <>
          <RecordGroupDialog
            open={recording}
            onOpenChange={setRecording}
            groups={groups.data ?? []}
            selection={selection}
          />
          {menu.dialogs}
        </>
      ) : null}
    </div>
  );
}

export const groupsPanel = definePanel({
  id: 'groups',
  titleKey: 'groups.panelTitle',
  descriptionKey: 'groups.panelDescription',
  icon: GroupIcon,
  component: GroupsPanel,
  permission: 'program.edit',
  singleton: true,
  tabMark: GroupsTabMark,
});

/** The Groups tab is underlined when a selected fixture is in a group (SPEC §10.2). */
function GroupsTabMark(props: { children: ReactNode }) {
  const assignments = useSelectionAssignments();
  return <SetMark on={assignments.groupIds.size > 0}>{props.children}</SetMark>;
}
