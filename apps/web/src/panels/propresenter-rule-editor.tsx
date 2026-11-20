import type { LearnTarget, ProPresenterConnectionView, ProPresenterTrigger } from '@beacon/core';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  propresenterTriggerCreate,
  propresenterTriggerUpdate,
  proPresenterKeys,
  useProPresenterPresentation,
} from '../api/propresenter.js';
import type { CuelistListItem } from '../api/program.js';
import { useCommand } from '../api/use-command.js';
import {
  cueForSlide,
  createInput,
  emptyForm,
  formFromTrigger,
  offsetPreview,
  ruleFromForm,
  summarizeTrigger,
  updateInput,
} from '../lib/propresenter.js';
import type { FormErrors, PresentationMode, RuleForm, SummaryNames } from '../lib/propresenter.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Modal } from '../ui/dialog.js';
import { Field } from '../ui/field.js';
import panel from '../ui/panel.module.css';
import { RuleSummary } from './propresenter-summary.js';
import styles from './propresenter.module.css';
import { TargetPicker } from './surfaces-learn.js';

const PRESENTATION_MODES: readonly PresentationMode[] = ['any', 'name', 'contains', 'uuid'];

export interface RuleEditorProps {
  open: boolean;
  onClose: () => void;
  /** Edit this rule instead of adding one. */
  trigger?: ProPresenterTrigger | undefined;
  /** Start a new rule from these values (the "from the current slide" shortcut). */
  initial?: Partial<RuleForm> | undefined;
  connections: readonly ProPresenterConnectionView[];
  cuelists: readonly CuelistListItem[];
  names: SummaryNames;
}

/** A connection that is up and has a presentation: where "current presentation" comes from. */
function liveConnectionOf(
  connections: readonly ProPresenterConnectionView[],
  chosenId: string,
): ProPresenterConnectionView | undefined {
  const usable = (c: ProPresenterConnectionView) =>
    c.status.state === 'connected' && c.status.presentation !== undefined;
  if (chosenId !== '') {
    const chosen = connections.find((c) => c.id === chosenId);
    return chosen && usable(chosen) ? chosen : undefined;
  }
  return connections.find(usable);
}

/**
 * Add or change a rule: "When ProPresenter ... then ...". Everything is pre-filled for the
 * common case (follow the slides of the song that is on now); the live connection supplies the
 * presentation and its slides to pick from.
 */
export function RuleEditorDialog(props: RuleEditorProps) {
  const { open, onClose, trigger, initial, connections, cuelists, names } = props;
  const { t } = useTranslation();
  const editing = trigger !== undefined;
  const [form, setForm] = useState<RuleForm>(() =>
    trigger ? formFromTrigger(trigger) : { ...emptyForm(), ...initial },
  );
  const [submitted, setSubmitted] = useState(false);
  const [showSlides, setShowSlides] = useState(false);
  const patch = useCallback((changes: Partial<RuleForm>) => {
    setForm((current) => ({ ...current, ...changes }));
  }, []);

  // A new rule starts on the first cuelist of the show (the usual case has exactly one).
  useEffect(() => {
    if (!editing && form.cuelistNumber === '' && cuelists.length > 0) {
      const first = [...cuelists].sort((a, b) => a.number - b.number)[0];
      if (first) patch({ cuelistNumber: String(first.number) });
    }
  }, [editing, form.cuelistNumber, cuelists, patch]);

  const live = liveConnectionOf(connections, form.connectionId);
  const livePresentation = live?.status.presentation;
  const slides = useProPresenterPresentation(
    showSlides && live ? live.id : undefined,
    livePresentation?.uuid,
  );

  const done = () => onClose();
  const create = useCommand(propresenterTriggerCreate, {
    invalidate: [proPresenterKeys.triggers],
    onSuccess: done,
  });
  const update = useCommand(propresenterTriggerUpdate, {
    invalidate: [proPresenterKeys.triggers],
    onSuccess: done,
  });
  const busy = create.isPending || update.isPending;

  const result = useMemo(() => ruleFromForm(form), [form]);
  const errors: FormErrors = result.ok ? {} : result.errors;
  const shown = (key: keyof FormErrors): string | undefined => {
    const problem = submitted ? errors[key] : undefined;
    return problem ? t(`propresenter.editor.errors.${problem}`) : undefined;
  };

  const sentence = result.ok
    ? summarizeTrigger(
        t,
        {
          match: result.rule.match,
          action: result.rule.action,
          ...(result.rule.connectionId !== undefined
            ? { connectionId: result.rule.connectionId as ProPresenterTrigger['connectionId'] }
            : {}),
        },
        names,
      )
    : null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (!result.ok) return;
    if (trigger) {
      update.mutate({
        triggerId: trigger.id,
        ...updateInput(result.rule),
      });
    } else {
      create.mutate(createInput(result.rule));
    }
  };

  const onTarget = useCallback((target: LearnTarget | null) => patch({ target }), [patch]);
  const isSlideEvent = form.event === 'slide';
  const cuelistKnown = cuelists.some((list) => String(list.number) === form.cuelistNumber);
  const offset = Number(form.offset);
  const offsetValid = form.offset.trim() !== '' && Number.isInteger(offset);

  const presentationField = (mode: PresentationMode) => {
    switch (mode) {
      case 'name':
        return (
          <Field
            label={t('propresenter.editor.presentationName')}
            error={shown('presentationName')}
          >
            <input
              className={controls.input}
              value={form.presentationName}
              maxLength={300}
              autoComplete="off"
              onChange={(e) => patch({ presentationName: e.target.value })}
            />
          </Field>
        );
      case 'contains':
        return (
          <Field
            label={t('propresenter.editor.presentationContains')}
            error={shown('presentationContains')}
          >
            <input
              className={controls.input}
              value={form.presentationContains}
              maxLength={300}
              autoComplete="off"
              onChange={(e) => patch({ presentationContains: e.target.value })}
            />
          </Field>
        );
      case 'uuid':
        return (
          <Field
            label={t('propresenter.editor.presentationUuid')}
            hint={t('propresenter.editor.presentationUuidHint')}
            error={shown('presentationUuid')}
          >
            <input
              className={controls.input}
              value={form.presentationUuid}
              maxLength={200}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => patch({ presentationUuid: e.target.value })}
            />
          </Field>
        );
      default:
        return null;
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={editing ? t('propresenter.editor.editTitle') : t('propresenter.editor.addTitle')}
      wide
    >
      <form onSubmit={submit} noValidate className={styles.form}>
        {sentence ? (
          <p className={styles.sentence} data-testid="rule-sentence">
            <RuleSummary parts={sentence} />
          </p>
        ) : null}

        <section className={styles.section} aria-labelledby="pp-when">
          <h3 id="pp-when" className={styles.sectionTitle}>
            {t('propresenter.editor.when')}
          </h3>

          <div className={styles.formGrid}>
            <Field label={t('propresenter.editor.event')}>
              <select
                className={controls.select}
                value={form.event}
                onChange={(e) => {
                  const event = e.target.value === 'presentation' ? 'presentation' : 'slide';
                  patch({
                    event,
                    ...(event === 'presentation' && form.actionKind === 'follow'
                      ? { actionKind: 'run' as const }
                      : {}),
                  });
                }}
              >
                <option value="slide">{t('propresenter.editor.eventSlide')}</option>
                <option value="presentation">{t('propresenter.editor.eventPresentation')}</option>
              </select>
            </Field>
            <Field label={t('propresenter.editor.connection')}>
              <select
                className={controls.select}
                value={form.connectionId}
                onChange={(e) => patch({ connectionId: e.target.value })}
              >
                <option value="">{t('propresenter.editor.anyConnection')}</option>
                {connections.map((connection) => (
                  <option key={connection.id} value={connection.id}>
                    {connection.name}
                  </option>
                ))}
                {form.connectionId !== '' &&
                !connections.some((c) => c.id === form.connectionId) ? (
                  <option value={form.connectionId}>
                    {t('propresenter.editor.unknownConnection')}
                  </option>
                ) : null}
              </select>
            </Field>
          </div>

          <div
            className={styles.fieldset}
            role="group"
            aria-label={t('propresenter.editor.presentation')}
          >
            <span className={styles.legend}>{t('propresenter.editor.presentation')}</span>
            <div className={styles.row}>
              {livePresentation ? (
                <Button
                  onClick={() =>
                    patch({
                      presentationMode: 'name',
                      presentationName: livePresentation.name,
                      presentationUuid: livePresentation.uuid,
                    })
                  }
                >
                  {t('propresenter.editor.useCurrent', { name: livePresentation.name })}
                </Button>
              ) : (
                <span className={styles.note}>{t('propresenter.editor.noCurrent')}</span>
              )}
            </div>
            <div className={styles.formGrid}>
              <Field label={t('propresenter.editor.presentationMatch')}>
                <select
                  className={controls.select}
                  value={form.presentationMode}
                  onChange={(e) => patch({ presentationMode: e.target.value as PresentationMode })}
                >
                  {PRESENTATION_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {t(`propresenter.editor.mode.${mode}`)}
                    </option>
                  ))}
                </select>
              </Field>
              {presentationField(form.presentationMode)}
            </div>
          </div>

          {isSlideEvent ? (
            <div
              className={styles.fieldset}
              role="group"
              aria-label={t('propresenter.editor.slide')}
            >
              <span className={styles.legend}>{t('propresenter.editor.slide')}</span>
              <p className={styles.note}>{t('propresenter.editor.slideHint')}</p>
              <div className={styles.formGrid}>
                <Field label={t('propresenter.editor.slideNumber')} error={shown('slideNumber')}>
                  <input
                    className={controls.input}
                    type="number"
                    min={1}
                    value={form.slideNumber}
                    onChange={(e) => patch({ slideNumber: e.target.value })}
                  />
                </Field>
                <Field label={t('propresenter.editor.slideLabel')} error={shown('slideLabel')}>
                  <input
                    className={controls.input}
                    value={form.slideLabel}
                    maxLength={300}
                    autoComplete="off"
                    onChange={(e) => patch({ slideLabel: e.target.value })}
                  />
                </Field>
                <Field label={t('propresenter.editor.slideGroup')} error={shown('slideGroup')}>
                  <input
                    className={controls.input}
                    value={form.slideGroup}
                    maxLength={300}
                    autoComplete="off"
                    onChange={(e) => patch({ slideGroup: e.target.value })}
                  />
                </Field>
                <Field label={t('propresenter.editor.slideText')} error={shown('slideText')}>
                  <input
                    className={controls.input}
                    value={form.slideText}
                    maxLength={300}
                    autoComplete="off"
                    onChange={(e) => patch({ slideText: e.target.value })}
                  />
                </Field>
              </div>
              {live ? (
                <div className={styles.row}>
                  <Button aria-expanded={showSlides} onClick={() => setShowSlides(!showSlides)}>
                    {showSlides
                      ? t('propresenter.editor.hideSlides')
                      : t('propresenter.editor.pickSlide')}
                  </Button>
                </div>
              ) : null}
              {showSlides ? (
                <div className={styles.slideList} data-testid="slide-picker">
                  {slides.isPending ? (
                    <p className={styles.note}>{t('common.loading')}</p>
                  ) : slides.isError ? (
                    <p className={styles.note}>{t('propresenter.editor.slidesUnavailable')}</p>
                  ) : slides.data.slides.length === 0 ? (
                    <p className={styles.note}>{t('propresenter.editor.noSlides')}</p>
                  ) : (
                    <table className={panel.table} aria-label={t('propresenter.editor.slideTable')}>
                      <thead>
                        <tr>
                          <th scope="col">{t('propresenter.editor.col.number')}</th>
                          <th scope="col">{t('propresenter.editor.col.group')}</th>
                          <th scope="col">{t('propresenter.editor.col.label')}</th>
                          <th scope="col">{t('propresenter.editor.col.text')}</th>
                          <th scope="col">
                            <span className="sr-only">{t('common.actions')}</span>
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {slides.data.slides.map((slide) => (
                          <tr
                            key={slide.index}
                            className={styles.slideRow}
                            data-selected={form.slideNumber === String(slide.index + 1)}
                            data-testid={`slide-${slide.index + 1}`}
                          >
                            <td>{slide.index + 1}</td>
                            <td>{slide.group}</td>
                            <td>{slide.label}</td>
                            <td className={styles.slideText} title={slide.text}>
                              {slide.text}
                            </td>
                            <td>
                              <Button
                                aria-label={t('propresenter.editor.useSlide', {
                                  number: slide.index + 1,
                                })}
                                onClick={() => patch({ slideNumber: String(slide.index + 1) })}
                              >
                                {t('propresenter.editor.use')}
                              </Button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              ) : null}
            </div>
          ) : null}
        </section>

        <section className={styles.section} aria-labelledby="pp-then">
          <h3 id="pp-then" className={styles.sectionTitle}>
            {t('propresenter.editor.then')}
          </h3>
          <div
            role="radiogroup"
            aria-label={t('propresenter.editor.actionKind')}
            className={styles.row}
          >
            <label className={controls.checkbox}>
              <input
                type="radio"
                name="pp-action-kind"
                checked={form.actionKind === 'follow'}
                disabled={!isSlideEvent}
                onChange={() => patch({ actionKind: 'follow' })}
              />
              {t('propresenter.editor.actionFollow')}
            </label>
            <label className={controls.checkbox}>
              <input
                type="radio"
                name="pp-action-kind"
                checked={form.actionKind === 'run'}
                onChange={() => patch({ actionKind: 'run' })}
              />
              {t('propresenter.editor.actionRun')}
            </label>
          </div>

          {form.actionKind === 'follow' && isSlideEvent ? (
            <>
              <p className={styles.note}>{t('propresenter.editor.followHint')}</p>
              <div className={styles.formGrid}>
                <Field label={t('propresenter.editor.cuelist')} error={shown('cuelistNumber')}>
                  <select
                    className={controls.select}
                    value={form.cuelistNumber}
                    onChange={(e) => patch({ cuelistNumber: e.target.value })}
                  >
                    <option value="" disabled>
                      {t('propresenter.editor.chooseCuelist')}
                    </option>
                    {[...cuelists]
                      .sort((a, b) => a.number - b.number)
                      .map((list) => (
                        <option key={list.id} value={String(list.number)}>
                          {t('propresenter.editor.cuelistOption', {
                            number: list.number,
                            name: list.name,
                          })}
                        </option>
                      ))}
                    {form.cuelistNumber !== '' && !cuelistKnown ? (
                      <option value={form.cuelistNumber}>
                        {t('propresenter.editor.cuelistMissing', { number: form.cuelistNumber })}
                      </option>
                    ) : null}
                  </select>
                </Field>
                <Field
                  label={t('propresenter.editor.offset')}
                  hint={t('propresenter.editor.offsetHint')}
                  error={shown('offset')}
                >
                  <input
                    className={controls.input}
                    type="number"
                    value={form.offset}
                    onChange={(e) => patch({ offset: e.target.value })}
                  />
                </Field>
              </div>
              {offsetValid ? (
                <p className={styles.preview} data-testid="offset-preview">
                  {offsetPreview(offset)
                    .map((pair) =>
                      pair.cue === null
                        ? t('propresenter.preview.none', { slide: pair.slide })
                        : t('propresenter.preview.pair', { slide: pair.slide, cue: pair.cue }),
                    )
                    .join(', ')}
                  {cueForSlide(1, offset) === null
                    ? ` ${t('propresenter.preview.noneHint')}`
                    : ' …'}
                </p>
              ) : null}
            </>
          ) : (
            <div>
              <p className={styles.note}>{t('propresenter.editor.runHint')}</p>
              <TargetPicker
                triggerOnly
                {...(form.target ? { initial: form.target } : {})}
                onChange={onTarget}
              />
              {shown('target') ? (
                <p className={styles.problem} role="alert">
                  {shown('target')}
                </p>
              ) : null}
            </div>
          )}
        </section>

        <section className={styles.section} aria-labelledby="pp-options">
          <h3 id="pp-options" className={styles.sectionTitle}>
            {t('propresenter.editor.options')}
          </h3>
          <Field label={t('propresenter.editor.name')} hint={t('propresenter.editor.nameHint')}>
            <input
              className={controls.input}
              value={form.name}
              maxLength={200}
              autoComplete="off"
              onChange={(e) => patch({ name: e.target.value })}
            />
          </Field>
          <label className={controls.checkbox}>
            <input
              type="checkbox"
              checked={form.continue}
              onChange={(e) => patch({ continue: e.target.checked })}
            />
            {t('propresenter.editor.continue')}
          </label>
          <span className={styles.note}>{t('propresenter.editor.continueHint')}</span>
          <label className={controls.checkbox}>
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(e) => patch({ enabled: e.target.checked })}
            />
            {t('propresenter.editor.enabled')}
          </label>
        </section>

        <div className={styles.row}>
          <span className={styles.grow} />
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {editing ? t('common.save') : t('propresenter.editor.add')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
