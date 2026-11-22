import { programmerSetColor, programmerSetIntensity } from '@beacon/core';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditTarget } from '../../api/edit-target.js';
import { profileMap, useFixtures, useProfiles } from '../../api/rig-queries.js';
import { COLOR_SWATCHES, intentFromSrgb, parseHex } from '../../lib/color-math.js';
import {
  deriveLayout,
  percent,
  programmedValues,
  summarizeRaw,
} from '../../lib/programmer-model.js';
import { useOptimisticValue, useThrottledSender } from '../../lib/use-live-value.js';
import { Fader } from '../../ui/fader.js';
import styles from './quick-controls.module.css';

const LEVELS = [0, 0.5, 1] as const;

/**
 * A quick look for the selected fixtures, right on the plan: an intensity fader and colour
 * swatches. It edits the current edit target: your programmer (live) or the one selected cue
 * (the plan then previews that cue, so you see what you change). Nothing is shown to users who
 * cannot edit, and the controls are disabled when the target cannot be edited (several cues
 * selected, Show Lock).
 */
export function PlanQuickControls({ selection }: { selection: readonly string[] }) {
  const { t } = useTranslation();
  const target = useEditTarget();
  const fixtures = useFixtures();
  const profiles = useProfiles();
  const layout = useMemo(
    () =>
      deriveLayout(
        selection,
        new Map((fixtures.data ?? []).map((f) => [f.id as string, f])),
        profileMap(profiles.data),
      ),
    [selection, fixtures.data, profiles.data],
  );
  const intensityIds = layout.intensity?.fixtureIds ?? [];
  const colorIds = layout.color?.fixtureIds ?? [];
  const shown = summarizeRaw(programmedValues(target.values, intensityIds, ['Dimmer']));
  const [level, setLevel] = useOptimisticValue(shown.kind === 'value' ? shown.value : 0);
  const { run } = target;
  const send = useThrottledSender((value: number) => {
    void run(programmerSetIntensity, { fixtureIds: intensityIds, level: value });
  });
  const disabled = !target.editable;

  if (selection.length === 0) {
    return (
      <p className={styles.hint} data-testid="plan-quick-empty">
        {t('editTarget.quickNeedFixtures')}
      </p>
    );
  }
  if (intensityIds.length === 0 && colorIds.length === 0) return null;

  return (
    <div
      className={styles.root}
      role="group"
      aria-label={t('editTarget.quick')}
      data-testid="plan-quick-controls"
    >
      {intensityIds.length > 0 ? (
        <div className={styles.group}>
          <span className={styles.label}>{t('editTarget.quickIntensity')}</span>
          <Fader
            className={styles.fader}
            label={t('programmer.intensityFader')}
            value={level}
            active={shown.kind === 'value'}
            disabled={disabled}
            onChange={(value) => {
              setLevel(value);
              send.push(value);
            }}
            onCommit={() => send.flush()}
          />
          <output className={styles.readout} aria-label={t('programmer.intensityValue')}>
            {shown.kind === 'value' ? `${percent(level)}%` : '—'}
          </output>
          {LEVELS.map((quick) => (
            <button
              key={quick}
              type="button"
              className={styles.level}
              disabled={disabled}
              aria-label={
                quick === 1
                  ? t('programmer.levelFull')
                  : t('programmer.levelPercent', { n: quick * 100 })
              }
              onClick={() => {
                setLevel(quick);
                send.cancel();
                void run(programmerSetIntensity, { fixtureIds: intensityIds, level: quick });
              }}
            >
              {quick === 1 ? t('editTarget.quickFull') : `${quick * 100}`}
            </button>
          ))}
        </div>
      ) : null}
      {colorIds.length > 0 ? (
        <div className={styles.group}>
          <span className={styles.label}>{t('editTarget.quickColor')}</span>
          <div className={styles.swatches} role="group" aria-label={t('editTarget.swatches')}>
            {COLOR_SWATCHES.map((swatch) => (
              <button
                key={swatch.key}
                type="button"
                className={styles.swatch}
                style={{ background: swatch.hex }}
                disabled={disabled}
                data-swatch={swatch.key}
                aria-label={t(`programmer.swatch.${swatch.key}`)}
                title={t(`programmer.swatch.${swatch.key}`)}
                onClick={() => {
                  const rgb = parseHex(swatch.hex);
                  if (!rgb) return;
                  void run(programmerSetColor, {
                    fixtureIds: colorIds,
                    color: { ...intentFromSrgb(rgb), whiteBoost: false },
                  });
                }}
              />
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
