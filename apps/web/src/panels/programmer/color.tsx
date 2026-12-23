import { programmerSetAttribute, programmerSetColor } from '@beacon/core';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  COLOR_SWATCHES,
  followHsv,
  hsvToRgb,
  intentFromSrgb,
  parseHex,
  rgbToHex,
  rgbToHsv,
} from '../../lib/color-math.js';
import type { Hsv, Rgb } from '../../lib/color-math.js';
import { useColorLimit, usePresetsOnly } from '../../api/limits.js';
import { useHeldColor } from '../../api/held-color.js';
import { heldColorAttributes, programmedValues } from '../../lib/programmer-model.js';
import { useThrottledSender } from '../../lib/use-live-value.js';
import { Button } from '../../ui/button.js';
import controls from '../../ui/controls.module.css';
import { Fader } from '../../ui/fader.js';
import { LimitText } from '../../ui/limit-mark.js';
import { ColorWheel } from '../../ui/pad.js';
import styles from '../programmer.module.css';
import { AttributeRows } from './attributes.js';
import { SectionFrame } from './section.js';
import type { SectionProps } from './section.js';

const COLOR_ATTRIBUTES = [
  'Color',
  'ColorAdd_R',
  'ColorAdd_G',
  'ColorAdd_B',
  'ColorAdd_W',
  'ColorAdd_WW',
  'ColorAdd_CW',
  'ColorSub_C',
  'ColorSub_M',
  'ColorSub_Y',
  'Color1',
  'Color2',
  'Color3',
];

/** Hold the picker's own value for this long after an edit before following the programmer. */
const OWN_EDIT_MS = 1200;

/**
 * Color: a hue/saturation wheel with a brightness fader, RGB and hex inputs, gel-like
 * swatches and a white-boost toggle (all `programmer.setColor`), plus the color-wheel slots
 * of the fixtures' profiles (`programmer.setAttribute` with a capability).
 */
export function ColorSection(props: SectionProps) {
  const { layout, values, canEdit, run, release } = props;
  const { t } = useTranslation();
  const color = layout.color;
  const ids = color?.fixtureIds ?? [];
  const heldAttributes = heldColorAttributes(values, ids);
  const held = programmedValues(values, ids, heldAttributes);
  const active = heldAttributes.length > 0;
  const shown = useHeldColor(values, ids);

  const [hsv, setHsv] = useState<Hsv>({ h: 30, s: 0, v: 1 });
  const [boost, setBoost] = useState(false);
  const lastEdit = useRef(0);
  const [hex, setHex] = useState('');

  // Follow the color the fixtures hold (set elsewhere, a preset, another cue) unless we are
  // editing.
  useEffect(() => {
    if (!shown.rgb || Date.now() - lastEdit.current < OWN_EDIT_MS) return;
    setHsv((was) => followHsv(was, shown.rgb as Rgb));
    setBoost(shown.boost);
    // `shown.key` is the held color's identity.
  }, [shown.key]);

  const rgb = hsvToRgb(hsv);
  const hexText = hex !== '' ? hex : rgbToHex(rgb);
  const limit = useColorLimit(ids);
  const presetsOnly = usePresetsOnly(ids, 'ColorAdd_R');
  const disabled = !canEdit || ids.length === 0 || presetsOnly?.holds === true;

  const send = useThrottledSender((value: { hsv: Hsv; boost: boolean }) => {
    void run(programmerSetColor, {
      fixtureIds: ids,
      color: { ...intentFromSrgb(hsvToRgb(value.hsv)), whiteBoost: value.boost },
    });
  });

  const edit = (next: Hsv, nextBoost: boolean = boost, immediate = false) => {
    lastEdit.current = Date.now();
    setHsv(next);
    setHex('');
    if (immediate) {
      send.cancel();
      void run(programmerSetColor, {
        fixtureIds: ids,
        color: { ...intentFromSrgb(hsvToRgb(next)), whiteBoost: nextBoost },
      });
    } else send.push({ hsv: next, boost: nextBoost });
  };

  const setChannel = (index: 0 | 1 | 2, byte: number) => {
    if (!Number.isFinite(byte)) return;
    const next: [number, number, number] = [...rgb];
    next[index] = Math.min(255, Math.max(0, Math.round(byte)));
    const parsed = rgbToHsv(next);
    // Greys and black have no hue: keep the one the user was on.
    edit(
      { h: parsed.s === 0 || parsed.v === 0 ? hsv.h : parsed.h, s: parsed.s, v: parsed.v },
      boost,
      true,
    );
  };

  const pickSwatch = (hexValue: string) => {
    const parsed = parseHex(hexValue);
    if (!parsed) return;
    const next = rgbToHsv(parsed);
    edit({ h: next.s === 0 ? hsv.h : next.h, s: next.s, v: next.v }, boost, true);
  };

  const showPicker =
    color !== null && (color.rgb || color.cmy || color.white || color.wheels.length > 0);

  return (
    <SectionFrame
      title={t('programmer.color')}
      active={active}
      testId="color"
      onRelease={() => release(heldAttributes.length > 0 ? heldAttributes : COLOR_ATTRIBUTES, ids)}
    >
      {presetsOnly ? (
        <LimitText>{t('limits.mark.presetsOnly', { rules: presetsOnly.names })}</LimitText>
      ) : null}
      {showPicker ? (
        <div className={styles.colorLayout}>
          <div className={styles.colorWheelCol}>
            <ColorWheel
              label={t('programmer.colorWheelPicker')}
              hue={hsv.h}
              saturation={hsv.s}
              brightness={hsv.v}
              disabled={disabled}
              onChange={({ hue, saturation }) => edit({ h: hue, s: saturation, v: hsv.v })}
              onCommit={() => send.flush()}
            />
            <Fader
              label={t('programmer.colorBrightness')}
              value={hsv.v}
              disabled={disabled}
              onChange={(v) => edit({ ...hsv, v })}
              onCommit={() => send.flush()}
            />
          </div>
          <div className={styles.colorInputs}>
            <div className={styles.rgbRow}>
              {(['R', 'G', 'B'] as const).map((channel, index) => (
                <label key={channel} className={styles.rgbField}>
                  <span>{channel}</span>
                  <input
                    className={controls.input}
                    type="number"
                    inputMode="numeric"
                    min={0}
                    max={255}
                    aria-label={t('programmer.rgbChannel', { channel })}
                    disabled={disabled}
                    value={rgb[index]}
                    onChange={(event) => setChannel(index as 0 | 1 | 2, event.target.valueAsNumber)}
                  />
                </label>
              ))}
              <label className={styles.rgbField}>
                <span>#</span>
                <input
                  className={controls.input}
                  aria-label={t('programmer.hex')}
                  disabled={disabled}
                  value={hexText}
                  maxLength={7}
                  onChange={(event) => {
                    setHex(event.target.value);
                    const parsed = parseHex(event.target.value);
                    if (parsed) {
                      const next = rgbToHsv(parsed);
                      lastEdit.current = Date.now();
                      setHsv({ h: next.s === 0 ? hsv.h : next.h, s: next.s, v: next.v });
                      send.push({
                        hsv: { h: next.s === 0 ? hsv.h : next.h, s: next.s, v: next.v },
                        boost,
                      });
                    }
                  }}
                  onBlur={() => setHex('')}
                />
              </label>
            </div>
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
                    title={swatch.name}
                    onClick={() => pickSwatch(swatch.hex)}
                  />
                ))}
              </div>
            ) : null}
            <div className={styles.swatches} role="group" aria-label={t('programmer.swatches')}>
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
                      ? t('limits.mark.swatch', {
                          color: t(`programmer.swatch.${swatch.key}`),
                          rules: limit.names,
                        })
                      : t(`programmer.swatch.${swatch.key}`)
                  }
                  onClick={() => pickSwatch(swatch.hex)}
                />
              ))}
            </div>
            {color.rgb || color.cmy ? (
              <label className={controls.checkbox} title={t('programmer.whiteBoostHint')}>
                <input
                  type="checkbox"
                  checked={boost}
                  disabled={disabled}
                  onChange={(event) => {
                    setBoost(event.target.checked);
                    if (active || lastEdit.current > 0) edit(hsv, event.target.checked, true);
                  }}
                />
                {t('programmer.whiteBoost')}
              </label>
            ) : null}
          </div>
        </div>
      ) : null}

      {color?.wheels.map((wheel) => {
        const wheelValue = held.find(
          (v) => v.kind === 'capability' && wheel.slots.some((s) => s.capabilityId === v.id),
        );
        return (
          <div
            key={wheel.attribute}
            className={styles.capabilities}
            role="group"
            aria-label={t('programmer.wheelSlots', { attribute: wheel.attribute })}
          >
            {wheel.slots.map((slot) => (
              <Button
                key={slot.capabilityId}
                size="touch"
                disabled={disabled}
                aria-pressed={
                  wheelValue?.kind === 'capability' && wheelValue.id === slot.capabilityId
                }
                className={
                  wheelValue?.kind === 'capability' && wheelValue.id === slot.capabilityId
                    ? styles.capabilityOn
                    : ''
                }
                onClick={() =>
                  void run(programmerSetAttribute, {
                    fixtureIds: ids,
                    attribute: wheel.attribute,
                    value: { kind: 'capability', id: slot.capabilityId },
                  })
                }
              >
                {slot.color ? (
                  <span
                    className={styles.slotDot}
                    style={{ background: slot.color }}
                    aria-hidden="true"
                  />
                ) : null}
                {slot.name}
              </Button>
            ))}
          </div>
        );
      })}

      {color && color.extras.length > 0 ? (
        <AttributeRows {...props} controls={color.extras} />
      ) : null}
    </SectionFrame>
  );
}
