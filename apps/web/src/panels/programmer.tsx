import {
  cueUpdateFromProgrammer,
  programmerClear,
  programmerHighlight,
  programmerSetAttribute,
  programmerSetMode,
  selectionNext,
  selectionPrev,
} from '@beacon/core';
import type { ProgrammerMode } from '@beacon/core';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditTarget } from '../api/edit-target.js';
import { programmerSetEffect } from '../api/effects-contract.js';
import { useLiveCommand } from '../api/live-command.js';
import { useProgrammer } from '../api/programmer.js';
import { useCuelist, useProgramRun } from '../api/program.js';
import { profileMap, useFixtures, useProfiles } from '../api/rig-queries.js';
import { useCan } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { deriveLayout, remainingProgrammerCalls } from '../lib/programmer-model.js';
import { useOptimisticValue } from '../lib/use-live-value.js';
import { useCueFocus } from '../state/cue-focus.js';
import { fixtureSelection, useFixtureSelection } from '../state/selection.js';
import { applyServerSelection, flushSelectionSync } from '../state/selection-sync.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { ConfirmDialog } from '../ui/dialog.js';
import { SlidersIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { useToast } from '../ui/toast.js';
import { EditTargetBanner } from './edit-target-banner.js';
import { AttributeRows } from './programmer/attributes.js';
import { BlindBar } from './programmer/blind.js';
import { EffectsSection } from './programmer/effects.js';
import { ColorSection } from './programmer/color.js';
import { IntensitySection } from './programmer/intensity.js';
import { PositionSection } from './programmer/position.js';
import { RecordCueDialog, RecordPresetDialog } from './programmer/record.js';
import { SectionFrame } from './programmer/section.js';
import type { SectionProps } from './programmer/section.js';
import styles from './programmer.module.css';
import { definePanel } from './panel-definition.js';

const FADE_CHOICES = [0, 1, 2, 5] as const;
const NAMES_SHOWN = 4;

/**
 * Programmer (SPEC §10.2): attribute controls for the selected fixtures, shaped by what their
 * profiles actually have. Edits go to the caller's server-side programmer buffer; values the
 * programmer holds are marked, and the record bar writes them into cues and presets. A blind
 * programmer stages everything and commits it into a chosen cue or preset.
 */
function ProgrammerPanel() {
  const { t } = useTranslation();
  const can = useCan();
  const canEdit = can('program.edit');
  const run = useLiveCommand();
  const program = useProgramRun();
  const toast = useToast();
  const selection = useFixtureSelection();
  const buffer = useProgrammer();
  const fixtures = useFixtures();
  const profiles = useProfiles();
  const focus = useCueFocus();
  const focusedCuelist = useCuelist(focus.cuelistId);
  // Where the value controls send: the programmer, or the one cue selected in the Cuelists panel.
  const target = useEditTarget();
  const editingCue = target.kind !== 'live';

  const [recordCue, setRecordCue] = useState(false);
  const [recordPreset, setRecordPreset] = useState(false);
  const [updateCue, setUpdateCue] = useState(false);
  const [busy, setBusy] = useState(false);
  const [fade, setFade] = useState<number>(0);
  const [mode, setModeShown] = useOptimisticValue<ProgrammerMode>(buffer?.mode ?? 'live');

  const fixtureById = useMemo(
    () => new Map((fixtures.data ?? []).map((fixture) => [fixture.id as string, fixture])),
    [fixtures.data],
  );
  const profileById = useMemo(() => profileMap(profiles.data), [profiles.data]);
  const layout = useMemo(
    () => deriveLayout(selection, fixtureById, profileById),
    [selection, fixtureById, profileById],
  );

  // The programmer's own values (the counts, Clear and Record work on these) ...
  const programmerValues = buffer?.values;
  // ... and what the controls show: the programmer's, or what the target cue holds.
  const values = target.values;
  const valueCount = useMemo(
    () => Object.values(programmerValues ?? {}).reduce((n, own) => n + Object.keys(own).length, 0),
    [programmerValues],
  );
  const effects = useMemo(() => buffer?.effects ?? [], [buffer?.effects]);
  /** Anything the programmer holds that a record or clear would act on. */
  const hasProgrammed = valueCount > 0 || effects.length > 0;
  const blind = mode === 'blind';
  const highlight = buffer?.highlight ?? false;
  const stepping = buffer?.stepping ?? null;
  const focusedCue = focusedCuelist.data?.cues.find((cue) => cue.id === focus.cueId);

  // ---- actions -----------------------------------------------------------------------------

  const release = async (attributes: readonly string[], fixtureIds: readonly string[]) => {
    if (!programmerValues) return;
    const calls = remainingProgrammerCalls(
      programmerValues,
      new Set(attributes),
      new Set(fixtureIds),
    );
    // The server can only clear the whole programmer, so clear and put the rest back.
    await run(programmerClear, {});
    await Promise.all(
      calls.map((call) =>
        run(programmerSetAttribute, {
          fixtureIds: call.fixtureIds,
          attribute: call.attribute,
          value: call.value,
        }),
      ),
    );
    // Clear takes the effects with it: put them back.
    await Promise.all(effects.map((effect) => run(programmerSetEffect, { effect })));
    if (highlight) await run(programmerHighlight, { on: true });
  };

  const step = async (direction: 'next' | 'prev') => {
    await flushSelectionSync();
    const result = await run(direction === 'next' ? selectionNext : selectionPrev, {});
    if (result) applyServerSelection(result.selection);
  };

  const toggleHighlight = async () => {
    await flushSelectionSync();
    await run(programmerHighlight, { on: !highlight });
  };

  const setMode = (next: ProgrammerMode) => {
    if (next === mode) return;
    setModeShown(next);
    void run(programmerSetMode, { mode: next });
  };

  const clearProgrammer = () => {
    void run(programmerClear, fade > 0 ? { fadeSec: fade } : {});
  };

  const doUpdateCue = async () => {
    if (!focusedCue || !focus.cuelistId) return;
    setBusy(true);
    try {
      await program(cueUpdateFromProgrammer, {
        cuelistId: focus.cuelistId,
        cueId: focusedCue.id,
        recordAs: 'reference',
      });
      setUpdateCue(false);
      toast.push({
        kind: 'success',
        message: t('programmer.updatedCue', {
          number: focusedCue.number,
          cuelist: focusedCuelist.data?.name ?? '',
        }),
      });
    } catch (error) {
      setUpdateCue(false);
      toast.push({ kind: 'error', message: errorMessage(t, error) });
    } finally {
      setBusy(false);
    }
  };

  // ---- view --------------------------------------------------------------------------------

  const sectionProps: SectionProps = {
    layout,
    values,
    canEdit: target.editable,
    run: target.run,
    release: (a, f) => (editingCue ? target.release(a, f) : void release(a, f)),
  };
  const names = layout.fixtures.slice(0, NAMES_SHOWN).map((f) => f.name);
  const more = layout.fixtures.length - names.length;
  const nothingToControl =
    selection.length > 0 &&
    !layout.intensity &&
    !layout.color &&
    !layout.position &&
    layout.beam.length === 0 &&
    layout.control.length === 0;

  return (
    <div className={panel.root}>
      <EditTargetBanner />
      {blind && !editingCue ? (
        <div className={styles.blindBanner} role="status" data-blind="true">
          <strong>{t('programmer.blindBanner')}</strong>
          <span>{t('programmer.blindBannerText')}</span>
        </div>
      ) : null}

      <div className={styles.header}>
        <div className={styles.selectionSummary} aria-live="polite">
          <span className={styles.selectionCount}>
            {t('programmer.selected', { count: selection.length })}
          </span>
          {names.length > 0 ? (
            <span className={styles.selectionNames}>
              {names.join(', ')}
              {more > 0 ? ` ${t('programmer.more', { count: more })}` : ''}
            </span>
          ) : (
            <span className={styles.selectionNames}>{t('programmer.selectHint')}</span>
          )}
          {stepping ? (
            <span className={styles.stepping}>
              {t('programmer.stepping', { index: stepping.index + 1, total: stepping.total })}
            </span>
          ) : null}
        </div>
        <div className={styles.headerButtons} role="toolbar" aria-label={t('programmer.toolbar')}>
          <Button
            size="touch"
            disabled={!canEdit || selection.length === 0}
            aria-label={t('programmer.prevFixture')}
            title={t('programmer.prevFixture')}
            onClick={() => void step('prev')}
          >
            {t('programmer.prev')}
          </Button>
          <Button
            size="touch"
            disabled={!canEdit || selection.length === 0}
            aria-label={t('programmer.nextFixture')}
            title={t('programmer.nextFixture')}
            onClick={() => void step('next')}
          >
            {t('programmer.next')}
          </Button>
          <Button
            size="touch"
            variant={highlight ? 'primary' : 'default'}
            aria-pressed={highlight}
            disabled={!canEdit || selection.length === 0 || blind}
            title={blind ? t('programmer.highlightLiveOnly') : t('programmer.highlightHint')}
            onClick={() => void toggleHighlight()}
          >
            {t('programmer.highlight')}
          </Button>
          <Button
            size="touch"
            disabled={selection.length === 0}
            title={t('programmer.clearSelectionHint')}
            onClick={() => fixtureSelection.clear()}
          >
            {t('programmer.clearSelection')}
          </Button>
          <span className={styles.modeSwitch} role="group" aria-label={t('programmer.modeLabel')}>
            <Button
              size="touch"
              variant={!blind ? 'primary' : 'default'}
              aria-pressed={!blind}
              disabled={!canEdit}
              onClick={() => setMode('live')}
            >
              {t('programmer.live')}
            </Button>
            <Button
              size="touch"
              variant={blind ? 'primary' : 'default'}
              aria-pressed={blind}
              disabled={!canEdit}
              onClick={() => setMode('blind')}
            >
              {t('programmer.blind')}
            </Button>
          </span>
          <span className={styles.clearGroup}>
            <label className={styles.inlineField}>
              <span>{t('programmer.fade')}</span>
              <select
                className={controls.select}
                aria-label={t('programmer.clearFade')}
                value={fade}
                onChange={(event) => setFade(Number(event.target.value))}
              >
                {FADE_CHOICES.map((seconds) => (
                  <option key={seconds} value={seconds}>
                    {seconds === 0 ? t('programmer.fadeNone') : `${seconds} s`}
                  </option>
                ))}
              </select>
            </label>
            <Button
              size="touch"
              variant="danger"
              disabled={!canEdit || !hasProgrammed}
              onClick={clearProgrammer}
            >
              {t('programmer.clear')}
            </Button>
          </span>
        </div>
      </div>

      {blind ? (
        <BlindBar
          target={buffer?.target ?? null}
          hasValues={hasProgrammed}
          canEdit={canEdit}
          run={run}
        />
      ) : null}

      <div className={styles.body}>
        {selection.length === 0 ? (
          <div className={panel.empty}>{t('programmer.emptySelection')}</div>
        ) : nothingToControl ? (
          <div className={panel.empty}>{t('programmer.nothingToControl')}</div>
        ) : null}
        {layout.intensity ? <IntensitySection {...sectionProps} /> : null}
        {layout.color ? <ColorSection {...sectionProps} /> : null}
        {layout.position ? <PositionSection {...sectionProps} /> : null}
        {layout.beam.length > 0 ? (
          <SectionFrame
            title={t('programmer.beam')}
            active={layout.beam.some((c) => valuesHeld(values, c.fixtureIds, c.attribute))}
            testId="beam"
          >
            <AttributeRows {...sectionProps} controls={layout.beam} />
          </SectionFrame>
        ) : null}
        {layout.control.length > 0 ? (
          <details className={styles.controlDetails}>
            <summary>{t('programmer.control')}</summary>
            <AttributeRows {...sectionProps} controls={layout.control} />
          </details>
        ) : null}
        {editingCue ? (
          <p className={panel.muted} data-testid="edit-target-effects-note">
            {t('editTarget.effectsNote')}
          </p>
        ) : (
          <EffectsSection effects={effects} canEdit={canEdit} />
        )}
      </div>

      <p className={styles.shortcuts}>{t('shortcuts.help')}</p>

      <div className={styles.recordBar} role="toolbar" aria-label={t('programmer.recordBar')}>
        <span className={styles.valueCount} aria-live="polite">
          {t('programmer.valueCount', { count: valueCount })}
          {effects.length > 0 ? ` · ${t('programmer.effectCount', { count: effects.length })}` : ''}
        </span>
        <span className={styles.spacer} />
        <Button
          size="touch"
          variant="primary"
          disabled={!canEdit}
          title={t('programmer.recordCueHint')}
          onClick={() => setRecordCue(true)}
        >
          {t('programmer.recordCue')}
        </Button>
        <Button
          size="touch"
          disabled={!canEdit || !focusedCue || !hasProgrammed}
          title={focusedCue ? t('programmer.updateCueHint') : t('programmer.updateCueNeedsFocus')}
          onClick={() => setUpdateCue(true)}
        >
          {focusedCue
            ? t('programmer.updateCueNumber', { number: focusedCue.number })
            : t('programmer.updateCue')}
        </Button>
        <Button
          size="touch"
          disabled={!canEdit || !hasProgrammed}
          title={t('programmer.recordPresetHint')}
          onClick={() => setRecordPreset(true)}
        >
          {t('programmer.recordPreset')}
        </Button>
      </div>

      <RecordCueDialog open={recordCue} onClose={() => setRecordCue(false)} />
      <RecordPresetDialog
        open={recordPreset}
        onClose={() => setRecordPreset(false)}
        effectCount={effects.length}
      />
      <ConfirmDialog
        open={updateCue}
        onOpenChange={setUpdateCue}
        title={t('programmer.updateCueTitle', { number: focusedCue?.number ?? '' })}
        message={t('programmer.updateCueMessage', { cuelist: focusedCuelist.data?.name ?? '' })}
        confirmLabel={t('programmer.updateCue')}
        danger
        busy={busy}
        onConfirm={() => void doUpdateCue()}
      />
    </div>
  );
}

function valuesHeld(
  values: SectionProps['values'],
  fixtureIds: readonly string[],
  attribute: string,
): boolean {
  return fixtureIds.some((id) =>
    Object.keys((values as Record<string, object | undefined> | undefined)?.[id] ?? {}).some(
      (key) => key === attribute || key.startsWith(`${attribute}.`),
    ),
  );
}

export const programmerPanel = definePanel({
  id: 'programmer',
  titleKey: 'programmer.panelTitle',
  descriptionKey: 'programmer.panelDescription',
  icon: SlidersIcon,
  component: ProgrammerPanel,
  permission: 'program.edit',
  singleton: true,
});
