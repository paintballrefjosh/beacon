import { cueUpdate } from '@beacon/core';
import type {
  CommandRawInput,
  CueMacro,
  CueRecord,
  CueTrigger,
  CuelistTimecode,
} from '@beacon/core';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useCuelist, useProgramRun } from '../api/program.js';
import { reviewOf } from '../api/review-model.js';
import { formatDateTime } from '../i18n/format.js';
import { formatSeconds, parseCueNumber, parseSeconds, triggerWait } from '../lib/cue-format.js';
import { errorMessage } from '../lib/errors.js';
import {
  NO_STAGED_CONTENTS,
  contentsConflicts,
  stageEffects,
  stageValues,
  stagedContentsInput,
  withStagedContents,
  withoutSaved,
} from '../lib/cue-staged.js';
import type { StagedContents } from '../lib/cue-staged.js';
import { cueEffectRows } from '../lib/fx-resolve.js';
import { timecodeProblem } from '../lib/timecode.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { ConfirmDialog, Modal } from '../ui/dialog.js';
import { Field } from '../ui/field.js';
import { useToast } from '../ui/toast.js';
import { CueEffects } from './cue-effects.js';
import { CueMacros } from './cue-macros.js';
import { CueValuesEditor } from './cue-values-editor.js';
import styles from './cue-edit-dialog.module.css';
import { TimecodeInput } from './timecode-input.js';
import tcStyles from './timecode.module.css';

type Tab = 'general' | 'timing' | 'contents' | 'effects' | 'macros';
const TABS: readonly Tab[] = ['general', 'timing', 'contents', 'effects', 'macros'];

type TriggerKind = CueTrigger['kind'];
type Curve = 'linear' | 'ease' | 'snap';

/** The General and Timing fields and the macros of a cue, as typed. */
interface Draft {
  number: string;
  name: string;
  notes: string;
  mode: 'blocked' | 'tracking';
  markEnabled: boolean;
  restartEffects: boolean;
  fade: string;
  curve: Curve;
  trigger: TriggerKind;
  wait: string;
  frame: string;
  link: string;
  loop: string;
  /** The list as JSON, so a change back to what is saved compares equal. */
  macros: string;
}

const macrosJson = (macros: readonly CueMacro[]): string =>
  JSON.stringify(macros.map(({ app, id, name }) => ({ app, id, name })));

function draftOf(cue: CueRecord): Draft {
  return {
    number: cue.number,
    name: cue.name,
    notes: cue.notes ?? '',
    mode: cue.mode,
    markEnabled: cue.markEnabled,
    restartEffects: cue.restartEffects ?? false,
    fade: formatSeconds(cue.timing.fadeSec),
    curve: cue.timing.curve ?? 'linear',
    trigger: cue.trigger.kind,
    wait: formatSeconds(triggerWait(cue.trigger) ?? 0),
    frame: cue.trigger.kind === 'timecode' ? cue.trigger.frame : '',
    link: cue.link?.cueId ?? '',
    loop: cue.link?.loopCount === undefined ? '' : String(cue.link.loopCount),
    macros: macrosJson(cue.macros ?? []),
  };
}

/** The fields the user changed and has not saved, and what each held when first touched. */
interface DraftEdits {
  values: Partial<Draft>;
  was: Partial<Draft>;
}

const NO_EDITS: DraftEdits = { values: {}, was: {} };

/** Fields that mean something only together: touching one stages its whole group. */
const FIELD_GROUPS: readonly (readonly (keyof Draft)[])[] = [
  ['trigger', 'wait', 'frame'],
  ['link', 'loop'],
];

const groupOf = (key: keyof Draft): readonly (keyof Draft)[] =>
  FIELD_GROUPS.find((group) => group.includes(key)) ?? [key];

/** Stage one typed field on top of the saved cue; back to the saved text unstages it. */
function editDraft(
  saved: Draft,
  edits: DraftEdits,
  key: keyof Draft,
  value: Draft[keyof Draft],
): DraftEdits {
  const values: Record<string, unknown> = { ...edits.values };
  const was: Record<string, unknown> = { ...edits.was };
  const group = groupOf(key);
  for (const field of group) {
    if (field in values) continue;
    values[field] = saved[field];
    was[field] = saved[field];
  }
  values[key] = value;
  if (group.every((field) => values[field] === saved[field])) {
    for (const field of group) {
      delete values[field];
      delete was[field];
    }
  }
  return { values, was };
}

/** How many staged fields (or groups) somebody else has changed since the user touched them. */
function draftConflicts(saved: Draft, edits: DraftEdits): number {
  const changed = (Object.keys(edits.values) as (keyof Draft)[]).filter(
    (key) => saved[key] !== edits.was[key] && saved[key] !== edits.values[key],
  );
  return new Set(changed.map((key) => groupOf(key))).size;
}

/** What is still staged after `written` was saved: fields typed in since stay. */
function withoutSavedEdits(edits: DraftEdits, written: DraftEdits): DraftEdits {
  const keep = (Object.keys(edits.values) as (keyof Draft)[]).filter(
    (key) => edits.values[key] !== written.values[key],
  );
  const pick = (from: Partial<Draft>) =>
    Object.fromEntries(keep.map((key) => [key, from[key]])) as Partial<Draft>;
  return { values: pick(edits.values), was: pick(edits.was) };
}

/** The loop count typed: empty means "once" (`undefined`); otherwise a whole number from 1. */
function parseLoop(text: string): number | undefined | null {
  const value = text.trim();
  if (value === '') return undefined;
  if (!/^\d{1,6}$/.test(value)) return null;
  const n = Number(value);
  return n >= 1 ? n : null;
}

interface Checked {
  number: string | null;
  fade: number | null;
  wait: number | null;
  frameProblem: ReturnType<typeof timecodeProblem>;
  loop: number | undefined | null;
}

function check(draft: Draft, timecode: CuelistTimecode | undefined): Checked {
  const checkRate = timecode?.rate;
  return {
    number: parseCueNumber(draft.number),
    fade: parseSeconds(draft.fade),
    wait: draft.trigger === 'follow' || draft.trigger === 'wait' ? parseSeconds(draft.wait) : 0,
    frameProblem:
      draft.trigger === 'timecode'
        ? draft.frame === ''
          ? { key: 'format', params: {} }
          : timecodeProblem(draft.frame, checkRate)
        : null,
    loop: draft.link === '' ? undefined : parseLoop(draft.loop),
  };
}

type UpdateInput = CommandRawInput<typeof cueUpdate>;

/** What differs between the saved cue (`base`) and the draft, as a `cue.update` input. */
function changesOf(base: Draft, draft: Draft, checked: Checked, cueId: string): UpdateInput | null {
  const input: Record<string, unknown> = { cueId };
  let any = false;
  const set = (key: string, value: unknown) => {
    input[key] = value;
    any = true;
  };
  if (draft.number !== base.number && checked.number !== null) set('number', checked.number);
  if (draft.name.trim() !== base.name.trim()) set('name', draft.name.trim());
  if (draft.notes !== base.notes) set('notes', draft.notes.trim() === '' ? null : draft.notes);
  if (draft.mode !== base.mode) set('mode', draft.mode);
  if (draft.markEnabled !== base.markEnabled) set('markEnabled', draft.markEnabled);
  if (draft.restartEffects !== base.restartEffects) set('restartEffects', draft.restartEffects);
  if (draft.macros !== base.macros) set('macros', JSON.parse(draft.macros));

  const timing: Record<string, unknown> = {};
  if (draft.fade !== base.fade && checked.fade !== null) timing['fadeSec'] = checked.fade;
  if (draft.curve !== base.curve) timing['curve'] = draft.curve === 'linear' ? null : draft.curve;
  if (Object.keys(timing).length > 0) set('timing', timing);

  const triggerChanged =
    draft.trigger !== base.trigger ||
    (draft.trigger !== 'go' &&
      draft.trigger !== 'timecode' &&
      draft.wait !== base.wait &&
      checked.wait !== null) ||
    (draft.trigger === 'timecode' && draft.frame !== base.frame);
  if (triggerChanged) {
    set(
      'trigger',
      draft.trigger === 'go'
        ? { kind: 'go' }
        : draft.trigger === 'timecode'
          ? { kind: 'timecode', frame: draft.frame }
          : { kind: draft.trigger, waitSec: checked.wait ?? 0 },
    );
  }

  if (draft.link !== base.link || draft.loop !== base.loop) {
    set(
      'link',
      draft.link === ''
        ? null
        : { cueId: draft.link, ...(checked.loop === undefined ? {} : { loopCount: checked.loop }) },
    );
  }
  return any ? (input as UpdateInput) : null;
}

export interface CueEditTarget {
  cuelistId: string;
  cueId: string;
}

export interface CueEditDialogProps {
  /** The cue to edit, or `null` when the dialog is closed. */
  target: CueEditTarget | null;
  /** Whether the cue may be changed (the `program.edit` permission and Show Lock off). */
  editable: boolean;
  onClose: () => void;
  /** Focus is about to leave the closed dialog; `preventDefault` to place it yourself. */
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * Edit a cue: every property in one dialog. General (number, name, notes, mode, move in black),
 * Timing (fade time and curve, trigger, wait, timecode, link and loop count), Contents (the
 * fixture values), Effects and Macros (what connected apps do when it starts). Every tab is staged: nothing changes the cue (or the stage) until
 * Apply or OK writes all of it as one `cue.update` (one undo step); Cancel throws it away, and
 * Esc or a click outside asks first. Only what the user touched is written, on top of the cue as
 * it is by then. Read only roles see it all but cannot change anything.
 */
export function CueEditDialog(props: CueEditDialogProps) {
  const { target } = props;
  return target ? <CueEditModal key={target.cueId} {...props} target={target} /> : null;
}

function CueEditModal(props: CueEditDialogProps & { target: CueEditTarget }) {
  const { target, editable, onClose, onCloseAutoFocus } = props;
  const { t } = useTranslation();
  const toast = useToast();
  const run = useProgramRun();
  const cuelist = useCuelist(target.cuelistId);
  const cue = cuelist.data?.cues.find((c) => c.id === target.cueId) ?? null;
  const [tab, setTab] = useState<Tab>('general');
  const [edits, setEdits] = useState<DraftEdits>(NO_EDITS);
  const [contents, setContents] = useState<StagedContents>(NO_STAGED_CONTENTS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tableProblem, setTableProblem] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);

  // The saved cue as it is now; the draft is the user's staged fields on top of it.
  const saved = useMemo(() => (cue ? draftOf(cue) : null), [cue]);
  const draft = useMemo(
    () => (saved ? { ...saved, ...edits.values } : null),
    [saved, edits.values],
  );
  const macros = useMemo(() => (draft ? (JSON.parse(draft.macros) as CueMacro[]) : []), [draft]);
  const timecode = cuelist.data?.timecode;
  const checked = useMemo(() => (draft ? check(draft, timecode) : null), [draft, timecode]);

  // The cue and its cuelist as they will be once saved: what Contents and Effects show.
  const mode = draft?.mode;
  const stagedCue = useMemo(
    () => (cue && mode ? { ...withStagedContents(cue, contents), mode } : null),
    [cue, contents, mode],
  );
  const stagedCues = useMemo(
    () =>
      stagedCue
        ? (cuelist.data?.cues ?? []).map((c) => (c.id === stagedCue.id ? stagedCue : c))
        : [],
    [cuelist.data, stagedCue],
  );

  const contentsInput = cue ? stagedContentsInput(cue, contents) : {};
  const fieldsStaged = Object.keys(edits.values).length > 0;
  const dirty = fieldsStaged || Object.keys(contentsInput).length > 0;
  const conflicts =
    cue && saved ? draftConflicts(saved, edits) + contentsConflicts(cue, contents) : 0;

  // The cue was deleted (by someone else, or undo) while the dialog was open.
  const gone = cuelist.data !== undefined && cue === null;
  const lost = useRef(false);
  if (cue) lost.current = dirty;
  useEffect(() => {
    if (!gone) return;
    if (lost.current) toast.push({ kind: 'warning', message: t('cueEdit.deleted') });
    onClose();
  }, [gone, onClose, toast, t]);

  const others = useMemo(
    () => (cuelist.data?.cues ?? []).filter((c) => c.id !== target.cueId),
    [cuelist.data, target.cueId],
  );
  const effectCount = useMemo(
    () => (stagedCue ? cueEffectRows(stagedCues, stagedCue.id).length : 0),
    [stagedCues, stagedCue],
  );

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    if (saved) setEdits((current) => editDraft(saved, current, key, value));
  };

  const valid =
    checked !== null &&
    checked.number !== null &&
    checked.fade !== null &&
    checked.wait !== null &&
    checked.frameProblem === null &&
    checked.loop !== null;

  /** Write everything staged as one command; resolves true when nothing is left to save. */
  const apply = async (): Promise<boolean> => {
    if (!editable || !saved || !draft || !checked || !valid) return false;
    if (!dirty) return true;
    const fields = changesOf(saved, draft, checked, target.cueId);
    const input: UpdateInput = { ...fields, ...contentsInput, cueId: target.cueId };
    const written = { edits, contents };
    setBusy(true);
    setError(null);
    try {
      if (Object.keys(input).length > 1) await run(cueUpdate, input);
      setEdits((current) => withoutSavedEdits(current, written.edits));
      setContents((current) => withoutSaved(current, written.contents));
      return true;
    } catch (e) {
      setError(errorMessage(t, e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const ok = async () => {
    if (await apply()) onClose();
  };

  /** Esc or a click outside: leave at once, unless there is something to throw away. */
  const requestClose = () => {
    if (dirty) setAsking(true);
    else onClose();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Enter in a one-line field is OK (a text area keeps its new lines, a button its click).
    if (
      event.key === 'Enter' &&
      event.target instanceof HTMLInputElement &&
      event.target.type !== 'checkbox' &&
      editable &&
      tab !== 'contents' &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      void ok();
    }
  };

  const review = reviewOf(cue);
  const pending = review?.status === 'pending' ? review : null;
  const title = t(cue?.name ? 'cueEdit.titleNamed' : 'cueEdit.title', {
    number: cue?.number ?? '',
    name: cue?.name ?? '',
  });
  const ro = !editable;
  // If editing stops being allowed with changes staged, they are shown and can only be dropped.
  const closeOnly = ro && !dirty;
  const rate = timecode?.rate;

  const tabBar = (
    <div role="tablist" aria-label={t('cueEdit.tabs')} className={styles.tabs}>
      {TABS.map((id) => (
        <button
          key={id}
          type="button"
          role="tab"
          id={`cue-edit-tab-${id}`}
          aria-selected={tab === id}
          aria-controls={`cue-edit-panel-${id}`}
          className={styles.tab}
          onClick={() => setTab(id)}
        >
          {t(`cueEdit.tab.${id}`)}
          {id === 'effects' && effectCount > 0 ? (
            <span className={styles.count}> {effectCount}</span>
          ) : null}
          {id === 'macros' && macros.length > 0 ? (
            <span className={styles.count}> {macros.length}</span>
          ) : null}
        </button>
      ))}
    </div>
  );

  let content;
  if (cuelist.isError) {
    content = (
      <div className={controls.errorBanner} role="alert">
        {t('errors.loadFailed')}
      </div>
    );
  } else if (!cue || !draft || !checked) {
    content = <p className={styles.note}>{t('common.loading')}</p>;
  } else if (tab === 'general') {
    content = (
      <>
        <div className={styles.formGrid}>
          <Field
            label={t('cueSheet.column.number')}
            hint={t('cueSheet.help.number')}
            error={checked.number === null ? t('cueSheet.numberInvalid') : undefined}
          >
            <input
              className={controls.input}
              value={draft.number}
              inputMode="decimal"
              maxLength={12}
              disabled={ro}
              autoFocus
              onChange={(event) => set('number', event.target.value)}
            />
          </Field>
          <Field label={t('cueSheet.column.name')} hint={t('cueSheet.help.name')}>
            <input
              className={controls.input}
              value={draft.name}
              maxLength={200}
              disabled={ro}
              onChange={(event) => set('name', event.target.value)}
            />
          </Field>
          <Field label={t('cueSheet.column.mode')} hint={t('cueSheet.help.mode')}>
            <select
              className={controls.select}
              value={draft.mode}
              disabled={ro}
              onChange={(event) => set('mode', event.target.value as Draft['mode'])}
            >
              <option value="blocked">{t('cueSheet.mode.blocked')}</option>
              <option value="tracking">{t('cueSheet.mode.tracking')}</option>
            </select>
          </Field>
          <div className={styles.markField}>
            <label className={controls.checkbox}>
              <input
                type="checkbox"
                checked={draft.markEnabled}
                disabled={ro}
                onChange={(event) => set('markEnabled', event.target.checked)}
              />
              {t('cueEdit.mark')}
            </label>
            <span className={controls.hint}>{t('cueSheet.help.mark')}</span>
          </div>
          <div className={styles.markField}>
            <label className={controls.checkbox}>
              <input
                type="checkbox"
                checked={draft.restartEffects}
                disabled={ro}
                onChange={(event) => set('restartEffects', event.target.checked)}
              />
              {t('cueEdit.restartEffects')}
            </label>
            <span className={controls.hint}>{t('cueEdit.restartEffectsHint')}</span>
          </div>
        </div>
        <Field label={t('cueSheet.column.notes')} hint={t('cueSheet.help.notes')}>
          <textarea
            className={`${controls.input} ${styles.notes}`}
            value={draft.notes}
            rows={4}
            maxLength={5000}
            disabled={ro}
            onChange={(event) => set('notes', event.target.value)}
          />
        </Field>
        {cue.externalRef ? (
          <p className={styles.note}>
            {t('cueEdit.externalRef', {
              plan: cue.externalRef.planId,
              item: cue.externalRef.itemId,
            })}
          </p>
        ) : null}
        {pending ? (
          <p className={styles.note}>
            {t(pending.previous ? 'aiReview.bannerChanged' : 'aiReview.bannerNew', {
              name: pending.by.displayName,
              time: formatDateTime(pending.at),
            })}
          </p>
        ) : null}
      </>
    );
  } else if (tab === 'timing') {
    content = (
      <>
        <div className={styles.formGrid}>
          <Field
            label={t('cueEdit.fade')}
            hint={t('cueSheet.help.fade')}
            error={checked.fade === null ? t('cueSheet.timeInvalid') : undefined}
          >
            <input
              className={controls.input}
              value={draft.fade}
              inputMode="decimal"
              maxLength={8}
              disabled={ro}
              onChange={(event) => set('fade', event.target.value)}
            />
          </Field>
          <Field label={t('cueEdit.curve')} hint={t('cueEdit.curveHint')}>
            <select
              className={controls.select}
              value={draft.curve}
              disabled={ro}
              onChange={(event) => set('curve', event.target.value as Curve)}
            >
              <option value="linear">{t('cueEdit.curveOption.linear')}</option>
              <option value="ease">{t('cueEdit.curveOption.ease')}</option>
              <option value="snap">{t('cueEdit.curveOption.snap')}</option>
            </select>
          </Field>
          <Field label={t('cueSheet.column.trigger')} hint={t('cueSheet.help.trigger')}>
            <select
              className={controls.select}
              value={draft.trigger}
              disabled={ro}
              onChange={(event) => set('trigger', event.target.value as TriggerKind)}
            >
              <option value="go">{t('cueSheet.trigger.go')}</option>
              <option value="follow">{t('cueSheet.trigger.follow')}</option>
              <option value="wait">{t('cueSheet.trigger.wait')}</option>
              <option value="timecode">{t('cueSheet.trigger.timecode')}</option>
            </select>
          </Field>
          {draft.trigger === 'follow' || draft.trigger === 'wait' ? (
            <Field
              label={t('cueEdit.waitSeconds')}
              hint={t('cueSheet.help.wait')}
              error={checked.wait === null ? t('cueSheet.timeInvalid') : undefined}
            >
              <input
                className={controls.input}
                value={draft.wait}
                inputMode="decimal"
                maxLength={8}
                disabled={ro}
                onChange={(event) => set('wait', event.target.value)}
              />
            </Field>
          ) : null}
          {draft.trigger === 'timecode' ? (
            <Field
              label={t('timecode.trigger.frame')}
              hint={t('cueSheet.help.timecode')}
              error={
                checked.frameProblem && draft.frame !== ''
                  ? t(`timecode.error.${checked.frameProblem.key}`, checked.frameProblem.params)
                  : undefined
              }
            >
              <TimecodeInput
                value={draft.frame}
                onValueChange={(value) => set('frame', value)}
                rate={rate}
                disabled={ro}
              />
            </Field>
          ) : null}
          <Field label={t('cueSheet.column.link')} hint={t('cueSheet.help.link')}>
            <select
              className={controls.select}
              value={draft.link}
              disabled={ro}
              onChange={(event) => set('link', event.target.value)}
            >
              <option value="">{t('cueSheet.noLink')}</option>
              {others.map((other) => (
                <option key={other.id} value={other.id}>
                  {other.number}
                  {other.name ? ` ${other.name}` : ''}
                </option>
              ))}
            </select>
          </Field>
          {draft.link !== '' ? (
            <Field
              label={t('cueEdit.loopCount')}
              hint={t('cueEdit.loopHint')}
              error={checked.loop === null ? t('cueEdit.loopInvalid') : undefined}
            >
              <input
                className={controls.input}
                value={draft.loop}
                inputMode="numeric"
                maxLength={6}
                disabled={ro}
                onChange={(event) => set('loop', event.target.value)}
              />
            </Field>
          ) : null}
        </div>
        {draft.trigger === 'timecode' && !timecode?.enabled ? (
          <p className={tcStyles.warning} role="status">
            {timecode ? t('timecode.trigger.disabled') : t('timecode.trigger.notSetUp')}
          </p>
        ) : null}
      </>
    );
  } else if (tab === 'contents') {
    content = (
      <>
        <p className={styles.note}>{t(ro ? 'cueEdit.contentsReadOnly' : 'cueEdit.stagedNote')}</p>
        <div className={styles.contents}>
          <CueValuesEditor
            cuelistId={target.cuelistId}
            cueId={target.cueId}
            canEdit={editable}
            staged={{
              cue: stagedCue ?? cue,
              onValues: (patch) => setContents((current) => stageValues(cue, current, patch)),
            }}
            problem={tableProblem}
            onProblem={setTableProblem}
          />
        </div>
      </>
    );
  } else if (tab === 'macros') {
    content = (
      <CueMacros
        macros={macros}
        canEdit={editable}
        onDirect={cuelist.data?.macrosOnDirect ?? false}
        onChange={(next) => set('macros', macrosJson(next))}
      />
    );
  } else if (stagedCue) {
    content = (
      <>
        <p className={styles.note}>{t(ro ? 'cueEdit.contentsReadOnly' : 'cueEdit.stagedNote')}</p>
        {effectCount === 0 ? (
          <p className={styles.empty}>{t('cueEdit.noEffects')}</p>
        ) : (
          <CueEffects
            cue={stagedCue}
            cues={stagedCues}
            canEdit={editable}
            onChange={(change) => setContents((current) => stageEffects(cue, current, change))}
          />
        )}
      </>
    );
  }

  return (
    <Modal
      wide
      open
      {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})}
      onOpenChange={(open) => {
        if (!open) requestClose();
      }}
      // Esc in a cell of the values table only ends that edit.
      onEscapeKeyDown={(event) => {
        if (event.target instanceof Element && event.target.closest('[data-cell-editor]')) {
          event.preventDefault();
        }
      }}
      title={title}
      description={ro ? t('cueEdit.readOnly') : t('cueEdit.description')}
      footer={
        closeOnly ? (
          <Button size="touch" variant="primary" onClick={onClose}>
            {t('common.close')}
          </Button>
        ) : (
          <>
            {dirty ? (
              <span className={styles.unsaved} data-testid="cue-edit-unsaved">
                {t('cueEdit.unsaved')}
              </span>
            ) : null}
            <Button size="touch" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button
              size="touch"
              disabled={ro || busy || !valid || !dirty}
              onClick={() => void apply()}
            >
              {t('cueEdit.apply')}
            </Button>
            <Button
              size="touch"
              variant="primary"
              disabled={ro || busy || !valid}
              onClick={() => void ok()}
            >
              {t('cueEdit.ok')}
            </Button>
          </>
        )
      }
    >
      <div className={styles.root} onKeyDown={onKeyDown} data-testid="cue-edit-dialog">
        {tabBar}
        <div
          role="tabpanel"
          id={`cue-edit-panel-${tab}`}
          aria-labelledby={`cue-edit-tab-${tab}`}
          className={styles.panel}
        >
          {content}
        </div>
        {conflicts > 0 && !busy ? (
          <p className={tcStyles.warning} role="status" data-testid="cue-edit-conflict">
            {t('cueEdit.conflict', { count: conflicts })}
          </p>
        ) : null}
        {ro && dirty ? (
          <p className={tcStyles.warning} role="status">
            {t('cueEdit.cannotSave')}
          </p>
        ) : null}
        {error ? (
          <div className={controls.errorBanner} role="alert">
            {error}
          </div>
        ) : null}
      </div>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={t('cueEdit.discardTitle')}
        message={t('cueEdit.discardMessage')}
        confirmLabel={t('cueEdit.discard')}
        danger
        onConfirm={onClose}
      />
    </Modal>
  );
}
