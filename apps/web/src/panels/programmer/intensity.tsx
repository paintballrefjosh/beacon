import { programmerSetAttribute, programmerSetIntensity } from '@beacon/core';
import { useTranslation } from 'react-i18next';
import { clamp01, percent, programmedValues, summarizeRaw } from '../../lib/programmer-model.js';
import { useOptimisticValue, useThrottledSender } from '../../lib/use-live-value.js';
import { Button } from '../../ui/button.js';
import { Fader } from '../../ui/fader.js';
import styles from '../programmer.module.css';
import { SectionFrame } from './section.js';
import type { SectionProps } from './section.js';

const QUICK_LEVELS = [0, 0.25, 0.5, 0.75, 1] as const;

/** Intensity: a big fader, quick levels and relative steps (`programmer.setIntensity`). */
export function IntensitySection({ layout, values, canEdit, run, release }: SectionProps) {
  const { t } = useTranslation();
  const ids = layout.intensity?.fixtureIds ?? [];
  const summary = summarizeRaw(programmedValues(values, ids, ['Dimmer']));
  const active = programmedValues(values, ids, ['Dimmer']).length > 0;
  const serverLevel = summary.kind === 'value' ? summary.value : 0;
  const [level, setLevel] = useOptimisticValue(serverLevel);
  const disabled = !canEdit || ids.length === 0;

  const send = useThrottledSender((value: number) => {
    void run(programmerSetIntensity, { fixtureIds: ids, level: value });
  });

  const move = (value: number) => {
    setLevel(value);
    send.push(value);
  };
  const jump = (value: number) => {
    setLevel(value);
    send.cancel();
    void run(programmerSetIntensity, { fixtureIds: ids, level: value });
  };
  const step = (delta: number) => {
    setLevel(clamp01(level + delta));
    send.cancel();
    void run(programmerSetAttribute, {
      fixtureIds: ids,
      attribute: 'Dimmer',
      value: { kind: 'relative', delta },
    });
  };

  return (
    <SectionFrame
      title={t('programmer.intensity')}
      active={active}
      testId="intensity"
      onRelease={() => release(['Dimmer'], ids)}
    >
      <div className={styles.intensityRow}>
        <Fader
          big
          label={t('programmer.intensityFader')}
          value={level}
          active={active}
          disabled={disabled}
          onChange={move}
          onCommit={() => send.flush()}
        />
        <output className={styles.readout} aria-label={t('programmer.intensityValue')}>
          {active || level > 0 ? `${percent(level)}%` : '—'}
          {summary.kind === 'value' && summary.mixed ? (
            <span className={styles.mixed}>{t('programmer.mixed')}</span>
          ) : null}
        </output>
      </div>
      <div className={styles.buttonRow} role="group" aria-label={t('programmer.quickLevels')}>
        {QUICK_LEVELS.map((quick) => (
          <Button
            key={quick}
            size="touch"
            disabled={disabled}
            aria-label={
              quick === 1
                ? t('programmer.levelFull')
                : t('programmer.levelPercent', { n: quick * 100 })
            }
            onClick={() => jump(quick)}
          >
            {quick === 1 ? t('programmer.full') : `${quick * 100}`}
          </Button>
        ))}
        <Button
          size="touch"
          disabled={disabled}
          aria-label={t('programmer.minus10')}
          onClick={() => step(-0.1)}
        >
          −10%
        </Button>
        <Button
          size="touch"
          disabled={disabled}
          aria-label={t('programmer.plus10')}
          onClick={() => step(0.1)}
        >
          +10%
        </Button>
      </div>
    </SectionFrame>
  );
}
