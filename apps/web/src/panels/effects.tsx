import { effectInstanceSchema, resolveGroupFixtures } from '@beacon/core';
import type { AttributeCategory, EffectInstance, FixtureId } from '@beacon/core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  useEffectLibrary,
  useEffectLibraryActions,
  useProgrammerEffectActions,
  useTargetEffectActions,
} from '../api/effects.js';
import type { EffectLibraryEntry } from '../api/effects-contract.js';
import { useEditTarget } from '../api/edit-target.js';
import type { PlayingEffect } from '../api/edit-target.js';
import { useGroups, usePresets } from '../api/program.js';
import { useProgrammer } from '../api/programmer.js';
import { useSelectionAssignments } from '../api/selection-assignments.js';
import { SetMark } from '../ui/set-mark.js';
import { profileMap, useFixtures, useProfiles } from '../api/rig-queries.js';
import { useCan } from '../api/session.js';
import { useTempo } from '../api/tempo.js';
import {
  DUTY_WAVEFORMS,
  EFFECT_KINDS,
  FX_CATEGORIES,
  GROUPING_DIRECTIONS,
  POSITION_SHAPES,
  WAVEFORMS,
  attributeChoices,
  buildPreviewModel,
  draftToEffect,
  effectToDraft,
  formatRate,
  newDraft,
  newEffectId,
  validateDraft,
} from '../lib/fx-model.js';
import type {
  DraftField,
  EffectDraft,
  EffectKind,
  EffectTargets,
  PreviewFixture,
} from '../lib/fx-model.js';
import { useFxEditorRequest } from '../state/fx-editor.js';
import { useFixtureSelection } from '../state/selection.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { ConfirmDialog, PromptDialog } from '../ui/dialog.js';
import { Field } from '../ui/field.js';
import panel from '../ui/panel.module.css';
import { useToast } from '../ui/toast.js';
import { ChaseColors, IconChoices, RangeNumber, RateControl } from './effects/controls.js';
import { EffectsIcon, KIND_ICONS, SHAPE_ICONS, WAVEFORM_ICONS } from './effects/fx-icons.js';
import { FxPreview } from './effects/fx-preview.js';
import styles from './effects.module.css';
import { definePanel } from './panel-definition.js';
import { RecordPresetDialog } from './preset-record-dialog.js';

/** Demo fixtures drawn while nothing is selected, so the preview still shows the effect. */
const DEMO_COUNT = 8;
const demoFixtures = (): PreviewFixture[] =>
  Array.from({ length: DEMO_COUNT }, (_, i) => ({
    id: `demo-${i}`,
    label: String(i + 1),
    position: { x: i - (DEMO_COUNT - 1) / 2, y: 0, z: 0 },
  }));

type TargetSource = 'selection' | EffectTargets;

/**
 * Effects (SPEC §6, §10.2): build an effect for the selected fixtures with a live preview, put
 * it in the programmer, save it to the library, and stop the effects the programmer is running.
 * The preview draws the effect's curve with one dot per fixture at the phase the server will
 * bake for it, on the beat of the output.
 */
function EffectsPanel() {
  const { t } = useTranslation();
  const can = useCan();
  const canEdit = can('program.edit');
  const toast = useToast();
  const selection = useFixtureSelection();
  const fixtures = useFixtures();
  const profiles = useProfiles();
  const groups = useGroups();
  const presetList = usePresets();
  const buffer = useProgrammer();
  const tempo = useTempo();
  const library = useEffectLibrary();
  const libraryActions = useEffectLibraryActions();
  const programmerFx = useProgrammerEffectActions();

  const [draft, setDraft] = useState<EffectDraft>(() => newDraft('waveform'));
  const [editingId, setEditingId] = useState<string | null>(null);
  /** The applied effect whose settings the editor shows (a copy, for a preset's or a cue's). */
  const [viewedId, setViewedId] = useState<string | null>(null);
  const [target, setTarget] = useState<TargetSource>('selection');
  const [showErrors, setShowErrors] = useState(false);
  const [paused, setPaused] = useState(false);
  const [saving, setSaving] = useState(false);
  const [renaming, setRenaming] = useState<EffectLibraryEntry | null>(null);
  const [deleting, setDeleting] = useState<EffectLibraryEntry | null>(null);
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  /** The editor holds an effect it loaded because the selection plays it, unchanged since. */
  const followed = useRef(false);
  /** The draft has changes that were not applied (a new selection then does not replace it). */
  const dirty = useRef(false);
  /** The id being edited, as of the last load (state lags behind within one render). */
  const viewedRef = useRef<string | null>(null);
  /** The selection an outside request (Programmer's Edit, a quick add) loaded the editor for. */
  const requestedFor = useRef<string | null>(null);
  const selectionKey = selection.join(',');
  const selectionKeyRef = useRef(selectionKey);
  selectionKeyRef.current = selectionKey;

  const patch = useCallback((changes: Partial<EffectDraft>) => {
    followed.current = false;
    dirty.current = true;
    setDraft((current) => ({ ...current, ...changes }));
  }, []);

  const load = useCallback((next: EffectDraft, editing: string | null, targets?: TargetSource) => {
    followed.current = false;
    dirty.current = false;
    viewedRef.current = editing;
    setDraft(next);
    setEditingId(editing);
    setViewedId(viewedRef.current);
    setTarget(targets ?? 'selection');
    setShowErrors(false);
  }, []);
  useFxEditorRequest(
    useCallback(
      (request) => {
        requestedFor.current = selectionKeyRef.current;
        load(request.draft, request.editing ? request.draft.id : null);
      },
      [load],
    ),
  );

  // ---- the effect the selection plays ------------------------------------------------------

  const running = useMemo(() => buffer?.effects ?? [], [buffer?.effects]);
  const assignments = useSelectionAssignments();
  const editTarget = useEditTarget();
  /** Every effect the edit target (Live, or the selected cue) plays on a selected fixture. */
  const applied = useMemo(
    () => editTarget.playingEffects.filter((p) => assignments.effectIds.has(p.effect.id)),
    [editTarget.playingEffects, assignments.effectIds],
  );
  const selectionEffect = applied[0] ?? null;
  const preferLive = editTarget.kind === 'live';
  const inCue = editTarget.kind === 'cue';
  /** May the edit target be changed (Show Lock, several cues selected)? */
  const mayApply = canEdit && editTarget.editable;
  const actions = useTargetEffectActions(editTarget);
  /**
   * Show an applied effect's settings, to change it where it plays. One a preset gives gets an id
   * of its own when it is stored (the preset's effect is not changed, SPEC §4.6).
   */
  const showApplied = (entry: PlayingEffect) => {
    const id = entry.presetId === null ? entry.effect.id : newEffectId();
    load(effectToDraft({ ...entry.effect, id }), entry.effect.id, entry.effect.targets);
  };
  /** The effect being edited, while it plays in the edit target (else Apply makes a new one). */
  const edited = editTarget.playingEffects.find((p) => p.effect.id === editingId) ?? null;
  // Selecting fixtures that play an effect loads it, as Fixture Controls shows what the
  // selection holds. An effect being edited that the selection plays stays, unapplied changes
  // and what an outside request loaded for this selection are kept, and an effect that was only
  // loaded for an earlier selection makes way for a new effect when the selection has none.
  useEffect(() => {
    if (requestedFor.current === selectionKey || dirty.current) return;
    requestedFor.current = null;
    const viewing = viewedRef.current;
    if (viewing !== null && assignments.effectIds.has(viewing)) return;
    if (selectionEffect) {
      showApplied(selectionEffect);
      followed.current = true;
    } else if (followed.current) {
      load(newDraft('waveform'), null);
    }
    // Only a new selection (or its effect starting or stopping) loads; edits never do.
  }, [selectionKey, selectionEffect?.effect.id]);

  // ---- who the effect is for ---------------------------------------------------------------

  const fixtureList = fixtures.data;
  const profilesById = useMemo(() => profileMap(profiles.data), [profiles.data]);
  const targetIds = useMemo<string[]>(() => {
    if (target === 'selection') return [...selection];
    const out: string[] = [];
    // A group of groups spreads phase across its resolved fixtures, in order.
    const list = groups.data ?? [];
    const groupFixtures = target.groupId ? resolveGroupFixtures(target.groupId, list) : [];
    for (const id of groupFixtures) out.push(id);
    for (const id of target.fixtureIds ?? []) if (!out.includes(id)) out.push(id);
    return out;
  }, [target, selection, groups.data]);
  const targetFixtures = useMemo(() => {
    const byId = new Map((fixtureList ?? []).map((f) => [f.id as string, f]));
    return targetIds.flatMap((id) => {
      const f = byId.get(id);
      return f ? [f] : [];
    });
  }, [targetIds, fixtureList]);
  const previewFixtures = useMemo<PreviewFixture[]>(
    () =>
      targetFixtures.length > 0
        ? targetFixtures.map((f) => ({
            id: f.id,
            label: f.name,
            position: f.position,
          }))
        : demoFixtures(),
    [targetFixtures],
  );
  const demo = targetFixtures.length === 0;
  const choices = useMemo(
    () => attributeChoices(targetFixtures, profilesById),
    [targetFixtures, profilesById],
  );

  const model = useMemo(() => buildPreviewModel(draft, previewFixtures), [draft, previewFixtures]);

  // ---- validation and actions --------------------------------------------------------------

  const defaultName = t(`fx.defaultName.${draft.kind}`);
  const named = useMemo<EffectDraft>(
    () => (draft.name.trim() === '' ? { ...draft, name: defaultName } : draft),
    [draft, defaultName],
  );
  const issues = useMemo(() => validateDraft(named), [named]);
  const errorOf = (field: DraftField): string | undefined =>
    showErrors && issues.some((i) => i.field === field) ? t(`fx.errors.${field}`) : undefined;

  const currentTargets = (): EffectTargets | null => {
    if (target !== 'selection') return target;
    return selection.length > 0 ? { fixtureIds: [...selection] as FixtureId[] } : null;
  };

  /** Store the settings: as a new effect, or in the edited one (`only`: for those fixtures). */
  const applyDraft = async (only?: readonly string[]) => {
    const targets = currentTargets();
    if (issues.length > 0) {
      setShowErrors(true);
      return;
    }
    if (!targets || targetIds.length === 0) return;
    setBusy(true);
    try {
      // The id of an effect edited elsewhere (another cue, Live) is not reused for a new one.
      const id = !edited && editingId !== null ? newEffectId() : named.id;
      const stored = await actions.set(draftToEffect({ ...named, id }, targets), {
        // An effect of its own keeps its id; only a preset's, or a part of one, needs naming.
        replaces: edited && (edited.presetId !== null || only) ? edited.effect.id : undefined,
        fixtureIds: only,
      });
      if (stored) {
        dirty.current = false;
        viewedRef.current = stored.id;
        setViewedId(stored.id);
        setDraft({ ...named, id: stored.id });
        setEditingId(stored.id);
        setTarget(stored.targets);
        const name = named.name;
        const number = editTarget.cueNumber;
        toast.push({
          kind: 'success',
          durationMs: 2500,
          message: inCue
            ? t(edited ? 'fx.updatedInCue' : 'fx.addedToCue', { name, number })
            : t(edited ? 'fx.updated' : 'fx.applied', { name }),
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const removeEdited = async (only?: readonly string[]) => {
    if (!edited) return;
    if (await actions.remove(edited.effect.id, only)) {
      viewedRef.current = null;
      setViewedId(null);
      setEditingId(null);
      setTarget('selection');
      setDraft((current) => ({ ...current, id: newEffectId() }));
    }
  };

  const saveTemplate = async (name: string) => {
    const targets = currentTargets() ?? { fixtureIds: [...targetIds] as FixtureId[] };
    if (issues.length > 0) {
      setSaving(false);
      setShowErrors(true);
      return;
    }
    try {
      const effect = draftToEffect({ ...named, name, id: newEffectId() }, targets);
      await libraryActions.create(name, effect);
      toast.push({ kind: 'success', durationMs: 2500, message: t('fx.library.saved', { name }) });
      setSaving(false);
    } catch {
      // The failure was toasted by the command; keep the dialog for another try.
    }
  };

  const applyTemplate = async (entry: EffectLibraryEntry) => {
    if (selection.length === 0) return;
    const parsed = effectInstanceSchema.safeParse({
      ...entry.effect,
      id: newEffectId(),
      name: entry.effect.name ?? entry.name,
      targets: { fixtureIds: [...selection] },
    });
    if (!parsed.success) {
      toast.push({ kind: 'error', message: t('fx.library.invalid', { name: entry.name }) });
      return;
    }
    if (await actions.set(parsed.data)) {
      toast.push({
        kind: 'success',
        durationMs: 2500,
        message: inCue
          ? t('fx.addedToCue', { name: parsed.data.name, number: editTarget.cueNumber })
          : t('fx.applied', { name: parsed.data.name }),
      });
    }
  };

  const editTemplate = (entry: EffectLibraryEntry) => {
    load(effectToDraft({ ...entry.effect, id: newEffectId(), name: entry.name }), null);
  };

  const editRunning = (effect: EffectInstance) => {
    load(effectToDraft(effect), effect.id, effect.targets);
  };

  // ---- kind-specific parts -----------------------------------------------------------------

  const usesAttributes = draft.kind === 'waveform' || draft.kind === 'spatial';
  const usesWaveform = usesAttributes;
  const usesDuty =
    draft.kind === 'color-chase' || (usesWaveform && DUTY_WAVEFORMS.includes(draft.waveform));
  const usesLevel = draft.kind !== 'color-chase';
  const spatial = draft.kind === 'spatial';

  const kindOptions = EFFECT_KINDS.map((kind) => {
    const Icon = KIND_ICONS[kind];
    const tip = t(`fx.tips.kind.${kind}`);
    return { value: kind, label: t(`fx.kind.${kind}`), tip, icon: <Icon size={20} /> };
  });
  const waveformOptions = WAVEFORMS.map((w) => {
    const Icon = WAVEFORM_ICONS[w];
    const tip = t(`fx.tips.waveform.${w}`);
    return { value: w, label: t(`fx.waveform.${w}`), tip, icon: <Icon size={26} /> };
  });
  const shapeOptions = POSITION_SHAPES.map((s) => {
    const Icon = SHAPE_ICONS[s];
    const tip = t(`fx.tips.shape.${s}`);
    return { value: s, label: t(`fx.shape.${s}`), tip, icon: <Icon size={26} /> };
  });

  const setKind = (kind: EffectKind) => {
    const base = newDraft(kind);
    // Keep what carries over between kinds: name, rate, phase and grouping, fades.
    patch({
      kind,
      attributes: base.attributes,
      size: base.size,
      offset: base.offset,
      mode: base.mode,
      duty: base.duty,
      phase: { start: draft.phase.start, spreadDeg: base.phase.spreadDeg },
    });
  };

  const attributeList = Array.isArray(draft.attributes) ? draft.attributes : null;
  const category = typeof draft.attributes === 'string' ? draft.attributes : null;
  const categories: AttributeCategory[] = FX_CATEGORIES.filter(
    (c) => choices.categories.includes(c) || demo || c === category,
  );

  const toggleAttribute = (name: string) => {
    const current = attributeList ?? [];
    patch({
      attributes: current.includes(name) ? current.filter((a) => a !== name) : [...current, name],
    });
  };

  const beatWord = t('fx.beat');
  const summary = (effect: Pick<EffectInstance, 'kind' | 'waveform' | 'shape' | 'rate'>) => {
    const what =
      effect.kind === 'position-shape'
        ? t(`fx.shape.${effect.shape ?? 'circle'}`)
        : effect.kind === 'color-chase'
          ? t('fx.kind.color-chase')
          : t(`fx.waveform.${effect.waveform ?? 'sine'}`);
    return `${what} · ${formatRate(effect.rate, beatWord)}`;
  };

  // The cards that hold the values of the effect the selection plays: the ones that define it
  // always, the others when they differ from a new effect's (SPEC §10.2).
  const marked = useMemo(() => {
    if (viewedId === null || !assignments.effectIds.has(viewedId)) return null;
    const base = newDraft(draft.kind);
    const rateSet =
      draft.rate.mode !== base.rate.mode ||
      (draft.rate.mode === 'hz'
        ? draft.rate.hz !== (base.rate as { hz?: number }).hz
        : draft.rate.multiplier !== (base.rate as { multiplier?: number }).multiplier);
    const dutySet = usesDuty && (draft.duty ?? 0.5) !== (base.duty ?? 0.5);
    const levelSet =
      dutySet ||
      (usesLevel &&
        (draft.size !== base.size || draft.offset !== base.offset || draft.mode !== base.mode));
    const phaseSet =
      draft.phase.start !== base.phase.start ||
      (spatial
        ? draft.spatial.axis !== base.spatial.axis ||
          draft.spatial.widthM !== base.spatial.widthM ||
          draft.grouping.direction !== base.grouping.direction
        : draft.phase.spreadDeg !== base.phase.spreadDeg ||
          draft.grouping.blocks !== base.grouping.blocks ||
          draft.grouping.wings !== base.grouping.wings ||
          draft.grouping.direction !== base.grouping.direction);
    return {
      drives: true,
      waveform: true,
      shape: true,
      colors: true,
      rate: rateSet,
      level: levelSet,
      phase: phaseSet,
      fade: draft.fadeInSec > 0 || draft.fadeOutSec > 0,
    };
  }, [viewedId, assignments.effectIds, draft, usesDuty, usesLevel, spatial]);
  const sources = target === 'selection' ? 'selection' : 'effect';
  const fixtureCount = targetFixtures.length;
  const targetText = demo
    ? t('fx.target.demo')
    : sources === 'selection'
      ? t('fx.target.selection', { count: fixtureCount })
      : t('fx.target.effect', { count: fixtureCount });

  /** The selected fixtures the edited effect plays on, when it plays on others as well. */
  const selectedTargets = useMemo(
    () =>
      edited && target !== 'selection' ? targetIds.filter((id) => selection.includes(id)) : [],
    [edited, target, targetIds, selection],
  );
  const someSelected = selectedTargets.length > 0 && selectedTargets.length < targetIds.length;
  const applyTitle = !mayApply
    ? t(editTarget.blocked === 'selectOne' ? 'editTarget.many' : 'editTarget.readOnly')
    : targetIds.length === 0
      ? t('fx.applyNeedsSelection')
      : t(inCue ? (edited ? 'fx.updateInCueHint' : 'fx.addToCueHint') : 'fx.applyHint', {
          number: editTarget.cueNumber,
        });

  return (
    <div className={`${panel.root} ${styles.root}`}>
      <>
        <section
          className={`${styles.section} ${selection.length === 0 ? styles.idleCard : ''}`}
          inert={selection.length === 0}
          aria-label={t('fx.appliedList.title')}
          data-testid="fx-applied"
        >
          <h3 className={panel.sectionTitle}>{t('fx.appliedList.title')}</h3>
          {applied.length === 0 ? (
            <p className={panel.muted}>
              {t(selection.length === 0 ? 'fx.appliedList.idle' : 'fx.appliedList.empty')}
            </p>
          ) : (
            <table className={styles.appliedTable}>
              <thead>
                <tr>
                  <th scope="col">{t('fx.appliedList.name')}</th>
                  <th scope="col">{t('fx.appliedList.type')}</th>
                  <th scope="col">{t('fx.appliedList.from')}</th>
                </tr>
              </thead>
              <tbody>
                {applied.map((entry) => {
                  const Icon = KIND_ICONS[entry.effect.kind];
                  const shown = viewedId === entry.effect.id;
                  const preset = entry.presetId
                    ? presetList.data?.find((p) => p.id === entry.presetId)
                    : undefined;
                  return (
                    <tr
                      key={entry.effect.id}
                      className={shown ? styles.appliedShown : undefined}
                      data-effect-id={entry.effect.id}
                      data-shown={shown ? 'true' : undefined}
                    >
                      <td>
                        <button
                          type="button"
                          className={styles.appliedButton}
                          aria-pressed={shown}
                          aria-label={t('fx.appliedList.show', { name: entry.effect.name })}
                          onClick={() => showApplied(entry)}
                        >
                          <Icon size={18} />
                          <span className={styles.rowName}>{entry.effect.name}</span>
                        </button>
                      </td>
                      <td className={styles.rowMeta}>{summary(entry.effect)}</td>
                      <td>
                        {entry.presetId !== null ? (
                          <span className={styles.presetTag}>
                            {t('fx.appliedList.preset', { name: preset?.name ?? '' })}
                          </span>
                        ) : (
                          <span className={styles.rowMeta}>
                            {t(preferLive ? 'fx.appliedList.live' : 'fx.appliedList.cue')}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </section>
      </>
      <div
        className={`${styles.editor} ${selection.length === 0 ? styles.idle : ''}`}
        inert={selection.length === 0}
        data-idle={selection.length === 0 ? 'true' : undefined}
      >
        <div className={panel.toolbar} role="toolbar" aria-label={t('fx.toolbar')}>
          <Field label={t('fx.name')} tip={t('fx.tips.name')} className={styles.nameField}>
            <input
              className={controls.input}
              value={draft.name}
              maxLength={200}
              placeholder={defaultName}
              disabled={!canEdit}
              onChange={(event) => patch({ name: event.target.value })}
            />
          </Field>
          <Button
            size="touch"
            onClick={() => load(newDraft('waveform'), null)}
            title={t('fx.newHint')}
          >
            {t('fx.new')}
          </Button>
          <span className={panel.spacer} />
          <span className={styles.bpm} data-testid="fx-bpm">
            {tempo.bpm === null
              ? t('fx.bpmUnknown')
              : t('fx.bpm', { bpm: Math.round(tempo.bpm * 10) / 10 })}
          </span>
        </div>

        <IconChoices
          label={t('fx.kindLabel')}
          value={draft.kind}
          options={kindOptions}
          disabled={!canEdit}
          onChange={setKind}
          testId="fx-kinds"
        />

        <section className={styles.previewCard} aria-label={t('fx.preview.title')}>
          <FxPreview
            model={model}
            beat={tempo.clock}
            paused={paused}
            label={t('fx.preview.label', {
              kind: t(`fx.kind.${draft.kind}`),
              count: previewFixtures.length,
            })}
          />
          <div className={styles.previewBar}>
            <span className={styles.targetText} data-testid="fx-target" aria-live="polite">
              {targetText}
            </span>
            {target !== 'selection' ? (
              <Button variant="ghost" onClick={() => setTarget('selection')}>
                {t('fx.target.useSelection')}
              </Button>
            ) : null}
            <span className={panel.spacer} />
            <Button
              aria-pressed={paused}
              onClick={() => setPaused((p) => !p)}
              title={t('fx.preview.pauseHint')}
            >
              {paused ? t('fx.preview.play') : t('fx.preview.pause')}
            </Button>
          </div>
          <p className={panel.muted}>{t(`fx.preview.hint.${draft.kind}`)}</p>
        </section>

        <div className={styles.sections}>
          {usesAttributes ? (
            <FxCard title={t('fx.drives.title')} set={marked?.drives ?? false}>
              <div className={styles.segmented} role="group" aria-label={t('fx.drives.mode')}>
                <button
                  type="button"
                  className={styles.segment}
                  aria-pressed={category !== null}
                  title={t('fx.tips.drives.category')}
                  disabled={!canEdit}
                  onClick={() => {
                    if (category === null) patch({ attributes: categories[0] ?? 'Intensity' });
                  }}
                >
                  {t('fx.drives.category')}
                </button>
                <button
                  type="button"
                  className={styles.segment}
                  aria-pressed={attributeList !== null}
                  title={t('fx.tips.drives.attributes')}
                  disabled={!canEdit}
                  onClick={() => {
                    if (category === null) return;
                    const first = choices.attributes.find((a) => a.category === category)?.name;
                    patch({ attributes: [first ?? 'Dimmer'] });
                  }}
                >
                  {t('fx.drives.attributes')}
                </button>
              </div>
              {category !== null ? (
                <IconChoices
                  label={t('fx.drives.categoryLabel')}
                  value={category}
                  options={categories.map((c) => ({
                    value: c,
                    label: t(`cueEditor.category.${c}`),
                    tip: t('fx.tips.categories'),
                  }))}
                  disabled={!canEdit}
                  onChange={(value) => patch({ attributes: value })}
                  testId="fx-categories"
                />
              ) : (
                <div
                  className={styles.attributeList}
                  role="group"
                  aria-label={t('fx.drives.attributeList')}
                >
                  {choices.attributes.length === 0 ? (
                    <p className={panel.muted}>{t('fx.drives.noAttributes')}</p>
                  ) : null}
                  {choices.attributes.map((a) => (
                    <label key={a.name} className={controls.checkbox}>
                      <input
                        type="checkbox"
                        checked={attributeList?.includes(a.name) ?? false}
                        disabled={!canEdit}
                        onChange={() => toggleAttribute(a.name)}
                      />
                      {a.name}
                      <span className={panel.muted}>
                        {' '}
                        · {t(`cueEditor.category.${a.category}`)}
                      </span>
                    </label>
                  ))}
                  {errorOf('attributes') ? (
                    <span className={controls.error} role="alert">
                      {errorOf('attributes')}
                    </span>
                  ) : null}
                </div>
              )}
            </FxCard>
          ) : (
            <p className={panel.muted}>
              {draft.kind === 'position-shape' ? t('fx.drives.panTilt') : t('fx.drives.color')}
            </p>
          )}

          {usesWaveform ? (
            <FxCard title={t('fx.waveform.title')} set={marked?.waveform ?? false}>
              <IconChoices
                label={t('fx.waveform.title')}
                value={draft.waveform}
                options={waveformOptions}
                disabled={!canEdit}
                onChange={(waveform) => patch({ waveform })}
                testId="fx-waveforms"
              />
            </FxCard>
          ) : null}

          {draft.kind === 'position-shape' ? (
            <FxCard title={t('fx.shape.title')} set={marked?.shape ?? false}>
              <IconChoices
                label={t('fx.shape.title')}
                value={draft.shape}
                options={shapeOptions}
                disabled={!canEdit}
                onChange={(shape) => patch({ shape })}
                testId="fx-shapes"
              />
            </FxCard>
          ) : null}

          {draft.kind === 'color-chase' ? (
            <FxCard title={t('fx.colors.title')} set={marked?.colors ?? false}>
              <ChaseColors
                colors={draft.colors}
                onChange={(colors) => patch({ colors })}
                error={errorOf('colors')}
              />
            </FxCard>
          ) : null}

          <FxCard title={t('fx.rate.title')} set={marked?.rate ?? false}>
            <RateControl
              rate={draft.rate}
              onChange={(rate) => patch({ rate })}
              error={errorOf('rate')}
            />
            {draft.rate.mode === 'tempo' ? (
              <p className={panel.muted}>{t('fx.rate.tempoHint')}</p>
            ) : null}
          </FxCard>

          <FxCard title={t('fx.level.title')} set={marked?.level ?? false}>
            <div className={styles.fields}>
              {usesLevel ? (
                <>
                  <RangeNumber
                    label={t('fx.level.size')}
                    tip={t('fx.tips.level.size')}
                    value={Math.round(draft.size * 100)}
                    min={0}
                    max={100}
                    step={1}
                    unit="%"
                    disabled={!canEdit}
                    error={errorOf('size')}
                    onChange={(v) => patch({ size: Math.max(0, v) / 100 })}
                  />
                  <RangeNumber
                    label={t('fx.level.offset')}
                    tip={t('fx.tips.level.offset')}
                    value={Math.round(draft.offset * 100)}
                    min={-100}
                    max={100}
                    step={1}
                    unit="%"
                    disabled={!canEdit}
                    error={errorOf('offset')}
                    onChange={(v) => patch({ offset: v / 100 })}
                  />
                </>
              ) : null}
              {usesDuty ? (
                <RangeNumber
                  label={t(draft.kind === 'color-chase' ? 'fx.level.hold' : 'fx.level.duty')}
                  tip={t(
                    draft.kind === 'color-chase' ? 'fx.tips.level.hold' : 'fx.tips.level.duty',
                  )}
                  value={Math.round((draft.duty ?? 0.5) * 100)}
                  min={1}
                  max={100}
                  step={1}
                  unit="%"
                  disabled={!canEdit}
                  error={errorOf('duty')}
                  hint={draft.kind === 'color-chase' ? t('fx.level.holdHint') : undefined}
                  onChange={(v) => patch({ duty: Math.min(1, Math.max(0.01, v / 100)) })}
                />
              ) : null}
            </div>
            {usesLevel ? (
              <div className={styles.segmented} role="group" aria-label={t('fx.level.mode')}>
                {(['relative', 'absolute'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={styles.segment}
                    aria-pressed={draft.mode === mode}
                    disabled={!canEdit}
                    title={t(`fx.level.modeHint.${mode}`)}
                    onClick={() => patch({ mode })}
                  >
                    {t(`fx.level.${mode}`)}
                  </button>
                ))}
              </div>
            ) : null}
          </FxCard>

          <FxCard title={t('fx.phase.title')} set={marked?.phase ?? false}>
            <div className={styles.fields}>
              <RangeNumber
                label={t('fx.phase.start')}
                tip={t('fx.tips.phase.start')}
                value={draft.phase.start}
                min={0}
                max={360}
                step={1}
                unit="°"
                disabled={!canEdit}
                error={errorOf('phase')}
                onChange={(start) => patch({ phase: { ...draft.phase, start } })}
              />
              {!spatial ? (
                <RangeNumber
                  label={t('fx.phase.spread')}
                  tip={t('fx.tips.phase.spread')}
                  value={draft.phase.spreadDeg}
                  min={0}
                  max={360}
                  step={1}
                  unit="°"
                  disabled={!canEdit}
                  hint={t('fx.phase.spreadHint')}
                  onChange={(spreadDeg) => patch({ phase: { ...draft.phase, spreadDeg } })}
                />
              ) : null}
            </div>
            {!spatial ? (
              <div className={styles.fields}>
                <Field
                  label={t('fx.phase.blocks')}
                  tip={t('fx.tips.phase.blocks')}
                  error={errorOf('grouping')}
                >
                  <input
                    className={controls.input}
                    type="number"
                    min={1}
                    step={1}
                    value={draft.grouping.blocks}
                    disabled={!canEdit}
                    onChange={(event) =>
                      patch({
                        grouping: {
                          ...draft.grouping,
                          blocks: Math.max(1, Math.round(Number(event.target.value) || 1)),
                        },
                      })
                    }
                  />
                </Field>
                <Field label={t('fx.phase.wings')} tip={t('fx.tips.phase.wings')}>
                  <input
                    className={controls.input}
                    type="number"
                    min={1}
                    step={1}
                    value={draft.grouping.wings}
                    disabled={!canEdit}
                    onChange={(event) =>
                      patch({
                        grouping: {
                          ...draft.grouping,
                          wings: Math.max(1, Math.round(Number(event.target.value) || 1)),
                        },
                      })
                    }
                  />
                </Field>
                <Field
                  label={t('fx.phase.direction')}
                  tip={t(`fx.tips.phase.${draft.grouping.direction}`)}
                >
                  <select
                    className={controls.select}
                    value={draft.grouping.direction}
                    disabled={!canEdit}
                    onChange={(event) =>
                      patch({
                        grouping: {
                          ...draft.grouping,
                          direction: event.target.value as EffectDraft['grouping']['direction'],
                        },
                      })
                    }
                  >
                    {GROUPING_DIRECTIONS.map((d) => (
                      <option key={d} value={d} title={t(`fx.tips.phase.${d}`)}>
                        {t(`fx.phase.directions.${d}`)}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
            ) : (
              <div className={styles.fields}>
                <Field label={t('fx.spatial.axis')} tip={t('fx.tips.spatial.axis')}>
                  <select
                    className={controls.select}
                    value={draft.spatial.axis}
                    disabled={!canEdit}
                    onChange={(event) =>
                      patch({
                        spatial: {
                          ...draft.spatial,
                          axis: event.target.value as EffectDraft['spatial']['axis'],
                        },
                      })
                    }
                  >
                    {(['x', 'y', 'radial'] as const).map((axis) => (
                      <option key={axis} value={axis}>
                        {t(`fx.spatial.axes.${axis}`)}
                      </option>
                    ))}
                  </select>
                </Field>
                <RangeNumber
                  label={t('fx.spatial.width')}
                  tip={t('fx.tips.spatial.width')}
                  value={draft.spatial.widthM}
                  min={0.5}
                  max={40}
                  step={0.5}
                  unit="m"
                  disabled={!canEdit}
                  error={errorOf('spatial')}
                  hint={t('fx.spatial.widthHint')}
                  onChange={(widthM) => patch({ spatial: { ...draft.spatial, widthM } })}
                />
                <label className={controls.checkbox} title={t('fx.tips.spatial.reverse')}>
                  <input
                    type="checkbox"
                    checked={draft.grouping.direction === 'reverse'}
                    disabled={!canEdit}
                    onChange={(event) =>
                      patch({
                        grouping: {
                          ...draft.grouping,
                          direction: event.target.checked ? 'reverse' : 'forward',
                        },
                      })
                    }
                  />
                  {t('fx.spatial.reverse')}
                </label>
              </div>
            )}
          </FxCard>

          <FxCard title={t('fx.fade.title')} set={marked?.fade ?? false}>
            <div className={styles.fields}>
              <Field
                label={t('fx.fade.in')}
                tip={t('fx.tips.fade.in')}
                error={errorOf('fadeInSec')}
              >
                <input
                  className={controls.input}
                  type="number"
                  min={0}
                  step={0.5}
                  value={draft.fadeInSec}
                  disabled={!canEdit}
                  onChange={(event) =>
                    patch({ fadeInSec: Math.max(0, Number(event.target.value) || 0) })
                  }
                />
              </Field>
              <Field
                label={t('fx.fade.out')}
                tip={t('fx.tips.fade.out')}
                error={errorOf('fadeOutSec')}
              >
                <input
                  className={controls.input}
                  type="number"
                  min={0}
                  step={0.5}
                  value={draft.fadeOutSec}
                  disabled={!canEdit}
                  onChange={(event) =>
                    patch({ fadeOutSec: Math.max(0, Number(event.target.value) || 0) })
                  }
                />
              </Field>
            </div>
          </FxCard>
        </div>

        {showErrors && issues.length > 0 ? (
          <div className={controls.errorBanner} role="alert">
            {t('fx.errors.summary')}
          </div>
        ) : null}

        <div className={styles.actions} role="toolbar" aria-label={t('fx.actions')}>
          <Button
            size="touch"
            variant="primary"
            disabled={!mayApply || busy || targetIds.length === 0}
            title={applyTitle}
            onClick={() => void applyDraft()}
          >
            {t(
              inCue
                ? edited
                  ? 'fx.updateInCue'
                  : 'fx.addToCue'
                : edited
                  ? 'fx.update'
                  : 'fx.apply',
              { number: editTarget.cueNumber },
            )}
          </Button>
          {someSelected ? (
            <Button
              size="touch"
              disabled={!mayApply || busy}
              title={t('fx.updateSelectedHint')}
              onClick={() => void applyDraft(selectedTargets)}
            >
              {t('fx.updateSelected', { count: selectedTargets.length })}
            </Button>
          ) : null}
          <Button
            size="touch"
            variant="danger"
            disabled={!mayApply || !edited}
            title={edited && inCue ? t('fx.removeInCueHint') : undefined}
            onClick={() => void removeEdited()}
          >
            {t('fx.remove')}
          </Button>
          {someSelected ? (
            <Button
              size="touch"
              variant="danger"
              disabled={!mayApply}
              onClick={() => void removeEdited(selectedTargets)}
            >
              {t('fx.removeSelected', { count: selectedTargets.length })}
            </Button>
          ) : null}
          <span className={panel.spacer} />
          <Button
            size="touch"
            disabled={!canEdit || targetIds.length === 0}
            title={targetIds.length === 0 ? t('fx.saveNeedsSelection') : t('fx.library.saveHint')}
            onClick={() => setSaving(true)}
          >
            {t('fx.library.save')}
          </Button>
          <Button
            size="touch"
            disabled={!canEdit || selectionEffect === null}
            title={selectionEffect === null ? t('fx.preset.needsEffect') : t('fx.preset.saveHint')}
            onClick={() => setRecording(true)}
          >
            {t('fx.preset.save')}
          </Button>
        </div>
      </div>

      <section
        className={styles.section}
        aria-label={t('fx.running.title')}
        data-testid="fx-running"
      >
        <div className={styles.listHead}>
          <h3 className={panel.sectionTitle}>{t('fx.running.title')}</h3>
          <Button
            disabled={!canEdit || running.length === 0}
            onClick={() => void programmerFx.clear()}
          >
            {t('fx.running.clear')}
          </Button>
        </div>
        {running.length === 0 ? (
          <p className={panel.muted}>{t('fx.running.empty')}</p>
        ) : (
          <ul className={styles.list}>
            {running.map((effect) => {
              const Icon = KIND_ICONS[effect.kind];
              return (
                <li
                  key={effect.id}
                  className={`${styles.row} ${assignments.effectIds.has(effect.id) ? styles.assigned : ''}`}
                  data-effect-id={effect.id}
                  data-assigned={assignments.effectIds.has(effect.id) ? 'true' : undefined}
                >
                  <Icon size={20} />
                  <span className={styles.rowName}>{effect.name}</span>
                  <span className={styles.rowMeta}>{summary(effect)}</span>
                  <Button
                    disabled={!canEdit || !preferLive}
                    title={preferLive ? undefined : t('fx.running.editLiveOnly')}
                    aria-label={t('fx.running.edit', { name: effect.name })}
                    onClick={() => editRunning(effect)}
                  >
                    {t('fx.running.editShort')}
                  </Button>
                  <Button
                    variant="danger"
                    disabled={!canEdit}
                    aria-label={t('fx.running.stop', { name: effect.name })}
                    onClick={() => void programmerFx.remove(effect.id)}
                  >
                    {t('fx.running.stopShort')}
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section
        className={styles.section}
        aria-label={t('fx.library.title')}
        data-testid="fx-library"
      >
        <h3 className={panel.sectionTitle}>{t('fx.library.title')}</h3>
        {library.isError ? (
          <p className={panel.muted}>{t('fx.library.unavailable')}</p>
        ) : library.isPending ? (
          <p className={panel.muted}>{t('common.loading')}</p>
        ) : library.data.length === 0 ? (
          <p className={panel.muted}>{t('fx.library.empty')}</p>
        ) : (
          <ul className={styles.list}>
            {library.data.map((entry) => {
              const Icon = KIND_ICONS[entry.effect.kind];
              return (
                <li key={entry.id} className={styles.row} data-library-id={entry.id}>
                  <Icon size={20} />
                  <span className={styles.rowName}>{entry.name}</span>
                  <span className={styles.rowMeta}>{summary(entry.effect)}</span>
                  <Button
                    variant="primary"
                    disabled={!mayApply || selection.length === 0}
                    title={selection.length === 0 ? t('fx.applyNeedsSelection') : undefined}
                    aria-label={t('fx.library.apply', { name: entry.name })}
                    onClick={() => void applyTemplate(entry)}
                  >
                    {t('fx.library.applyShort')}
                  </Button>
                  <Button
                    aria-label={t('fx.library.edit', { name: entry.name })}
                    onClick={() => editTemplate(entry)}
                  >
                    {t('fx.library.editShort')}
                  </Button>
                  <Button
                    disabled={!canEdit}
                    aria-label={t('fx.library.rename', { name: entry.name })}
                    onClick={() => setRenaming(entry)}
                  >
                    {t('fx.library.renameShort')}
                  </Button>
                  <Button
                    variant="danger"
                    disabled={!canEdit}
                    aria-label={t('fx.library.delete', { name: entry.name })}
                    onClick={() => setDeleting(entry)}
                  >
                    {t('fx.library.deleteShort')}
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <RecordPresetDialog open={recording} category="Effects" onClose={() => setRecording(false)} />
      <PromptDialog
        open={saving}
        onOpenChange={setSaving}
        title={t('fx.library.saveTitle')}
        label={t('fx.name')}
        initialValue={named.name}
        confirmLabel={t('fx.library.save')}
        busy={libraryActions.busy}
        onSubmit={(name) => void saveTemplate(name)}
      />
      <PromptDialog
        open={renaming !== null}
        onOpenChange={(open) => {
          if (!open) setRenaming(null);
        }}
        title={t('fx.library.renameTitle')}
        label={t('fx.name')}
        initialValue={renaming?.name ?? ''}
        confirmLabel={t('fx.library.renameShort')}
        busy={libraryActions.busy}
        onSubmit={(name) => {
          const entry = renaming;
          if (!entry) return;
          void libraryActions.rename(entry, name).then(
            () => setRenaming(null),
            () => undefined,
          );
        }}
      />
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        title={t('fx.library.deleteTitle', { name: deleting?.name ?? '' })}
        message={t('fx.library.deleteMessage')}
        confirmLabel={t('fx.library.deleteShort')}
        danger
        busy={libraryActions.busy}
        onConfirm={() => {
          const entry = deleting;
          if (!entry) return;
          void libraryActions.remove(entry).then(
            () => setDeleting(null),
            () => undefined,
          );
        }}
      />
    </div>
  );
}

/** A card of the editor; `set` marks it as holding values of the selection's effect. */
function FxCard(props: { title: string; set: boolean; children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <section
      className={`${styles.section} ${props.set ? styles.sectionSet : ''}`}
      aria-label={props.title}
      data-set={props.set ? 'true' : undefined}
    >
      <div className={styles.cardHead}>
        <h3 className={panel.sectionTitle}>{props.title}</h3>
        {props.set ? <span className={styles.setBadge}>{t('fx.setBadge')}</span> : null}
      </div>
      {props.children}
    </section>
  );
}

export const effectsPanel = definePanel({
  id: 'effects',
  titleKey: 'fx.panelTitle',
  descriptionKey: 'fx.panelDescription',
  icon: EffectsIcon,
  component: EffectsPanel,
  permission: 'program.edit',
  singleton: true,
  tabMark: EffectsTabMark,
});

/** The Effects tab is underlined when a running effect plays on a selected fixture (SPEC §10.2). */
function EffectsTabMark(props: { children: ReactNode }) {
  const assignments = useSelectionAssignments();
  return <SetMark on={assignments.effectIds.size > 0}>{props.children}</SetMark>;
}
