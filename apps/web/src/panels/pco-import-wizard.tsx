import { pcoImportPlan } from '@beacon/core';
import type { PcoImportSummary, PcoNotesMode, PcoPlanItem, PcoPlanSummary } from '@beacon/core';
import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { usePcoPlanItems, usePcoPlans, usePcoServiceTypes } from '../api/pco.js';
import { useCuelists, useProgramRun } from '../api/program.js';
import { formatDate, formatDateTime } from '../i18n/format.js';
import { formatLength, noteCategories, previewPlan } from '../lib/pco-mapping.js';
import { cueFocus } from '../state/cue-focus.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Modal } from '../ui/dialog.js';
import { Field } from '../ui/field.js';
import { ItemIcon, MediaIcon, SectionIcon, SongIcon } from '../ui/m8-icons.js';
import { useOpenPanel } from './open-panel.js';
import { PcoErrorNotice } from './pco-error.js';
import styles from './pco-import.module.css';

type Step = 'plan' | 'options' | 'target' | 'done';
const STEPS: readonly Exclude<Step, 'done'>[] = ['plan', 'options', 'target'];

type CueMode = 'blocked' | 'tracking';

interface Options {
  includeHeaders: boolean;
  includePrePost: boolean;
  notes: PcoNotesMode;
  /** The note categories to keep; none checked = all of them. */
  categories: string[];
  songKey: boolean;
  start: string;
  step: string;
  mode: CueMode;
}

/**
 * Blocked is the default (as everywhere else in Beacon, and what the server uses when the
 * import names no mode): every imported cue is a complete look of its own. An empty blocked cue
 * takes the stage to an empty look on GO, so programmers can switch the whole import to
 * tracking here (the previous look stays on stage until a cue is programmed), or any cue later
 * in the Cue Sheet.
 */
export const DEFAULT_OPTIONS: Options = {
  includeHeaders: true,
  includePrePost: true,
  notes: 'both',
  categories: [],
  songKey: false,
  start: '1',
  step: '1',
  mode: 'blocked',
};

/** A cue number step or start: positive, at most two decimals. */
export function parseNumbering(text: string): number | null {
  const value = text.trim().replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(value)) return null;
  const n = Number(value);
  return n >= 0.01 && n <= 999_999 ? n : null;
}

const TYPE_ICONS = {
  song: SongIcon,
  header: SectionIcon,
  media: MediaIcon,
  item: ItemIcon,
} as const;

function planDate(plan: PcoPlanSummary): string {
  if (plan.datesText) return plan.datesText;
  return plan.date ? formatDate(plan.date) : '';
}

export interface PcoImportWizardProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Start with "add to this cuelist" chosen (the Cue Sheet's empty cuelist). */
  initialCuelistId?: string | null;
}

/**
 * "Import from Planning Center" (SPEC §12.2): pick a service type and an upcoming plan, see what
 * its items would become with the options, choose a new or an existing cuelist, import, and
 * open the result in the Cue Sheet. The import is one undoable step on the server.
 */
export function PcoImportWizard(props: PcoImportWizardProps) {
  const { open, onOpenChange, initialCuelistId = null } = props;
  const { t } = useTranslation();
  const run = useProgramRun();
  const openPanel = useOpenPanel();
  const cuelists = useCuelists();

  const [step, setStep] = useState<Step>('plan');
  const [serviceTypeId, setServiceTypeId] = useState<string | null>(null);
  const [future, setFuture] = useState(true);
  const [planId, setPlanId] = useState<string | null>(null);
  const [options, setOptions] = useState<Options>(DEFAULT_OPTIONS);
  const [targetKind, setTargetKind] = useState<'new' | 'existing'>('new');
  const [newName, setNewName] = useState('');
  const [existingId, setExistingId] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const [summary, setSummary] = useState<PcoImportSummary | null>(null);

  useEffect(() => {
    if (!open) return;
    setStep('plan');
    setServiceTypeId(null);
    setFuture(true);
    setPlanId(null);
    setOptions(DEFAULT_OPTIONS);
    setTargetKind(initialCuelistId ? 'existing' : 'new');
    setNewName('');
    setExistingId(initialCuelistId ?? '');
    setBusy(false);
    setFailure(null);
    setSummary(null);
  }, [open, initialCuelistId]);

  const serviceTypes = usePcoServiceTypes(open);
  const types = serviceTypes.data;
  // One service type (the usual church): no need to ask.
  useEffect(() => {
    if (open && serviceTypeId === null && types && types.length >= 1) {
      setServiceTypeId(types[0]?.id ?? null);
    }
  }, [open, serviceTypeId, types]);

  const plans = usePcoPlans(open ? serviceTypeId : null, future);
  const plan = plans.data?.find((p) => p.id === planId) ?? null;
  const items = usePcoPlanItems(
    open && step !== 'plan' ? serviceTypeId : null,
    open && step !== 'plan' ? planId : null,
  );

  const numbering = {
    start: parseNumbering(options.start),
    step: parseNumbering(options.step),
  };
  const numberingOk = numbering.start !== null && numbering.step !== null;
  const preview = useMemo(
    () =>
      items.data
        ? previewPlan(
            items.data,
            {
              includeHeaders: options.includeHeaders,
              includePrePost: options.includePrePost,
              notes: options.notes,
              songKey: options.songKey,
              ...(options.categories.length > 0 ? { noteCategories: options.categories } : {}),
            },
            { start: numbering.start ?? 1, step: numbering.step ?? 1 },
          )
        : null,
    [items.data, options, numbering.start, numbering.step],
  );
  const categories = useMemo(() => noteCategories(items.data ?? []), [items.data]);

  const set = <K extends keyof Options>(key: K, value: Options[K]) =>
    setOptions((current) => ({ ...current, [key]: value }));

  const defaultName = plan ? plan.title || planDate(plan) || t('pco.wizard.defaultName') : '';
  const effectiveName = newName.trim() === '' ? defaultName : newName.trim();
  const existing = (cuelists.data ?? []).find((c) => c.id === existingId) ?? null;
  const alreadyHasPlan = existing?.externalRef?.planId === planId;
  const linkedElsewhere = existing?.externalRef !== undefined && !alreadyHasPlan;

  const targetOk =
    targetKind === 'new' ? effectiveName !== '' : existing !== null && !alreadyHasPlan;
  const cueCount = preview?.cues.length ?? 0;

  const doImport = async () => {
    if (!serviceTypeId || !planId || !targetOk || !numberingOk) return;
    setBusy(true);
    setFailure(null);
    try {
      const result = await run(pcoImportPlan, {
        serviceTypeId,
        planId,
        target:
          targetKind === 'new'
            ? { newCuelist: { name: effectiveName } }
            : { cuelistId: existingId },
        options: {
          includeHeaders: options.includeHeaders,
          includePrePost: options.includePrePost,
          notes: options.notes,
          ...(options.categories.length > 0 ? { noteCategories: options.categories } : {}),
          songKey: options.songKey,
          numbering: { start: numbering.start ?? 1, step: numbering.step ?? 1 },
          cueTemplate: { mode: options.mode },
        },
      });
      cueFocus.focusCuelist(result.cuelist.id);
      setSummary(result);
      setStep('done');
    } catch (error) {
      setFailure(error);
    } finally {
      setBusy(false);
    }
  };

  const close = () => onOpenChange(false);
  const openInCueSheet = () => {
    if (summary) cueFocus.focusCuelist(summary.cuelist.id);
    openPanel('cuelistTabs');
    close();
  };

  // ---- steps ------------------------------------------------------------------------------

  let body: ReactNode;
  if (step === 'plan') {
    body = (
      <PlanStep
        serviceTypes={types}
        serviceTypesState={serviceTypes}
        serviceTypeId={serviceTypeId}
        onServiceType={(id) => {
          setServiceTypeId(id);
          setPlanId(null);
        }}
        future={future}
        onFuture={(value) => {
          setFuture(value);
          setPlanId(null);
        }}
        plansState={plans}
        planId={planId}
        onPlan={setPlanId}
        onBeforeOpenSettings={close}
      />
    );
  } else if (step === 'options') {
    body = (
      <OptionsStep
        itemsState={items}
        options={options}
        set={set}
        categories={categories}
        items={items.data ?? []}
        preview={preview}
        numberingOk={numbering}
        onBeforeOpenSettings={close}
      />
    );
  } else if (step === 'target') {
    body = (
      <div className={styles.step}>
        <div role="radiogroup" aria-label={t('pco.wizard.target.label')} className={styles.targets}>
          <label className={controls.checkbox}>
            <input
              type="radio"
              name="pco-target"
              checked={targetKind === 'new'}
              onChange={() => setTargetKind('new')}
            />
            {t('pco.wizard.target.new')}
          </label>
          {targetKind === 'new' ? (
            <Field label={t('pco.wizard.target.name')} hint={t('pco.wizard.target.nameHint')}>
              <input
                className={controls.input}
                value={newName}
                placeholder={defaultName}
                maxLength={200}
                onChange={(event) => setNewName(event.target.value)}
              />
            </Field>
          ) : null}
          <label className={controls.checkbox}>
            <input
              type="radio"
              name="pco-target"
              checked={targetKind === 'existing'}
              disabled={(cuelists.data ?? []).length === 0}
              onChange={() => setTargetKind('existing')}
            />
            {t('pco.wizard.target.existing')}
          </label>
          {targetKind === 'existing' ? (
            <>
              <Field label={t('pco.wizard.target.pick')}>
                <select
                  className={controls.select}
                  value={existingId}
                  onChange={(event) => setExistingId(event.target.value)}
                >
                  <option value="">{t('pco.wizard.target.choose')}</option>
                  {(cuelists.data ?? []).map((list) => (
                    <option key={list.id} value={list.id}>
                      {list.number} {list.name} ({t('cuelists.cueCount', { count: list.cueCount })})
                    </option>
                  ))}
                </select>
              </Field>
              {alreadyHasPlan ? (
                <p className={styles.warning} role="status">
                  {t('pco.wizard.target.alreadyHasPlan')}
                </p>
              ) : linkedElsewhere ? (
                <p className={styles.warning} role="status">
                  {t('pco.wizard.target.linkedElsewhere')}
                </p>
              ) : existing && existing.cueCount > 0 ? (
                <p className={styles.note}>{t('pco.wizard.target.appendNote')}</p>
              ) : null}
            </>
          ) : null}
        </div>
        <p className={styles.note} data-testid="pco-import-count">
          {t('pco.wizard.target.willCreate', { count: cueCount })}
        </p>
        {failure ? <PcoErrorNotice error={failure} onBeforeOpenSettings={close} /> : null}
      </div>
    );
  } else {
    body = summary ? <DoneStep summary={summary} /> : null;
  }

  const stepIndex = STEPS.indexOf(step as Exclude<Step, 'done'>);

  const next = () => {
    if (step === 'plan') setStep('options');
    else if (step === 'options') setStep('target');
  };
  const back = () => {
    setFailure(null);
    if (step === 'options') setStep('plan');
    else if (step === 'target') setStep('options');
  };

  const canNext =
    step === 'plan'
      ? planId !== null
      : step === 'options'
        ? numberingOk && cueCount > 0 && items.isSuccess
        : false;

  const footer =
    step === 'done' ? (
      <>
        <Button size="touch" onClick={close}>
          {t('common.done')}
        </Button>
        <Button size="touch" variant="primary" onClick={openInCueSheet}>
          {t('pco.wizard.done.open')}
        </Button>
      </>
    ) : (
      <>
        <Button size="touch" onClick={close}>
          {t('common.cancel')}
        </Button>
        {step !== 'plan' ? (
          <Button size="touch" disabled={busy} onClick={back}>
            {t('pco.wizard.back')}
          </Button>
        ) : null}
        {step === 'target' ? (
          <Button
            size="touch"
            variant="primary"
            disabled={busy || !targetOk || !numberingOk || cueCount === 0}
            onClick={() => void doImport()}
          >
            {busy ? t('pco.wizard.importing') : t('pco.wizard.import', { count: cueCount })}
          </Button>
        ) : (
          <Button size="touch" variant="primary" disabled={!canNext} onClick={next}>
            {t('pco.wizard.next')}
          </Button>
        )}
      </>
    );

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t('pco.wizard.title')}
      wide
      footer={footer}
    >
      {step !== 'done' ? (
        <ol className={styles.steps} aria-label={t('pco.wizard.stepsLabel')}>
          {STEPS.map((s, i) => (
            <li
              key={s}
              className={styles.stepItem}
              data-state={i < stepIndex ? 'done' : i === stepIndex ? 'current' : 'todo'}
              aria-current={i === stepIndex ? 'step' : undefined}
            >
              <span className={styles.stepNumber}>{i + 1}</span>
              {t(`pco.wizard.step.${s}`)}
            </li>
          ))}
        </ol>
      ) : null}
      {body}
    </Modal>
  );
}

// ---- step 1: service type and plan --------------------------------------------------------

function PlanStep(props: {
  serviceTypes: readonly { id: string; name: string; frequency: string | null }[] | undefined;
  serviceTypesState: { isError: boolean; isPending: boolean; error: unknown };
  serviceTypeId: string | null;
  onServiceType: (id: string) => void;
  future: boolean;
  onFuture: (future: boolean) => void;
  plansState: {
    data: readonly PcoPlanSummary[] | undefined;
    isError: boolean;
    isPending: boolean;
    error: unknown;
    isFetching: boolean;
  };
  planId: string | null;
  onPlan: (id: string) => void;
  onBeforeOpenSettings: () => void;
}) {
  const { t } = useTranslation();
  const { serviceTypes, serviceTypesState, plansState } = props;

  if (serviceTypesState.isError) {
    return (
      <PcoErrorNotice
        error={serviceTypesState.error}
        onBeforeOpenSettings={props.onBeforeOpenSettings}
      />
    );
  }
  if (serviceTypesState.isPending || !serviceTypes) {
    return <p className={styles.note}>{t('pco.wizard.loadingTypes')}</p>;
  }
  if (serviceTypes.length === 0) {
    return <p className={styles.note}>{t('pco.wizard.noTypes')}</p>;
  }

  return (
    <div className={styles.step}>
      <div className={styles.row}>
        {serviceTypes.length > 1 ? (
          <Field label={t('pco.wizard.serviceType')} className={styles.grow}>
            <select
              className={controls.select}
              value={props.serviceTypeId ?? ''}
              onChange={(event) => props.onServiceType(event.target.value)}
            >
              {serviceTypes.map((type) => (
                <option key={type.id} value={type.id}>
                  {type.name}
                  {type.frequency ? ` (${type.frequency})` : ''}
                </option>
              ))}
            </select>
          </Field>
        ) : (
          <p className={styles.singleType}>
            <span className={styles.label}>{t('pco.wizard.serviceType')}</span>
            <strong>{serviceTypes[0]?.name}</strong>
          </p>
        )}
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={!props.future}
            onChange={(event) => props.onFuture(!event.target.checked)}
          />
          {t('pco.wizard.pastPlans')}
        </label>
      </div>

      {plansState.isError ? (
        <PcoErrorNotice
          error={plansState.error}
          onBeforeOpenSettings={props.onBeforeOpenSettings}
        />
      ) : plansState.isPending ? (
        <p className={styles.note}>{t('pco.wizard.loadingPlans')}</p>
      ) : (plansState.data ?? []).length === 0 ? (
        <p className={styles.note}>
          {props.future ? t('pco.wizard.noUpcoming') : t('pco.wizard.noPlans')}
        </p>
      ) : (
        <div role="radiogroup" aria-label={t('pco.wizard.plansLabel')} className={styles.plans}>
          {(plansState.data ?? []).map((plan) => (
            <button
              key={plan.id}
              type="button"
              role="radio"
              aria-checked={plan.id === props.planId}
              className={styles.plan}
              data-plan={plan.id}
              onClick={() => props.onPlan(plan.id)}
            >
              <span className={styles.planDate}>{planDate(plan) || '—'}</span>
              <span className={styles.planTitle}>{plan.title || t('pco.wizard.untitled')}</span>
              <span className={styles.planSeries}>{plan.seriesTitle ?? ''}</span>
              <span className={styles.planMeta}>
                {t('pco.wizard.itemCount', { count: plan.itemsCount })}
                {plan.totalLengthSec > 0 ? ` · ${formatLength(plan.totalLengthSec)}` : ''}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ---- step 2: options and preview ----------------------------------------------------------

function OptionsStep(props: {
  itemsState: { isError: boolean; isPending: boolean; error: unknown };
  options: Options;
  set: <K extends keyof Options>(key: K, value: Options[K]) => void;
  categories: string[];
  items: readonly PcoPlanItem[];
  preview: ReturnType<typeof previewPlan> | null;
  numberingOk: { start: number | null; step: number | null };
  onBeforeOpenSettings: () => void;
}) {
  const { t } = useTranslation();
  const { options, set, preview } = props;

  if (props.itemsState.isError) {
    return (
      <PcoErrorNotice
        error={props.itemsState.error}
        onBeforeOpenSettings={props.onBeforeOpenSettings}
      />
    );
  }
  if (props.itemsState.isPending || !preview) {
    return <p className={styles.note}>{t('pco.wizard.loadingItems')}</p>;
  }
  const hasPrePost = props.items.some((item) => item.servicePosition !== 'during');
  const hasHeaders = props.items.some((item) => item.type === 'header');
  const hasSongKeys = props.items.some((item) => item.type === 'song' && item.songKey);
  const usesNotes = options.notes === 'notes' || options.notes === 'both';

  const toggleCategory = (category: string, on: boolean) =>
    set(
      'categories',
      on ? [...options.categories, category] : options.categories.filter((c) => c !== category),
    );

  return (
    <div className={styles.optionsLayout}>
      <div className={styles.options} role="group" aria-label={t('pco.wizard.options.label')}>
        {hasHeaders ? (
          <label className={controls.checkbox}>
            <input
              type="checkbox"
              checked={options.includeHeaders}
              onChange={(event) => set('includeHeaders', event.target.checked)}
            />
            {t('pco.wizard.options.headers')}
          </label>
        ) : null}
        {hasPrePost ? (
          <label className={controls.checkbox}>
            <input
              type="checkbox"
              checked={options.includePrePost}
              onChange={(event) => set('includePrePost', event.target.checked)}
            />
            {t('pco.wizard.options.prePost')}
          </label>
        ) : null}
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={options.songKey}
            disabled={!hasSongKeys}
            onChange={(event) => set('songKey', event.target.checked)}
          />
          {t('pco.wizard.options.songKey')}
        </label>

        <Field label={t('pco.wizard.options.notes')}>
          <select
            className={controls.select}
            value={options.notes}
            onChange={(event) => set('notes', event.target.value as PcoNotesMode)}
          >
            <option value="both">{t('pco.wizard.options.notesBoth')}</option>
            <option value="description">{t('pco.wizard.options.notesDescription')}</option>
            <option value="notes">{t('pco.wizard.options.notesNotes')}</option>
            <option value="none">{t('pco.wizard.options.notesNone')}</option>
          </select>
        </Field>
        {usesNotes && props.categories.length > 0 ? (
          <fieldset className={styles.categories}>
            <legend>{t('pco.wizard.options.categories')}</legend>
            <p className={styles.note}>{t('pco.wizard.options.categoriesHint')}</p>
            {props.categories.map((category) => (
              <label key={category} className={controls.checkbox}>
                <input
                  type="checkbox"
                  checked={options.categories.includes(category)}
                  onChange={(event) => toggleCategory(category, event.target.checked)}
                />
                {category}
              </label>
            ))}
          </fieldset>
        ) : null}

        <div className={styles.numbering}>
          <Field
            label={t('pco.wizard.options.start')}
            error={
              props.numberingOk.start === null ? t('pco.wizard.options.numberInvalid') : undefined
            }
          >
            <input
              className={controls.input}
              value={options.start}
              inputMode="decimal"
              onChange={(event) => set('start', event.target.value)}
            />
          </Field>
          <Field
            label={t('pco.wizard.options.step')}
            error={
              props.numberingOk.step === null ? t('pco.wizard.options.numberInvalid') : undefined
            }
          >
            <input
              className={controls.input}
              value={options.step}
              inputMode="decimal"
              onChange={(event) => set('step', event.target.value)}
            />
          </Field>
        </div>
        <p className={styles.note}>{t('pco.wizard.options.numberingHint')}</p>

        <fieldset className={styles.modes}>
          <legend>{t('pco.wizard.options.mode')}</legend>
          <label className={styles.modeChoice}>
            <input
              type="radio"
              name="pco-mode"
              checked={options.mode === 'blocked'}
              onChange={() => set('mode', 'blocked')}
            />
            <span>
              <strong>{t('pco.wizard.options.modeBlocked')}</strong>{' '}
              <span className={styles.badge}>{t('pco.wizard.options.recommended')}</span>
              <span className={styles.note}>{t('pco.wizard.options.modeBlockedHint')}</span>
            </span>
          </label>
          <label className={styles.modeChoice}>
            <input
              type="radio"
              name="pco-mode"
              checked={options.mode === 'tracking'}
              onChange={() => set('mode', 'tracking')}
            />
            <span>
              <strong>{t('pco.wizard.options.modeTracking')}</strong>{' '}
              <span className={styles.note}>{t('pco.wizard.options.modeTrackingHint')}</span>
            </span>
          </label>
        </fieldset>
      </div>

      <div className={styles.preview}>
        <h3 className={styles.previewTitle}>
          {t('pco.wizard.preview.title', { count: preview.cues.length })}
        </h3>
        {preview.skippedHeaders + preview.skippedPrePost > 0 ? (
          <p className={styles.note}>
            {t('pco.wizard.preview.skipped', {
              headers: preview.skippedHeaders,
              prePost: preview.skippedPrePost,
            })}
          </p>
        ) : null}
        {preview.cues.length === 0 ? (
          <p className={styles.warning} role="status">
            {t('pco.wizard.preview.empty')}
          </p>
        ) : (
          <ol className={styles.previewList} aria-label={t('pco.wizard.preview.label')}>
            {preview.cues.map((cue) => {
              const Icon = TYPE_ICONS[cue.type];
              return (
                <li key={cue.itemId} className={styles.previewRow} data-type={cue.type}>
                  <span className={styles.previewNumber}>{cue.number}</span>
                  <span className={styles.previewIcon} title={t(`pco.wizard.type.${cue.type}`)}>
                    <Icon size={16} />
                    <span className="sr-only">{t(`pco.wizard.type.${cue.type}`)}</span>
                  </span>
                  <span className={styles.previewText}>
                    <span className={styles.previewName}>
                      {cue.name}
                      {cue.servicePosition !== 'during' ? (
                        <span className={styles.badge}>
                          {t(`pco.wizard.position.${cue.servicePosition}`)}
                        </span>
                      ) : null}
                    </span>
                    {cue.notes ? <span className={styles.previewNotes}>{cue.notes}</span> : null}
                  </span>
                  <span className={styles.previewLength}>{formatLength(cue.lengthSec)}</span>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </div>
  );
}

// ---- step 4: the result -------------------------------------------------------------------

function DoneStep({ summary }: { summary: PcoImportSummary }) {
  const { t } = useTranslation();
  const { counts, cuelist } = summary;
  return (
    <div className={styles.step} data-testid="pco-import-summary">
      <p className={styles.doneHead} role="status">
        {cuelist.created
          ? t('pco.wizard.done.created', {
              count: counts.created,
              number: cuelist.number,
              name: cuelist.name,
            })
          : t('pco.wizard.done.added', {
              count: counts.created,
              number: cuelist.number,
              name: cuelist.name,
            })}
      </p>
      <ul className={styles.doneList}>
        <li>
          {t('pco.wizard.done.plan', {
            title: summary.plan.title,
            date: summary.plan.date ? formatDateTime(summary.plan.date) : '—',
          })}
        </li>
        {counts.skippedHeaders > 0 ? (
          <li>{t('pco.wizard.done.skippedHeaders', { count: counts.skippedHeaders })}</li>
        ) : null}
        {counts.skippedPrePost > 0 ? (
          <li>{t('pco.wizard.done.skippedPrePost', { count: counts.skippedPrePost })}</li>
        ) : null}
        {!cuelist.linked ? <li>{t('pco.wizard.done.notLinked')}</li> : null}
      </ul>
      <p className={styles.note}>{t('pco.wizard.done.next')}</p>
    </div>
  );
}
