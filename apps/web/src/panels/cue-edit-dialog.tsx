import { cueUpdate } from '@beacon/core';
import type { CommandRawInput, CueRecord, CueTrigger, CuelistTimecode } from '@beacon/core';
import { useEffect, useMemo, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { cueUpdateEffects } from '../api/effects-contract.js';
import { useCuelist, useProgramRun } from '../api/program.js';
import { reviewOf } from '../api/review-model.js';
import { formatDateTime } from '../i18n/format.js';
import { formatSeconds, parseCueNumber, parseSeconds, triggerWait } from '../lib/cue-format.js';
import { errorMessage } from '../lib/errors.js';
import { cueEffectRows } from '../lib/fx-resolve.js';
import { timecodeProblem } from '../lib/timecode.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Modal } from '../ui/dialog.js';
import { Field } from '../ui/field.js';
import { CueEffects } from './cue-effects.js';
import { CueValuesEditor } from './cue-values-editor.js';
import styles from './cue-edit-dialog.module.css';
import { TimecodeInput } from './timecode-input.js';
import tcStyles from './timecode.module.css';

type Tab = 'general' | 'timing' | 'contents' | 'effects';
const TABS: readonly Tab[] = ['general', 'timing', 'contents', 'effects'];

type TriggerKind = CueTrigger['kind'];
type Curve = 'linear' | 'ease' | 'snap';

/** The cue properties the dialog stages; Apply / OK write what changed in one `cue.update`. */
interface Draft {
  number: string;
  name: string;
  notes: string;
  mode: 'blocked' | 'tracking';
  markEnabled: boolean;
  fade: string;
  curve: Curve;
  trigger: TriggerKind;
  wait: string;
  frame: string;
  link: string;
  loop: string;
}

function draftOf(cue: CueRecord): Draft {
  return {
    number: cue.number,
    name: cue.name,
    notes: cue.notes ?? '',
    mode: cue.mode,
    markEnabled: cue.markEnabled,
    fade: formatSeconds(cue.timing.fadeSec),
    curve: cue.timing.curve ?? 'linear',
    trigger: cue.trigger.kind,
    wait: formatSeconds(triggerWait(cue.trigger) ?? 0),
    frame: cue.trigger.kind === 'timecode' ? cue.trigger.frame : '',
    link: cue.link?.cueId ?? '',
    loop: cue.link?.loopCount === undefined ? '' : String(cue.link.loopCount),
  };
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

/** What differs between the cue as opened (`base`) and the draft, as a `cue.update` input. */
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
 * fixture values) and Effects. General and Timing are staged: Apply or OK writes what changed in
 * one `cue.update` (one undo step) and Cancel throws it away. Contents and Effects edit the cue
 * as you go, like the Cue Editor panel, and each change is undoable. Read only roles see it all
 * but cannot change anything.
 */
export function CueEditDialog(props: CueEditDialogProps) {
  const { target } = props;
  return target ? <CueEditModal key={target.cueId} {...props} target={target} /> : null;
}

function CueEditModal(props: CueEditDialogProps & { target: CueEditTarget }) {
  const { target, editable, onClose, onCloseAutoFocus } = props;
  const { t } = useTranslation();
  const run = useProgramRun();
  const cuelist = useCuelist(target.cuelistId);
  const cue = cuelist.data?.cues.find((c) => c.id === target.cueId) ?? null;
  const [tab, setTab] = useState<Tab>('general');
  const [base, setBase] = useState<Draft | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [liveProblem, setLiveProblem] = useState<string | null>(null);

  // The draft starts from the cue as it is when the dialog opens; later changes to the cue
  // (the Contents tab, other users) do not overwrite what is being typed.
  useEffect(() => {
    if (cue && base === null) {
      const start = draftOf(cue);
      setBase(start);
      setDraft(start);
    }
  }, [cue, base]);

  // The cue was deleted (by someone else, or undo) while the dialog was open.
  const gone = cuelist.data !== undefined && cue === null;
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);

  const timecode = cuelist.data?.timecode;
  const checked = useMemo(() => (draft ? check(draft, timecode) : null), [draft, timecode]);
  const others = useMemo(
    () => (cuelist.data?.cues ?? []).filter((c) => c.id !== target.cueId),
    [cuelist.data, target.cueId],
  );
  const effectCount = useMemo(
    () => (cuelist.data && cue ? cueEffectRows(cuelist.data.cues, cue.id).length : 0),
    [cuelist.data, cue],
  );

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((current) => (current ? { ...current, [key]: value } : current));

  const valid =
    checked !== null &&
    checked.number !== null &&
    checked.fade !== null &&
    checked.wait !== null &&
    checked.frameProblem === null &&
    checked.loop !== null;
  const changes =
    base && draft && checked && valid ? changesOf(base, draft, checked, target.cueId) : null;

  /** Write the staged changes; resolves true when there is nothing left to apply. */
  const apply = async (): Promise<boolean> => {
    if (!editable || !draft || !checked || !valid) return false;
    if (!changes) return true;
    setBusy(true);
    setError(null);
    try {
      await run(cueUpdate, changes);
      const normalized: Draft = {
        ...draft,
        number: checked.number ?? draft.number,
        name: draft.name.trim(),
      };
      setBase(normalized);
      setDraft(normalized);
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
        <p className={styles.note}>{t(ro ? 'cueEdit.contentsReadOnly' : 'cueEdit.liveNote')}</p>
        <div className={styles.contents}>
          <CueValuesEditor
            cuelistId={target.cuelistId}
            cueId={target.cueId}
            canEdit={editable}
            showEffects={false}
            problem={liveProblem}
            onProblem={setLiveProblem}
          />
        </div>
      </>
    );
  } else if (cuelist.data) {
    content = (
      <>
        <p className={styles.note}>{t(ro ? 'cueEdit.contentsReadOnly' : 'cueEdit.liveNote')}</p>
        {liveProblem ? (
          <div className={controls.errorBanner} role="alert">
            {liveProblem}
          </div>
        ) : null}
        {effectCount === 0 ? (
          <p className={styles.empty}>{t('cueEdit.noEffects')}</p>
        ) : (
          <CueEffects
            cue={cue}
            cues={cuelist.data.cues}
            canEdit={editable}
            onChange={(input) => {
              setLiveProblem(null);
              run(cueUpdateEffects, { cueId: cue.id, ...input }).catch((e: unknown) =>
                setLiveProblem(errorMessage(t, e)),
              );
            }}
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
        if (!open) onClose();
      }}
      title={title}
      description={ro ? t('cueEdit.readOnly') : t('cueEdit.description')}
      footer={
        ro ? (
          <Button size="touch" variant="primary" onClick={onClose}>
            {t('common.close')}
          </Button>
        ) : (
          <>
            <Button size="touch" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button size="touch" disabled={busy || !valid || !changes} onClick={() => void apply()}>
              {t('cueEdit.apply')}
            </Button>
            <Button
              size="touch"
              variant="primary"
              disabled={busy || !valid}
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
        {error ? (
          <div className={controls.errorBanner} role="alert">
            {error}
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
