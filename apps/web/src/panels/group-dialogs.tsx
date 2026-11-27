import { groupRecord, groupUpdate } from '@beacon/core';
import type { Fixture, Group, GroupMember } from '@beacon/core';
import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useGroupIcons } from '../api/group-icons.js';
import { useProgramRun } from '../api/program.js';
import { useCan } from '../api/session.js';
import { parsePoolNumber } from '../lib/cue-format.js';
import { errorMessage } from '../lib/errors.js';
import {
  groupFixtures,
  memberKey,
  moveMember,
  nestableGroups,
  sameMembers,
  withFixtures,
} from '../lib/groups.js';
import { useFixtureSelection } from '../state/selection.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Modal } from '../ui/dialog.js';
import dialogStyles from '../ui/dialog.module.css';
import { Field } from '../ui/field.js';
import panel from '../ui/panel.module.css';
import { GroupIcon } from '../ui/program-icons.js';
import { useToast } from '../ui/toast.js';
import { ColorField } from './color-field.js';
import styles from './pool.module.css';

const NEW = '__new__';

/** The Record group dialog: a new group from `selection` (in its order), or overwrite one. */
export function RecordGroupDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  groups: readonly Group[];
  selection: readonly string[];
  /** A group was recorded (`created` is false when an existing group was overwritten). */
  onRecorded?: (group: Group, created: boolean) => void;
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
      props.onRecorded?.(out.group, out.created);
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
              from: groupFixtures(overwriting, props.groups).length,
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

/** A small dialog to pick the color of one group (the plan's icon menu uses it). */
export function GroupColorDialog(props: { group: Group | null; onClose: () => void }) {
  const { t } = useTranslation();
  const run = useProgramRun();
  const { group } = props;
  const [color, setColor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const groupId = group?.id ?? null;
  useEffect(() => {
    if (group) {
      setColor(group.color ?? null);
      setError(null);
    }
  }, [groupId]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!group) return;
    if (color === (group.color ?? null)) {
      props.onClose();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await run(groupUpdate, { groupId: group.id, color });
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
      title={t('groups.colorTitle', { name: group?.name ?? '' })}
    >
      <form className={dialogStyles.form} onSubmit={(event) => void save(event)}>
        <div>
          <div className={controls.label}>{t('groups.color')}</div>
          <ColorField value={color} onChange={setColor} label={t('groups.color')} />
        </div>
        {error ? (
          <div className={controls.errorBanner} role="alert">
            {error}
          </div>
        ) : null}
        <div className={dialogStyles.footer}>
          <Button size="touch" onClick={props.onClose}>
            {t('common.cancel')}
          </Button>
          <Button size="touch" variant="primary" type="submit" disabled={busy}>
            {t('common.save')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function EditGroupDialog(props: {
  group: Group | null;
  groups: readonly Group[];
  fixtures: readonly Fixture[];
  onClose: () => void;
  onDelete: (group: Group) => void;
}) {
  const { t } = useTranslation();
  const run = useProgramRun();
  const can = useCan();
  const toast = useToast();
  const icons = useGroupIcons();
  const selection = useFixtureSelection();
  const { group } = props;
  const [name, setName] = useState('');
  const [number, setNumber] = useState('');
  const [color, setColor] = useState<string | null>(null);
  const [members, setMembers] = useState<GroupMember[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The draft starts from the group when the dialog opens (not on every refresh of the list).
  const groupId = group?.id ?? null;
  useEffect(() => {
    if (group) {
      setName(group.name);
      setNumber(String(group.number));
      setColor(group.color ?? null);
      setMembers([...group.members]);
      setError(null);
    }
  }, [groupId]);

  const parsedNumber = parsePoolNumber(number);
  const valid = name.trim() !== '' && parsedNumber !== null;

  const fixtureById = useMemo(
    () => new Map(props.fixtures.map((f) => [f.id as string, f])),
    [props.fixtures],
  );
  const groupById = useMemo(
    () => new Map(props.groups.map((g) => [g.id as string, g])),
    [props.groups],
  );
  // The groups this one could hold: never itself, never one that holds it, none twice.
  const addableGroups = useMemo(
    () => (group ? nestableGroups({ ...group, members }, props.groups) : []),
    [group, members, props.groups],
  );
  const addableFixtures = useMemo(() => {
    const have = new Set(members.flatMap((m) => ('fixtureId' in m ? [m.fixtureId as string] : [])));
    return selection.filter((id) => !have.has(id) && fixtureById.has(id));
  }, [members, selection, fixtureById]);

  const memberLabel = (m: GroupMember): string => {
    if ('fixtureId' in m) {
      const f = fixtureById.get(m.fixtureId);
      return f ? `${f.number} ${f.name}` : t('groups.missingFixture');
    }
    const g = groupById.get(m.groupId);
    return g ? `${g.number} ${g.name}` : t('groups.missingGroup');
  };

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
        ...(!sameMembers(members, group.members) ? { members } : {}),
      });
      props.onClose();
    } catch (e) {
      setError(errorMessage(t, e));
    } finally {
      setBusy(false);
    }
  };

  const togglePlan = async () => {
    if (!group) return;
    setError(null);
    try {
      if (group.planIcon) {
        await icons.remove([group.id]);
        toast.push({ kind: 'success', message: t('groups.removedFromPlan', { name: group.name }) });
      } else {
        await icons.place(group);
        toast.push({ kind: 'success', message: t('groups.shownOnPlan', { name: group.name }) });
      }
    } catch (e) {
      setError(errorMessage(t, e));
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

        <section className={styles.members} aria-label={t('groups.members')}>
          <div className={controls.label}>
            {t('groups.membersTitle', { count: members.length })}
          </div>
          <p className={styles.membersHint}>{t('groups.membersHint')}</p>
          {members.length === 0 ? (
            <p className={panel.muted}>{t('groups.membersEmpty')}</p>
          ) : (
            <ol className={styles.memberList} data-testid="group-members">
              {members.map((m, index) => {
                const label = memberLabel(m);
                return (
                  <li
                    key={memberKey(m)}
                    className={styles.memberRow}
                    data-kind={'groupId' in m ? 'group' : 'fixture'}
                  >
                    <span className={styles.memberKind} aria-hidden="true">
                      {'groupId' in m ? <GroupIcon size={14} /> : null}
                    </span>
                    <span className={styles.memberName}>
                      {'groupId' in m ? (
                        <span className={styles.memberTag}>{t('groups.memberGroup')}</span>
                      ) : null}
                      {label}
                    </span>
                    <Button
                      size="touch"
                      aria-label={t('groups.moveUp', { name: label })}
                      disabled={index === 0}
                      onClick={() => setMembers((list) => moveMember(list, index, -1))}
                    >
                      <span aria-hidden="true">↑</span>
                    </Button>
                    <Button
                      size="touch"
                      aria-label={t('groups.moveDown', { name: label })}
                      disabled={index === members.length - 1}
                      onClick={() => setMembers((list) => moveMember(list, index, 1))}
                    >
                      <span aria-hidden="true">↓</span>
                    </Button>
                    <Button
                      size="touch"
                      aria-label={t('groups.removeMember', { name: label })}
                      onClick={() => setMembers((list) => list.filter((_, i) => i !== index))}
                    >
                      <span aria-hidden="true">✕</span>
                    </Button>
                  </li>
                );
              })}
            </ol>
          )}
          <div className={styles.memberAdd}>
            <select
              className={controls.select}
              aria-label={t('groups.addGroup')}
              value=""
              disabled={addableGroups.length === 0}
              title={addableGroups.length === 0 ? t('groups.noGroupsToAdd') : undefined}
              onChange={(event) => {
                const groupId = event.target.value;
                if (groupId) setMembers((list) => [...list, { groupId } as GroupMember]);
              }}
            >
              <option value="">{t('groups.addGroupPlaceholder')}</option>
              {addableGroups.map((g) => (
                <option key={g.id} value={g.id}>
                  {t('groups.groupOption', { number: g.number, name: g.name })}
                </option>
              ))}
            </select>
            <Button
              size="touch"
              disabled={addableFixtures.length === 0}
              onClick={() =>
                group &&
                setMembers((list) => withFixtures({ ...group, members: list }, addableFixtures))
              }
            >
              {t('groups.addSelected', { count: addableFixtures.length })}
            </Button>
          </div>
        </section>

        {error ? (
          <div className={controls.errorBanner} role="alert">
            {error}
          </div>
        ) : null}
        <div className={styles.dialogActions}>
          <div>
            <Button size="touch" variant="danger" onClick={() => group && props.onDelete(group)}>
              {t('groups.delete')}
            </Button>
            {can('patch.edit') ? (
              <Button
                size="touch"
                onClick={() => void togglePlan()}
                data-testid="group-plan-toggle"
              >
                {group?.planIcon ? t('groups.removeFromPlan') : t('groups.showOnPlan')}
              </Button>
            ) : null}
          </div>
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
