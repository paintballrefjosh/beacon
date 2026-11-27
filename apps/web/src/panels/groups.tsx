import { groupDelete, groupRecord, groupUpdate } from '@beacon/core';
import type { Group } from '@beacon/core';
import { useEffect, useMemo, useState } from 'react';
import type { FormEvent, MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { HistoryButtons, useProgramHistory } from '../api/history.js';
import { useGroups, useProgramRun } from '../api/program.js';
import { useFixtures } from '../api/rig.js';
import { useCan } from '../api/session.js';
import { parsePoolNumber } from '../lib/cue-format.js';
import { errorMessage } from '../lib/errors.js';
import { useWatchChanges } from '../state/change-watch.js';
import { fixtureSelection, useFixtureSelection } from '../state/selection.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { ConfirmDialog, Modal } from '../ui/dialog.js';
import dialogStyles from '../ui/dialog.module.css';
import { Field } from '../ui/field.js';
import { PlusIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { GroupIcon } from '../ui/program-icons.js';
import { useToast } from '../ui/toast.js';
import { ColorField } from './color-field.js';
import { definePanel } from './panel-definition.js';
import styles from './pool.module.css';

type DialogState =
  { kind: 'record' } | { kind: 'edit'; group: Group } | { kind: 'delete'; group: Group } | null;

/** Groups pool: tap a tile to select the group's fixtures (SPEC §10.2). */
function GroupsPanel() {
  const { t } = useTranslation();
  const can = useCan();
  const canEdit = can('program.edit');
  const toast = useToast();
  const run = useProgramRun();
  const history = useProgramHistory();
  const groups = useGroups();
  const fixtures = useFixtures();
  const selection = useFixtureSelection();
  const [editMode, setEditMode] = useState(false);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [busy, setBusy] = useState(false);
  useWatchChanges({ entity: 'group' });

  const existing = useMemo(
    () => (fixtures.data ? new Set(fixtures.data.map((f) => f.id)) : null),
    [fixtures.data],
  );
  /** A group's fixtures that still exist in the venue, in the group's order. */
  const membersOf = (group: Group): string[] =>
    existing ? group.fixtureIds.filter((id) => existing.has(id)) : [...group.fixtureIds];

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
    if (editMode && canEdit) {
      setDialog({ kind: 'edit', group });
      return;
    }
    const members = membersOf(group);
    if (event.shiftKey || event.ctrlKey || event.metaKey) fixtureSelection.add(members);
    else fixtureSelection.set(members);
  };

  const confirmDelete = async (group: Group) => {
    setBusy(true);
    try {
      await run(groupDelete, { groupId: group.id });
      setDialog(null);
      toast.push({ kind: 'success', message: t('groups.deleted', { name: group.name }) });
    } catch (error) {
      toast.push({ kind: 'error', message: errorMessage(t, error) });
    } finally {
      setBusy(false);
    }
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
        {groups.data.map((group) => {
          const count = membersOf(group).length;
          const active = isActive(group);
          return (
            <div role="listitem" key={group.id} style={{ display: 'contents' }}>
              <button
                type="button"
                className={`${styles.tile} ${active ? styles.active : ''} ${editMode ? styles.editing : ''}`}
                aria-pressed={editMode ? undefined : active}
                data-number={group.number}
                title={editMode ? t('groups.editTile', { name: group.name }) : t('groups.tapTitle')}
                onClick={(event) => onTile(event, group)}
                onKeyDown={(event) => {
                  if (event.key === 'F2' && canEdit) {
                    event.preventDefault();
                    setDialog({ kind: 'edit', group });
                  }
                }}
              >
                <span
                  className={styles.bar}
                  style={group.color ? { background: group.color } : undefined}
                  aria-hidden="true"
                />
                <span className={styles.number}>{group.number}</span>
                <span className={styles.name}>{group.name}</span>
                <span className={styles.meta}>{t('groups.fixtureCount', { count })}</span>
              </button>
            </div>
          );
        })}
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
              onClick={() => setDialog({ kind: 'record' })}
            >
              <PlusIcon size={16} />
              {t('groups.record')}
            </Button>
            <Button
              size="touch"
              aria-pressed={editMode}
              className={editMode ? styles.active : ''}
              onClick={() => setEditMode((on) => !on)}
            >
              {t('groups.editMode')}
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
      {canEdit ? (
        <p className={styles.hint}>{editMode ? t('groups.editHint') : t('groups.hint')}</p>
      ) : null}
      {body}

      {canEdit ? (
        <>
          <RecordGroupDialog
            open={dialog?.kind === 'record'}
            onOpenChange={(open) => setDialog(open ? { kind: 'record' } : null)}
            groups={groups.data ?? []}
            selection={selection}
          />
          <EditGroupDialog
            group={dialog?.kind === 'edit' ? dialog.group : null}
            onClose={() => setDialog(null)}
            onDelete={(group) => setDialog({ kind: 'delete', group })}
          />
          <ConfirmDialog
            open={dialog?.kind === 'delete'}
            onOpenChange={(open) => {
              if (!open) setDialog(null);
            }}
            title={t('groups.deleteTitle', {
              name: dialog?.kind === 'delete' ? dialog.group.name : '',
            })}
            message={t('groups.deleteMessage')}
            confirmLabel={t('groups.delete')}
            danger
            busy={busy}
            onConfirm={() => dialog?.kind === 'delete' && void confirmDelete(dialog.group)}
          />
        </>
      ) : null}
    </div>
  );
}

const NEW = '__new__';

/** The Record group dialog: a new group from `selection` (in its order), or overwrite one. */
export function RecordGroupDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  groups: readonly Group[];
  selection: readonly string[];
}) {
  const { t } = useTranslation();
  const run = useProgramRun();
  const toast = useToast();
  const [target, setTarget] = useState(NEW);
  const [name, setName] = useState('');
  const [color, setColor] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (props.open) {
      setTarget(NEW);
      setName('');
      setColor(null);
      setConfirming(false);
      setError(null);
    }
  }, [props.open]);

  const overwriting = target !== NEW ? (props.groups.find((g) => g.id === target) ?? null) : null;
  const count = props.selection.length;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    // Overwriting a group needs a second, explicit step.
    if (overwriting && !confirming) {
      setConfirming(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const out = await run(groupRecord, {
        fixtureIds: [...props.selection],
        ...(overwriting ? { groupId: overwriting.id } : {}),
        ...(!overwriting && name.trim() ? { name: name.trim() } : {}),
        ...(!overwriting && color ? { color } : {}),
      });
      toast.push({
        kind: 'success',
        message: out.created
          ? t('groups.recorded', { name: out.group.name })
          : t('groups.overwritten', { name: out.group.name }),
      });
      props.onOpenChange(false);
    } catch (e) {
      setConfirming(false);
      setError(errorMessage(t, e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={t('groups.recordTitle')}
      description={t('groups.recordMessage', { count })}
    >
      <form className={dialogStyles.form} onSubmit={(event) => void submit(event)}>
        {confirming && overwriting ? (
          <div className={controls.errorBanner} role="alert">
            {t('groups.overwriteConfirm', {
              number: overwriting.number,
              name: overwriting.name,
              from: overwriting.fixtureIds.length,
              to: count,
            })}
          </div>
        ) : (
          <>
            <Field label={t('groups.recordTarget')}>
              <select
                className={controls.select}
                value={target}
                onChange={(event) => setTarget(event.target.value)}
              >
                <option value={NEW}>{t('groups.newGroup')}</option>
                {props.groups.map((group) => (
                  <option key={group.id} value={group.id}>
                    {t('groups.overwriteOption', { number: group.number, name: group.name })}
                  </option>
                ))}
              </select>
            </Field>
            {!overwriting ? (
              <>
                <Field label={t('groups.name')} hint={t('groups.nameHint')}>
                  <input
                    className={controls.input}
                    value={name}
                    maxLength={200}
                    autoFocus
                    onChange={(event) => setName(event.target.value)}
                  />
                </Field>
                <div>
                  <div className={controls.label}>{t('groups.color')}</div>
                  <ColorField value={color} onChange={setColor} label={t('groups.color')} />
                </div>
              </>
            ) : null}
          </>
        )}
        {error ? (
          <div className={controls.errorBanner} role="alert">
            {error}
          </div>
        ) : null}
        <div className={dialogStyles.footer}>
          <Button
            size="touch"
            onClick={() => (confirming ? setConfirming(false) : props.onOpenChange(false))}
          >
            {confirming ? t('common.back') : t('common.cancel')}
          </Button>
          <Button
            size="touch"
            variant={confirming ? 'danger' : 'primary'}
            type="submit"
            disabled={busy || count === 0}
          >
            {confirming
              ? t('groups.overwrite')
              : overwriting
                ? t('groups.overwriteEllipsis')
                : t('groups.recordButton')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function EditGroupDialog(props: {
  group: Group | null;
  onClose: () => void;
  onDelete: (group: Group) => void;
}) {
  const { t } = useTranslation();
  const run = useProgramRun();
  const { group } = props;
  const [name, setName] = useState('');
  const [number, setNumber] = useState('');
  const [color, setColor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (group) {
      setName(group.name);
      setNumber(String(group.number));
      setColor(group.color ?? null);
      setError(null);
    }
  }, [group]);

  const parsedNumber = parsePoolNumber(number);
  const valid = name.trim() !== '' && parsedNumber !== null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!group || !valid || parsedNumber === null) return;
    setBusy(true);
    setError(null);
    try {
      await run(groupUpdate, {
        groupId: group.id,
        ...(name.trim() !== group.name ? { name: name.trim() } : {}),
        ...(parsedNumber !== group.number ? { number: parsedNumber } : {}),
        ...(color !== (group.color ?? null) ? { color } : {}),
      });
      props.onClose();
    } catch (e) {
      setError(errorMessage(t, e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={group !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      title={t('groups.editTitle', { name: group?.name ?? '' })}
    >
      <form className={dialogStyles.form} onSubmit={(event) => void submit(event)}>
        <Field
          label={t('groups.name')}
          error={name.trim() === '' ? t('groups.nameRequired') : undefined}
        >
          <input
            className={controls.input}
            value={name}
            maxLength={200}
            autoFocus
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field
          label={t('groups.number')}
          error={parsedNumber === null ? t('groups.numberInvalid') : undefined}
        >
          <input
            className={controls.input}
            value={number}
            inputMode="numeric"
            onChange={(event) => setNumber(event.target.value)}
          />
        </Field>
        <div>
          <div className={controls.label}>{t('groups.color')}</div>
          <ColorField value={color} onChange={setColor} label={t('groups.color')} />
        </div>
        {error ? (
          <div className={controls.errorBanner} role="alert">
            {error}
          </div>
        ) : null}
        <div className={styles.dialogActions}>
          <Button size="touch" variant="danger" onClick={() => group && props.onDelete(group)}>
            {t('groups.delete')}
          </Button>
          <div>
            <Button size="touch" onClick={props.onClose}>
              {t('common.cancel')}
            </Button>
            <Button size="touch" variant="primary" type="submit" disabled={busy || !valid}>
              {t('common.save')}
            </Button>
          </div>
        </div>
      </form>
    </Modal>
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
});
