import { programmerClear, programmerSetMode } from '@beacon/core';
import type { ProgrammerMode } from '@beacon/core';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditTarget } from '../api/edit-target.js';
import { useProgramHistory } from '../api/history.js';
import { useLiveCommand } from '../api/live-command.js';
import { useLiveRelease } from '../api/live-holds.js';
import { PresetLinksContext, presetLinksOf, usePresetSource } from '../api/preset-links.js';
import { useProgrammer } from '../api/programmer.js';
import { profileMap, useFixtures, useProfiles } from '../api/rig-queries.js';
import { useCan } from '../api/session.js';
import { deriveLayout, placeholderLayout, programmedAttributes } from '../lib/programmer-model.js';
import { useOptimisticValue } from '../lib/use-live-value.js';
import { useFixtureSelection } from '../state/selection.js';
import { useSelectionAssignments } from '../api/selection-assignments.js';
import { Button } from '../ui/button.js';
import { SetMark } from '../ui/set-mark.js';
import { SlidersIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { AttributeRows } from './programmer/attributes.js';
import { EffectsSection } from './programmer/effects.js';
import { ColorSection } from './programmer/color.js';
import { IntensitySection } from './programmer/intensity.js';
import { LiveHoldsCard } from './programmer/live-holds-card.js';
import { PositionSection } from './programmer/position.js';
import { SectionFrame } from './programmer/section.js';
import type { SectionProps } from './programmer/section.js';
import styles from './programmer.module.css';
import { FanDialog } from './fan-dialog.js';
import { definePanel } from './panel-definition.js';
import type { ReactNode } from 'react';

const NAMES_SHOWN = 4;

/**
 * Fixture Controls (SPEC §10.2): attribute controls for the selected fixtures, shaped by what
 * their profiles actually have. Edits go to the edit target: Live (the caller's server-side
 * programmer buffer, shown in the Cuelists panel's Live tab) or the one selected cue. Values the
 * target holds are marked. Clearing happens in the Cuelists panel (Live tab). A buffer that is
 * blind (an AI assistant or the API made it so) is staged and previewed, never output; the
 * banner has the way back to live and a Clear. Live never writes into a cue: copy its values
 * (Ctrl+C) and paste them into a cue instead.
 */
function ProgrammerPanel() {
  const { t } = useTranslation();
  const can = useCan();
  const canEdit = can('program.edit');
  const run = useLiveCommand();
  const selection = useFixtureSelection();
  const buffer = useProgrammer();
  const fixtures = useFixtures();
  const profiles = useProfiles();
  // Where the value controls send: Live, or the one cue selected in the Cuelists panel.
  const target = useEditTarget();
  // Ctrl+Z undoes edits to a cue (they are show data on the undo history); Live values are not
  // on it, so with Live as the target the key is left alone.
  const history = useProgramHistory();
  const editingCue = target.kind !== 'live';

  const [fanOpen, setFanOpen] = useState(false);
  const [mode, setModeShown] = useOptimisticValue<ProgrammerMode>(buffer?.mode ?? 'live');

  const fixtureById = useMemo(
    () => new Map((fixtures.data ?? []).map((fixture) => [fixture.id as string, fixture])),
    [fixtures.data],
  );
  const profileById = useMemo(() => profileMap(profiles.data), [profiles.data]);
  const idle = selection.length === 0;
  const layout = useMemo(
    () =>
      idle
        ? placeholderLayout({
            Zoom: t('programmer.placeholder.zoom'),
            Focus: t('programmer.placeholder.focus'),
            Iris: t('programmer.placeholder.iris'),
            Strobe: t('programmer.placeholder.strobe'),
          })
        : deriveLayout(selection, fixtureById, profileById),
    [idle, selection, fixtureById, profileById, t],
  );

  // Live's own values, and what the controls show: those, or what the target cue holds.
  const programmerValues = buffer?.values;
  const values = target.values;
  const valueCount = useMemo(
    () => Object.values(programmerValues ?? {}).reduce((n, own) => n + Object.keys(own).length, 0),
    [programmerValues],
  );
  const presetSource = usePresetSource();
  const links = useMemo(
    () => presetLinksOf(selection, values, presetSource),
    [selection, values, presetSource],
  );
  const effects = useMemo(() => buffer?.effects ?? [], [buffer?.effects]);
  /** Anything the programmer holds that a clear would act on. */
  const hasProgrammed = valueCount > 0 || effects.length > 0;
  const blind = mode === 'blind';
  const stepping = buffer?.stepping ?? null;

  // ---- actions -----------------------------------------------------------------------------

  const releaseLive = useLiveRelease();

  /** Blind is only entered from elsewhere (the AI, a remote, the API): this is the way out. */
  const goLive = () => {
    setModeShown('live');
    void run(programmerSetMode, { mode: 'live' });
  };

  const clearAll = () => void run(programmerClear, {});

  // ---- view --------------------------------------------------------------------------------

  const sectionProps: SectionProps = {
    layout,
    values,
    canEdit: target.editable && !idle,
    run: target.run,
    release: (a, f) => (editingCue ? target.release(a, f) : void releaseLive(a, f)),
  };
  const editsTo =
    target.blocked === 'readOnly'
      ? t('editTarget.readOnly')
      : target.blocked === 'locked'
        ? t('editTarget.locked')
        : target.kind === 'cue'
          ? t('programmer.editsToCue', { number: target.cueNumber })
          : target.kind === 'many'
            ? t('editTarget.many')
            : t('programmer.editsToLive');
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
    <div className={panel.root} onKeyDown={target.kind === 'cue' ? history.onKeyDown : undefined}>
      {target.kind === 'cue' ? (
        <LiveHoldsCard selection={selection} cueNumber={target.cueNumber} canEdit={canEdit} />
      ) : null}
      {blind && !editingCue ? (
        <div className={styles.blindBanner} role="status" data-blind="true">
          <strong>{t('programmer.blindBanner')}</strong>
          <span>{t('programmer.blindBannerText')}</span>
          <span className={styles.spacer} />
          <Button
            size="touch"
            variant="danger"
            disabled={!canEdit || !hasProgrammed}
            title={t('live.clearHint')}
            onClick={clearAll}
          >
            {t('live.clear')}
          </Button>
          {can('programmer.live') ? (
            <Button
              size="touch"
              variant="primary"
              disabled={!canEdit}
              title={t('programmer.goLiveHint')}
              onClick={goLive}
            >
              {t('programmer.goLive')}
            </Button>
          ) : null}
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
        <Button
          size="touch"
          disabled={selection.length < 2 || !target.editable}
          title={selection.length < 2 ? t('programmer.fanNeedTwo') : t('programmer.fanHint')}
          onClick={() => setFanOpen(true)}
        >
          {t('programmer.fan')}
        </Button>
        <span
          className={styles.editsTo}
          data-testid="edits-to"
          data-kind={target.kind}
          data-cue-live={target.cueIsLive ? 'true' : undefined}
          title={t('programmer.editsToHint')}
        >
          {editsTo}
        </span>
      </div>

      <PresetLinksContext value={links}>
        <div
          className={`${styles.body} ${idle ? styles.idle : ''}`}
          inert={idle}
          data-idle={idle ? 'true' : undefined}
        >
          {nothingToControl ? (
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
      </PresetLinksContext>

      <p className={styles.shortcuts}>{t('programmer.nudgeHint')}</p>
      <p className={styles.shortcuts}>{t('shortcuts.help')}</p>
      {fanOpen ? <FanDialog open onOpenChange={setFanOpen} fixtureIds={selection} /> : null}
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
  tabMark: ProgrammerTabMark,
});

/**
 * The Fixture Controls tab marks when the edit target holds a value for a selected fixture, or an
 * effect plays on one (SPEC §10.2), like the pools' tabs.
 */
function ProgrammerTabMark(props: { children: ReactNode }) {
  const selection = useFixtureSelection();
  const target = useEditTarget();
  const assignments = useSelectionAssignments();
  const set =
    selection.length > 0 &&
    (programmedAttributes(target.values, selection).size > 0 || assignments.effectIds.size > 0);
  return <SetMark on={set}>{props.children}</SetMark>;
}
