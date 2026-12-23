import { programmerSetAttribute, programmerSetColor, programmerSetIntensity } from '@beacon/core';
import type { FixtureValues } from '@beacon/core';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAllowedBand, useColorLimit, usePresetsOnly } from '../api/limits.js';
import type { PresetsOnly } from '../api/limits.js';
import { useHeldColor } from '../api/held-color.js';
import type { LiveCommand } from '../api/live-command.js';
import {
  COLOR_SWATCHES,
  followHsv,
  hsvToRgb,
  intentFromSrgb,
  parseHex,
  rgbToHsv,
} from '../lib/color-math.js';
import type { Hsv, Rgb } from '../lib/color-math.js';
import {
  heldColorAttributes,
  percent,
  programmedValues,
  summarizeRaw,
} from '../lib/programmer-model.js';
import { useOptimisticValue, useThrottledSender } from '../lib/use-live-value.js';
import { Button } from '../ui/button.js';
import { Fader } from '../ui/fader.js';
import { LimitText } from '../ui/limit-mark.js';
import { ColorWheel, XyPad } from '../ui/pad.js';
import type { RemoteControls } from './remote-model.js';
import styles from './remote.module.css';

/** What every control of the remote gets. */
export interface ControlProps {
  /** The programmer's values (all fixtures). */
  values: FixtureValues | undefined;
  /** The selected fixture ids (the commands act on the server-side selection). */
  ids: readonly string[];
  run: LiveCommand;
  disabled: boolean;
}

function OnlyPresets({ limit }: { limit: PresetsOnly | null }) {
  const { t } = useTranslation();
  return limit ? (
    <LimitText>{t('limits.mark.presetsOnly', { rules: limit.names })}</LimitText>
  ) : null;
}

/** Hold the picker's own value for this long after an edit before following the programmer. */
const OWN_EDIT_MS = 1200;

/**
 * Intensity: a tall fader (about 30 sends a second while dragging, the last value always
 * arrives) with 0, 50 % and Full buttons beside it.
 */
export function IntensityControl({ values, ids, run, disabled: off }: ControlProps) {
  const { t } = useTranslation();
  const presetsOnly = usePresetsOnly(ids, 'Dimmer');
  const disabled = off || presetsOnly?.holds === true;
  const held = programmedValues(values, ids, ['Dimmer']);
  const allowed = useAllowedBand(ids, 'Dimmer');
  const summary = summarizeRaw(held);
  const [level, setLevel] = useOptimisticValue(summary.kind === 'value' ? summary.value : 0);
  const send = useThrottledSender((value: number) => {
    void run(programmerSetIntensity, { level: value });
  });
  const jump = (value: number) => {
    setLevel(value);
    send.cancel();
    void run(programmerSetIntensity, { level: value });
  };
  return (
    <section
      className={styles.card}
      aria-label={t('remote.intensity.title')}
      data-section="intensity"
    >
      <h2 className={styles.cardTitle}>{t('remote.intensity.title')}</h2>
      <OnlyPresets limit={presetsOnly} />
      <div className={styles.intensityRow}>
        <Fader
          big
          orientation="vertical"
          className={styles.remoteFader}
          label={t('remote.intensity.fader')}
          value={level}
          active={held.length > 0}
          allowed={allowed}
          disabled={disabled}
          onChange={(value) => {
            setLevel(value);
            send.push(value);
          }}
          onCommit={() => send.flush()}
        />
        <div className={styles.intensitySide}>
          <output className={styles.bigValue} aria-label={t('remote.intensity.value')}>
            {percent(level)}%
          </output>
          <Button className={styles.big} disabled={disabled} onClick={() => jump(1)}>
            {t('remote.intensity.full')}
          </Button>
          <Button className={styles.big} disabled={disabled} onClick={() => jump(0.5)}>
            {t('remote.intensity.half')}
          </Button>
          <Button className={styles.big} disabled={disabled} onClick={() => jump(0)}>
            {t('remote.intensity.zero')}
          </Button>
        </div>
      </div>
    </section>
  );
}

/** Color: swatches, a hue and saturation wheel with a brightness slider, color-wheel slots. */
export function ColorControl(props: ControlProps & { controls: RemoteControls }) {
  const { values, ids, run, controls } = props;
  const limit = useColorLimit(ids);
  const presetsOnly = usePresetsOnly(ids, 'ColorAdd_R');
  const disabled = props.disabled || presetsOnly?.holds === true;
  const { t } = useTranslation();
  const shown = useHeldColor(values, ids);
  const held = programmedValues(values, ids, heldColorAttributes(values, ids));
  const [hsv, setHsv] = useState<Hsv>({ h: 30, s: 0, v: 1 });
  const lastEdit = useRef(0);

  // Follow the color the fixtures hold (stored as channel values, SPEC §4.5) unless editing.
  useEffect(() => {
    if (!shown.rgb || Date.now() - lastEdit.current < OWN_EDIT_MS) return;
    setHsv((was) => followHsv(was, shown.rgb as Rgb));
    // `shown.key` is the held color's identity.
  }, [shown.key]);

  const sendColor = (value: Hsv) => {
    void run(programmerSetColor, {
      color: { ...intentFromSrgb(hsvToRgb(value)), whiteBoost: false },
    });
  };
  const send = useThrottledSender(sendColor);
  const edit = (next: Hsv, immediate = false) => {
    lastEdit.current = Date.now();
    setHsv(next);
    if (immediate) {
      send.cancel();
      sendColor(next);
    } else send.push(next);
  };
  const pickSwatch = (hex: string) => {
    const parsed = parseHex(hex);
    if (!parsed) return;
    const next = rgbToHsv(parsed);
    edit({ h: next.s === 0 ? hsv.h : next.h, s: next.s, v: next.v }, true);
  };
  const wheelValue = held.find((value) => value.kind === 'capability');

  return (
    <section className={styles.card} aria-label={t('remote.color.title')} data-section="color">
      <h2 className={styles.cardTitle}>{t('remote.color.title')}</h2>
      <OnlyPresets limit={presetsOnly} />
      {controls.color ? (
        <>
          {limit && limit.offered.length > 0 ? (
            <div
              className={styles.swatches}
              role="group"
              aria-label={t('limits.mark.allowedColors')}
            >
              {limit.offered.map((swatch) => (
                <button
                  key={swatch.hex}
                  type="button"
                  className={styles.swatch}
                  style={{ background: swatch.hex }}
                  disabled={disabled}
                  aria-label={swatch.name}
                  onClick={() => pickSwatch(swatch.hex)}
                />
              ))}
            </div>
          ) : null}
          <div className={styles.swatches} role="group" aria-label={t('remote.color.swatches')}>
            {COLOR_SWATCHES.map((swatch) => (
              <button
                key={swatch.key}
                type="button"
                className={`${styles.swatch} ${limit?.allows(swatch.hex) === false ? styles.notAllowed : ''}`}
                style={{ background: swatch.hex }}
                disabled={disabled}
                aria-label={t(`programmer.swatch.${swatch.key}`)}
                title={
                  limit?.allows(swatch.hex) === false
                    ? t('limits.mark.function', { rules: limit.names })
                    : undefined
                }
                onClick={() => pickSwatch(swatch.hex)}
              />
            ))}
          </div>
          <div className={styles.wheelBox}>
            <ColorWheel
              label={t('remote.color.wheel')}
              hue={hsv.h}
              saturation={hsv.s}
              brightness={hsv.v}
              disabled={disabled}
              onChange={({ hue, saturation }) => edit({ h: hue, s: saturation, v: hsv.v })}
              onCommit={() => send.flush()}
            />
          </div>
          <Fader
            big
            label={t('remote.color.brightness')}
            value={hsv.v}
            disabled={disabled}
            onChange={(v) => edit({ ...hsv, v })}
            onCommit={() => send.flush()}
          />
        </>
      ) : null}
      {controls.wheel ? (
        <div
          className={styles.slotRow}
          role="group"
          aria-label={t('remote.color.slots', { attribute: controls.wheel.attribute })}
        >
          {controls.wheel.slots.map((slot) => (
            <Button
              key={slot.capabilityId}
              className={styles.big}
              disabled={disabled}
              aria-pressed={
                wheelValue?.kind === 'capability' && wheelValue.id === slot.capabilityId
              }
              onClick={() =>
                void run(programmerSetAttribute, {
                  attribute: controls.wheel?.attribute ?? 'Color1',
                  value: { kind: 'capability', id: slot.capabilityId },
                })
              }
            >
              {slot.color ? (
                <span
                  className={styles.chipDot}
                  style={{ background: slot.color }}
                  aria-hidden="true"
                />
              ) : null}
              {slot.name}
            </Button>
          ))}
        </div>
      ) : null}
    </section>
  );
}

interface PanTilt {
  x: number;
  y: number;
}

/** Pan and tilt on an XY pad with a fine mode (a tenth of the speed) and a centre button. */
export function PositionControl({ values, ids, run, disabled: off }: ControlProps) {
  const { t } = useTranslation();
  const presetsOnly = usePresetsOnly(ids, 'Pan');
  const disabled = off || presetsOnly?.holds === true;
  const panHeld = programmedValues(values, ids, ['Pan']);
  const tiltHeld = programmedValues(values, ids, ['Tilt']);
  const active = panHeld.length > 0 || tiltHeld.length > 0;
  const pan = summarizeRaw(panHeld);
  const tilt = summarizeRaw(tiltHeld);
  const server: PanTilt = {
    x: pan.kind === 'value' ? pan.value : 0.5,
    y: tilt.kind === 'value' ? tilt.value : 0.5,
  };
  const [current, setCurrent, , dropOptimistic] = useOptimisticValue<PanTilt>(server);
  const [fine, setFine] = useState(false);
  const sendNow = (value: PanTilt) => {
    void run(programmerSetAttribute, {
      attribute: 'Pan',
      value: { kind: 'raw', value: value.x },
    });
    void run(programmerSetAttribute, {
      attribute: 'Tilt',
      value: { kind: 'raw', value: value.y },
    });
  };
  const send = useThrottledSender(sendNow);

  // Once the programmer holds no pan/tilt any more (Clear), the pad's own position is stale.
  const wasActive = useRef(active);
  useEffect(() => {
    if (wasActive.current && !active) {
      send.cancel();
      dropOptimistic();
    }
    wasActive.current = active;
  }, [active, dropOptimistic, send]);

  const valueText = t('remote.position.value', {
    pan: percent(current.x),
    tilt: percent(current.y),
  });
  return (
    <section
      className={styles.card}
      aria-label={t('remote.position.title')}
      data-section="position"
    >
      <h2 className={styles.cardTitle}>{t('remote.position.title')}</h2>
      <OnlyPresets limit={presetsOnly} />
      <div className={styles.padBox}>
        <XyPad
          label={t('remote.position.pad')}
          valueText={valueText}
          x={current.x}
          y={current.y}
          fine={fine}
          active={active}
          disabled={disabled}
          onChange={(value) => {
            setCurrent(value);
            send.push(value);
          }}
          onCommit={() => send.flush()}
        />
      </div>
      <output className={styles.padReadout} aria-label={t('remote.position.readout')}>
        {valueText}
      </output>
      <div className={styles.buttonRow}>
        <Button
          className={styles.big}
          disabled={disabled}
          aria-pressed={fine}
          title={t('remote.position.fineHint')}
          onClick={() => setFine((on) => !on)}
        >
          {t('remote.position.fine')}
        </Button>
        <Button
          className={styles.big}
          disabled={disabled}
          onClick={() => {
            send.cancel();
            const centre = { x: 0.5, y: 0.5 };
            setCurrent(centre);
            sendNow(centre);
          }}
        >
          {t('remote.position.centre')}
        </Button>
      </div>
    </section>
  );
}

/** A beam attribute (zoom, focus) as a wide horizontal slider. */
export function BeamControl(props: ControlProps & { attribute: string; title: string }) {
  const { values, ids, run, attribute, title } = props;
  const allowed = useAllowedBand(ids, attribute);
  const presetsOnly = usePresetsOnly(ids, attribute);
  const disabled = props.disabled || presetsOnly?.holds === true;
  const held = programmedValues(values, ids, [attribute]);
  const summary = summarizeRaw(held);
  const [level, setLevel] = useOptimisticValue(summary.kind === 'value' ? summary.value : 0.5);
  const send = useThrottledSender((value: number) => {
    void run(programmerSetAttribute, { attribute, value: { kind: 'raw', value } });
  });
  return (
    <section className={styles.card} aria-label={title} data-section={attribute}>
      <div className={styles.beamHead}>
        <h2 className={styles.cardTitle}>{title}</h2>
        <output className={styles.beamValue} aria-label={`${title} %`}>
          {percent(level)}%
        </output>
      </div>
      <OnlyPresets limit={presetsOnly} />
      <Fader
        big
        label={title}
        value={level}
        active={held.length > 0}
        allowed={allowed}
        disabled={disabled}
        onChange={(value) => {
          setLevel(value);
          send.push(value);
        }}
        onCommit={() => send.flush()}
      />
    </section>
  );
}
