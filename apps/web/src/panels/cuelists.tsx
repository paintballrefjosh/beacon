import {
  cuelistBack,
  cuelistCreate,
  cuelistDelete,
  cuelistDuplicate,
  cuelistGo,
  cuelistRelease,
  cuelistUpdate,
} from '@beacon/core';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { HistoryButtons, useProgramHistory } from '../api/history.js';
import { useActiveCue, useCuelistLive } from '../api/playback.js';
import { useCuelists, useProgramRun } from '../api/program.js';
import { useReviews } from '../api/reviews.js';
import type { CuelistListItem } from '../api/program.js';
import { useCan } from '../api/session.js';
import { useCommand } from '../api/use-command.js';
import { parseSeconds, formatSeconds } from '../lib/cue-format.js';
import { errorMessage } from '../lib/errors.js';
import { useWatchChanges } from '../state/change-watch.js';
import { cueFocus, useCueFocus } from '../state/cue-focus.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { ConfirmDialog, Modal } from '../ui/dialog.js';
import dialogStyles from '../ui/dialog.module.css';
import { Field } from '../ui/field.js';
import { PlusIcon, RefreshIcon } from '../ui/icons.js';
import { ClockIcon, ImportIcon } from '../ui/m8-icons.js';
import panel from '../ui/panel.module.css';
import { BackIcon, PlayIcon, StopIcon } from '../ui/program-icons.js';
import { TrashIcon } from '../ui/rig-icons.js';
import { useToast } from '../ui/toast.js';
import { CuelistTimecodeDialog } from './cuelist-timecode-dialog.js';
import { PcoImportWizard } from './pco-import-wizard.js';
import { PcoBadge, PcoSyncDialog } from './pco-sync.js';
import { PendingCountBadge } from './review-ui.js';
import styles from './cuelists.module.css';
import tcStyles from './timecode.module.css';
import { definePanel } from './panel-definition.js';

type DialogState =
  | { kind: 'create' }
  | { kind: 'edit'; cuelist: CuelistListItem }
  | { kind: 'delete'; cuelist: CuelistListItem }
  | { kind: 'timecode'; cuelist: CuelistListItem }
  | { kind: 'sync'; cuelist: CuelistListItem }
  | { kind: 'import' }
  | null;

interface RowProps {
  cuelist: CuelistListItem;
  focused: boolean;
  canEdit: boolean;
  canRun: boolean;
  busy: boolean;
  /** AI changes in this cuelist that wait for review. */
  pending: number;
  onFocus: () => void;
  onTransport: (kind: 'go' | 'back' | 'release') => void;
  onEdit: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onTimecode: () => void;
  onSync: () => void;
}

function CuelistRow(props: RowProps) {
  const { t } = useTranslation();
  const { cuelist, focused, canEdit, canRun, busy } = props;
  const active = useActiveCue(cuelist.id);
  const live = useCuelistLive(cuelist.id);
  const next = live?.nextCueNumber ?? null;
  return (
    <li
      className={`${styles.row} ${focused ? styles.focused : ''} ${active ? styles.running : ''}`}
      data-number={cuelist.number}
      data-running={active ? 'true' : undefined}
    >
      <button
        type="button"
        className={styles.pick}
        aria-pressed={focused}
        aria-label={t('cuelists.focusLabel', { number: cuelist.number, name: cuelist.name })}
        onClick={props.onFocus}
      >
        <span className={styles.number}>{cuelist.number}</span>
        <span className={styles.text}>
          <span className={styles.name}>{cuelist.name}</span>
          <span className={styles.meta}>
            {t('cuelists.cueCount', { count: cuelist.cueCount })}
            {' · '}
            {cuelist.intensityMerge}
            {cuelist.priority !== 0
              ? ` · ${t('cuelists.priorityShort', { n: cuelist.priority })}`
              : ''}
            {cuelist.wrap ? ` · ${t('cuelists.wrapShort')}` : ''}
          </span>
        </span>
        <span className={styles.status}>
          {cuelist.externalRef || cuelist.timecode?.enabled ? (
            <span className={styles.badges}>
              {cuelist.externalRef ? <PcoBadge externalRef={cuelist.externalRef} /> : null}
              {cuelist.timecode?.enabled ? (
                <span
                  className={tcStyles.tcBadge}
                  data-testid="timecode-badge"
                  title={t('timecode.cuelist.badgeTitle', { source: cuelist.timecode.source })}
                >
                  <ClockIcon size={12} />
                  {t('timecode.cuelist.badge')}
                </span>
              ) : null}
            </span>
          ) : null}
          {props.pending > 0 ? <PendingCountBadge count={props.pending} /> : null}
          {active ? (
            <span className={styles.live} data-role="current">
              {t('cuelists.active', { number: active.cueNumber })}
              {active.cueName ? ` ${active.cueName}` : ''}
              {active.releasing ? ` · ${t('playback.releasing')}` : ''}
            </span>
          ) : null}
          {next !== null ? (
            <span className={styles.next} data-role="next">
              {t('cuelists.next', { number: next })}
            </span>
          ) : null}
        </span>
        {active && active.progress < 1 ? (
          <span
            className={styles.progress}
            role="progressbar"
            aria-label={t('playback.progress', { name: cuelist.name })}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(active.progress * 100)}
          >
            <span className={styles.progressFill} style={{ width: `${active.progress * 100}%` }} />
          </span>
        ) : null}
      </button>
      <div
        className={styles.transport}
        role="group"
        aria-label={t('cuelists.transport', { name: cuelist.name })}
      >
        <Button
          size="touch"
          disabled={!canRun}
          aria-label={t('cuelists.backOf', { name: cuelist.name })}
          onClick={() => props.onTransport('back')}
        >
          <BackIcon size={16} />
          {t('cuelists.back')}
        </Button>
        <Button
          size="touch"
          variant="primary"
          className={styles.go}
          disabled={!canRun}
          aria-label={t('cuelists.goOf', { name: cuelist.name })}
          onClick={() => props.onTransport('go')}
        >
          <PlayIcon size={18} />
          {t('cuelists.go')}
        </Button>
        <Button
          size="touch"
          disabled={!canRun}
          aria-label={t('cuelists.releaseOf', { name: cuelist.name })}
          onClick={() => props.onTransport('release')}
        >
          <StopIcon size={16} />
          {t('cuelists.release')}
        </Button>
      </div>
      {canEdit ? (
        <div className={styles.tools}>
          <Button
            disabled={busy}
            aria-label={t('cuelists.editOf', { name: cuelist.name })}
            onClick={props.onEdit}
          >
            {t('cuelists.edit')}
          </Button>
          <Button
            disabled={busy}
            aria-label={t('cuelists.duplicateOf', { name: cuelist.name })}
            onClick={props.onDuplicate}
          >
            {t('cuelists.duplicate')}
          </Button>
          <Button
            disabled={busy}
            aria-label={t('timecode.cuelist.open', { name: cuelist.name })}
            title={t('timecode.cuelist.openTitle')}
            onClick={props.onTimecode}
          >
            <ClockIcon size={16} />
            {t('timecode.cuelist.button')}
          </Button>
          {cuelist.externalRef ? (
            <Button
              disabled={busy}
              aria-label={t('pco.sync.open', { name: cuelist.name })}
              title={t('pco.sync.openTitle')}
              onClick={props.onSync}
            >
              <RefreshIcon size={16} />
              {t('pco.sync.button')}
            </Button>
          ) : null}
          <Button
            variant="danger"
            disabled={busy}
            aria-label={t('cuelists.deleteOf', { name: cuelist.name })}
            onClick={props.onDelete}
          >
            <TrashIcon size={16} />
          </Button>
        </div>
      ) : null}
    </li>
  );
}

/**
 * Cuelists: every cuelist of the show with GO / Back / Release. Operators get the transport and
 * the list; Programmers also create, edit, duplicate and delete. Selecting a cuelist sets the
 * shared cue focus, which the Cue Sheet and Cue Editor follow.
 */
function CuelistsPanel() {
  const { t } = useTranslation();
  const can = useCan();
  const canEdit = can('program.edit');
  const canRun = can('playback.run');
  const toast = useToast();
  const run = useProgramRun();
  const history = useProgramHistory();
  const cuelists = useCuelists();
  const reviews = useReviews();
  const focus = useCueFocus();
  const [dialog, setDialog] = useState<DialogState>(null);
  const [busy, setBusy] = useState(false);
  useWatchChanges({ entity: 'cuelist', id: null });
  useWatchChanges({ entity: 'cue', cuelistId: null });

  const go = useCommand(cuelistGo);
  const back = useCommand(cuelistBack);
  const release = useCommand(cuelistRelease);

  const lists = cuelists.data;
  useEffect(() => {
    if (lists) cueFocus.retainCuelists(new Set(lists.map((l) => l.id)));
  }, [lists]);

  const transport = (cuelist: CuelistListItem, kind: 'go' | 'back' | 'release') => {
    // Pressing a transport button also points the rest of the workspace at that cuelist.
    cueFocus.focusCuelist(cuelist.id);
    const input = { cuelistId: cuelist.id };
    if (kind === 'go') go.mutate(input);
    else if (kind === 'back') back.mutate(input);
    else release.mutate(input);
  };

  const guarded = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      toast.push({ kind: 'error', message: errorMessage(t, error) });
    } finally {
      setBusy(false);
    }
  };

  const duplicate = (cuelist: CuelistListItem) =>
    guarded(async () => {
      const copy = await run(cuelistDuplicate, { cuelistId: cuelist.id });
      cueFocus.focusCuelist(copy.id);
      toast.push({ kind: 'success', message: t('cuelists.duplicated', { name: copy.name }) });
    });

  const remove = (cuelist: CuelistListItem) =>
    guarded(async () => {
      await run(cuelistDelete, { cuelistId: cuelist.id });
      setDialog(null);
      toast.push({ kind: 'success', message: t('cuelists.deleted', { name: cuelist.name }) });
    });

  let body;
  if (cuelists.isError) {
    body = (
      <div className={panel.empty} role="alert">
        {t('errors.loadFailed')}
      </div>
    );
  } else if (cuelists.isPending) {
    body = <p className={panel.muted}>{t('common.loading')}</p>;
  } else if (cuelists.data.length === 0) {
    body = (
      <div className={panel.empty}>
        <p>{canEdit ? t('cuelists.emptyEdit') : t('cuelists.emptyView')}</p>
        {canEdit ? (
          <div className={styles.emptyActions}>
            <Button variant="primary" size="touch" onClick={() => setDialog({ kind: 'create' })}>
              {t('cuelists.create')}
            </Button>
            <Button size="touch" onClick={() => setDialog({ kind: 'import' })}>
              <ImportIcon size={16} />
              {t('pco.import.button')}
            </Button>
          </div>
        ) : null}
      </div>
    );
  } else {
    body = (
      <ul className={styles.list} aria-label={t('cuelists.listLabel')}>
        {cuelists.data.map((cuelist) => (
          <CuelistRow
            key={cuelist.id}
            cuelist={cuelist}
            focused={focus.cuelistId === cuelist.id}
            canEdit={canEdit}
            canRun={canRun}
            busy={busy}
            pending={(reviews.data ?? []).filter((r) => r.cuelistId === cuelist.id).length}
            onFocus={() => cueFocus.focusCuelist(cuelist.id)}
            onTransport={(kind) => transport(cuelist, kind)}
            onEdit={() => setDialog({ kind: 'edit', cuelist })}
            onDuplicate={() => void duplicate(cuelist)}
            onDelete={() => setDialog({ kind: 'delete', cuelist })}
            onTimecode={() => setDialog({ kind: 'timecode', cuelist })}
            onSync={() => setDialog({ kind: 'sync', cuelist })}
          />
        ))}
      </ul>
    );
  }

  return (
    <div className={panel.root} onKeyDown={history.onKeyDown}>
      <div className={panel.toolbar} role="toolbar" aria-label={t('cuelists.toolbar')}>
        {canEdit ? (
          <>
            <Button variant="primary" size="touch" onClick={() => setDialog({ kind: 'create' })}>
              <PlusIcon size={16} />
              {t('cuelists.create')}
            </Button>
            <Button
              size="touch"
              title={t('pco.import.buttonTitle')}
              onClick={() => setDialog({ kind: 'import' })}
            >
              <ImportIcon size={16} />
              {t('pco.import.button')}
            </Button>
            <HistoryButtons history={history} />
          </>
        ) : null}
        <span className={panel.spacer} />
        <span className={panel.muted} aria-live="polite">
          {t('cuelists.summary', { count: cuelists.data?.length ?? 0 })}
        </span>
      </div>
      {body}

      {canEdit ? (
        <>
          <CuelistDialog
            state={dialog?.kind === 'create' || dialog?.kind === 'edit' ? dialog : null}
            onClose={() => setDialog(null)}
          />
          <PcoImportWizard
            open={dialog?.kind === 'import'}
            onOpenChange={(open) => {
              if (!open) setDialog(null);
            }}
          />
          <PcoSyncDialog
            cuelist={dialog?.kind === 'sync' ? dialog.cuelist : null}
            onClose={() => setDialog(null)}
          />
          <CuelistTimecodeDialog
            cuelist={dialog?.kind === 'timecode' ? dialog.cuelist : null}
            onClose={() => setDialog(null)}
          />
          <ConfirmDialog
            open={dialog?.kind === 'delete'}
            onOpenChange={(open) => {
              if (!open) setDialog(null);
            }}
            title={t('cuelists.deleteTitle', {
              name: dialog?.kind === 'delete' ? dialog.cuelist.name : '',
            })}
            message={t('cuelists.deleteMessage', {
              count: dialog?.kind === 'delete' ? dialog.cuelist.cueCount : 0,
            })}
            confirmLabel={t('cuelists.delete')}
            danger
            busy={busy}
            onConfirm={() => dialog?.kind === 'delete' && void remove(dialog.cuelist)}
          />
        </>
      ) : null}
    </div>
  );
}

interface FormState {
  name: string;
  number: string;
  priority: string;
  intensityMerge: 'HTP' | 'LTP';
  unrecordedFixtures: 'release' | 'hold';
  releaseTime: string;
  wrap: boolean;
  master: string;
}

const NEW_FORM: FormState = {
  name: '',
  number: '',
  priority: '0',
  intensityMerge: 'HTP',
  unrecordedFixtures: 'release',
  releaseTime: '2',
  wrap: false,
  master: '100',
};

function formFor(cuelist: CuelistListItem | null): FormState {
  if (!cuelist) return NEW_FORM;
  return {
    name: cuelist.name,
    number: String(cuelist.number),
    priority: String(cuelist.priority),
    intensityMerge: cuelist.intensityMerge,
    unrecordedFixtures: cuelist.unrecordedFixtures,
    releaseTime: formatSeconds(cuelist.releaseTimeSec),
    wrap: cuelist.wrap,
    master: String(Math.round(cuelist.masterLevel * 1000) / 10),
  };
}

/** Create a cuelist or edit its properties (priority, merge, release, wrap, master). */
function CuelistDialog(props: {
  state: { kind: 'create' } | { kind: 'edit'; cuelist: CuelistListItem } | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const run = useProgramRun();
  const { state } = props;
  const editing = state?.kind === 'edit' ? state.cuelist : null;
  const [form, setForm] = useState<FormState>(NEW_FORM);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (state) {
      setForm(formFor(state.kind === 'edit' ? state.cuelist : null));
      setError(null);
    }
  }, [state]);

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((current) => ({ ...current, [key]: value }));

  const number = form.number.trim() === '' ? null : Number(form.number);
  const numberOk =
    number === null
      ? editing === null
      : Number.isInteger(number) && number >= 1 && number <= 999_999;
  const priority = Number(form.priority);
  const priorityOk =
    form.priority.trim() !== '' && Number.isInteger(priority) && Math.abs(priority) <= 1000;
  const release = parseSeconds(form.releaseTime);
  const master = Number(form.master);
  const masterOk =
    form.master.trim() !== '' && Number.isFinite(master) && master >= 0 && master <= 100;
  const valid = form.name.trim() !== '' && numberOk && priorityOk && release !== null && masterOk;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!state || !valid || release === null) return;
    setBusy(true);
    setError(null);
    try {
      const settings = {
        name: form.name.trim(),
        priority,
        intensityMerge: form.intensityMerge,
        unrecordedFixtures: form.unrecordedFixtures,
        releaseTimeSec: release,
        wrap: form.wrap,
        masterLevel: Math.round(master * 10) / 1000,
      };
      if (editing) {
        await run(cuelistUpdate, {
          cuelistId: editing.id,
          ...settings,
          ...(number !== null && number !== editing.number ? { number } : {}),
        });
      } else {
        const created = await run(cuelistCreate, {
          ...settings,
          ...(number !== null ? { number } : {}),
        });
        cueFocus.focusCuelist(created.id);
      }
      props.onClose();
    } catch (e) {
      setError(errorMessage(t, e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={state !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      title={editing ? t('cuelists.editTitle', { name: editing.name }) : t('cuelists.createTitle')}
    >
      <form className={dialogStyles.form} onSubmit={(event) => void submit(event)}>
        <Field
          label={t('cuelists.field.name')}
          error={form.name.trim() === '' ? t('cuelists.nameRequired') : undefined}
        >
          <input
            className={controls.input}
            value={form.name}
            maxLength={200}
            autoFocus
            onChange={(event) => set('name', event.target.value)}
          />
        </Field>
        <div className={styles.formGrid}>
          <Field
            label={t('cuelists.field.number')}
            hint={editing ? undefined : t('cuelists.numberHint')}
            error={numberOk ? undefined : t('cuelists.numberInvalid')}
          >
            <input
              className={controls.input}
              value={form.number}
              inputMode="numeric"
              onChange={(event) => set('number', event.target.value)}
            />
          </Field>
          <Field
            label={t('cuelists.field.priority')}
            hint={t('cuelists.priorityHint')}
            error={priorityOk ? undefined : t('cuelists.priorityInvalid')}
          >
            <input
              className={controls.input}
              value={form.priority}
              inputMode="numeric"
              onChange={(event) => set('priority', event.target.value)}
            />
          </Field>
          <Field label={t('cuelists.field.merge')} hint={t('cuelists.mergeHint')}>
            <select
              className={controls.select}
              value={form.intensityMerge}
              onChange={(event) => set('intensityMerge', event.target.value as 'HTP' | 'LTP')}
            >
              <option value="HTP">{t('cuelists.merge.HTP')}</option>
              <option value="LTP">{t('cuelists.merge.LTP')}</option>
            </select>
          </Field>
          <Field label={t('cuelists.field.unrecorded')} hint={t('cuelists.unrecordedHint')}>
            <select
              className={controls.select}
              value={form.unrecordedFixtures}
              onChange={(event) =>
                set('unrecordedFixtures', event.target.value as 'release' | 'hold')
              }
            >
              <option value="release">{t('cuelists.unrecorded.release')}</option>
              <option value="hold">{t('cuelists.unrecorded.hold')}</option>
            </select>
          </Field>
          <Field
            label={t('cuelists.field.releaseTime')}
            error={release === null ? t('cueSheet.timeInvalid') : undefined}
          >
            <input
              className={controls.input}
              value={form.releaseTime}
              inputMode="decimal"
              onChange={(event) => set('releaseTime', event.target.value)}
            />
          </Field>
          <Field
            label={t('cuelists.field.master')}
            error={masterOk ? undefined : t('cuelists.masterInvalid')}
          >
            <input
              className={controls.input}
              value={form.master}
              inputMode="decimal"
              onChange={(event) => set('master', event.target.value)}
            />
          </Field>
        </div>
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={form.wrap}
            onChange={(event) => set('wrap', event.target.checked)}
          />
          {t('cuelists.field.wrap')}
        </label>
        {error ? (
          <div className={controls.errorBanner} role="alert">
            {error}
          </div>
        ) : null}
        <div className={dialogStyles.footer}>
          <Button size="touch" onClick={props.onClose}>
            {t('common.cancel')}
          </Button>
          <Button size="touch" variant="primary" type="submit" disabled={busy || !valid}>
            {editing ? t('common.save') : t('cuelists.createButton')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export const cuelistsPanel = definePanel({
  id: 'cuelists',
  titleKey: 'cuelists.panelTitle',
  descriptionKey: 'cuelists.panelDescription',
  icon: PlayIcon,
  component: CuelistsPanel,
  permission: 'show.view',
  singleton: true,
});
