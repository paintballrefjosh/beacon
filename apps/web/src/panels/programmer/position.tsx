import { programmerSetAttribute } from '@beacon/core';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePresetsOnly } from '../../api/limits.js';
import { useProfiles } from '../../api/rig-queries.js';
import { percent, programmedValues, summarizeRaw } from '../../lib/programmer-model.js';
import { useOptimisticValue, useThrottledSender } from '../../lib/use-live-value.js';
import { Button } from '../../ui/button.js';
import controls from '../../ui/controls.module.css';
import { LimitText } from '../../ui/limit-mark.js';
import { XyPad } from '../../ui/pad.js';
import styles from '../programmer.module.css';
import { AttributeRows } from './attributes.js';
import { SectionFrame } from './section.js';
import type { SectionProps } from './section.js';

/**
 * One degree of travel as a part of the whole, so an arrow key moves pan or tilt by a degree:
 * from the profile's travel when every fixture on the axis states it, else 1 %.
 */
export function degreeStep(ranges: readonly (number | undefined)[]): number {
  const first = ranges[0];
  if (first === undefined || first <= 0 || ranges.some((r) => r !== first)) return 0.01;
  return 1 / first;
}

interface PanTilt {
  x: number;
  y: number;
}

/** Position: an XY pad for pan and tilt (normalized), a fine mode and a centre button. */
export function PositionSection(props: SectionProps) {
  const { layout, values, canEdit, run, release } = props;
  const { t } = useTranslation();
  const position = layout.position;
  const pan = position?.pan ?? [];
  const tilt = position?.tilt ?? [];
  const panHeld = programmedValues(values, pan, ['Pan']);
  const tiltHeld = programmedValues(values, tilt, ['Tilt']);
  const active = panHeld.length > 0 || tiltHeld.length > 0;
  const panSummary = summarizeRaw(panHeld);
  const tiltSummary = summarizeRaw(tiltHeld);
  const server: PanTilt = {
    x: panSummary.kind === 'value' ? panSummary.value : 0.5,
    y: tiltSummary.kind === 'value' ? tiltSummary.value : 0.5,
  };
  const [current, setCurrent, , dropOptimistic] = useOptimisticValue<PanTilt>(server);
  const [fine, setFine] = useState(false);
  const latest = useRef(current);
  latest.current = current;
  const panOnly = usePresetsOnly(pan, 'Pan');
  const presetsOnly = usePresetsOnly(tilt, 'Tilt') ?? panOnly;
  const disabled =
    !canEdit || (pan.length === 0 && tilt.length === 0) || presetsOnly?.holds === true;
  const profiles = useProfiles();
  const rangeOf = (id: string, axis: 'panRangeDeg' | 'tiltRangeDeg') => {
    const fixture = layout.fixtures.find((f) => f.id === id);
    return profiles.data?.find((p) => p.id === fixture?.profileId)?.physical?.[axis];
  };
  const stepX = degreeStep(pan.map((id) => rangeOf(id, 'panRangeDeg')));
  const stepY = degreeStep(tilt.map((id) => rangeOf(id, 'tiltRangeDeg')));

  const sendNow = (value: PanTilt) => {
    if (pan.length > 0) {
      void run(programmerSetAttribute, {
        fixtureIds: pan,
        attribute: 'Pan',
        value: { kind: 'raw', value: value.x },
      });
    }
    if (tilt.length > 0) {
      void run(programmerSetAttribute, {
        fixtureIds: tilt,
        attribute: 'Tilt',
        value: { kind: 'raw', value: value.y },
      });
    }
  };
  const send = useThrottledSender(sendNow);

  // The pad shows the optimistic position for a moment after a move. Once the server says the
  // programmer holds no pan/tilt any more (Clear, release), that position is stale: drop it
  // (and any send still queued) so the pad returns to the server's value at once instead of
  // lingering for the settle time.
  const wasActive = useRef(active);
  useEffect(() => {
    if (wasActive.current && !active) {
      send.cancel();
      dropOptimistic();
    }
    wasActive.current = active;
  }, [active, dropOptimistic, send]);

  const move = (value: PanTilt) => {
    setCurrent(value);
    send.push(value);
  };

  return (
    <SectionFrame
      title={t('programmer.position')}
      active={active}
      testId="position"
      onRelease={() => release(['Pan', 'Tilt'], [...pan, ...tilt])}
    >
      {presetsOnly ? (
        <LimitText>{t('limits.mark.presetsOnly', { rules: presetsOnly.names })}</LimitText>
      ) : null}
      {pan.length > 0 || tilt.length > 0 ? (
        <div className={styles.positionLayout}>
          <XyPad
            label={t('programmer.panTiltPad')}
            valueText={t('programmer.panTiltValue', {
              pan: percent(current.x),
              tilt: percent(current.y),
            })}
            x={current.x}
            y={current.y}
            fine={fine}
            stepX={stepX}
            stepY={stepY}
            active={active}
            disabled={disabled}
            onChange={move}
            onCommit={() => send.flush()}
          />
          <div className={styles.positionSide}>
            <output className={styles.readout} aria-label={t('programmer.panTiltReadout')}>
              {t('programmer.panTiltValue', { pan: percent(current.x), tilt: percent(current.y) })}
            </output>
            <label className={controls.checkbox} title={t('programmer.fineHint')}>
              <input
                type="checkbox"
                checked={fine}
                disabled={disabled}
                onChange={(event) => setFine(event.target.checked)}
              />
              {t('programmer.fine')}
            </label>
            <Button
              size="touch"
              disabled={disabled}
              onClick={() => {
                send.cancel();
                const centre = { x: 0.5, y: 0.5 };
                setCurrent(centre);
                sendNow(centre);
              }}
            >
              {t('programmer.centre')}
            </Button>
          </div>
        </div>
      ) : null}
      {position && position.extras.length > 0 ? (
        <AttributeRows {...props} controls={position.extras} />
      ) : null}
    </SectionFrame>
  );
}
