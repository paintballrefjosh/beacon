import { FAN_SHAPES, cuePasteValues, fanWeights, programmerSetValues } from '@beacon/core';
import type { ColorIntent, FanShape } from '@beacon/core';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditTarget } from '../api/edit-target.js';
import { useLiveCommand } from '../api/live-command.js';
import { useProgramAction } from '../api/program.js';
import { profileMap, useFixtures, useProfiles } from '../api/rig-queries.js';
import { useCan } from '../api/session.js';
import { intentFromSrgb, parseHex, rgbToHex, srgbOfIntent } from '../lib/color-math.js';
import { writeReason } from '../lib/fixture-menu.js';
import { fanAttributes, fanDefaults, fanFixtureValues, fanLimits, fanRows } from '../lib/fan.js';
import type { FanAttribute, FanRow } from '../lib/fan.js';
import { deriveLayout } from '../lib/programmer-model.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Modal } from '../ui/dialog.js';
import { Field } from '../ui/field.js';
import { BRIEF_TOAST_MS, useToast } from '../ui/toast.js';
import { NumberField } from './number-field.js';
import styles from './fan-dialog.module.css';

const RED: ColorIntent = { ...intentFromSrgb([255, 0, 0]), whiteBoost: false };
const BLUE: ColorIntent = { ...intentFromSrgb([0, 0, 255]), whiteBoost: false };

/** The `#rrggbb` of a linear color intent. */
const hexOf = (color: ColorIntent): string => rgbToHex(srgbOfIntent(color));

/** A color picker with a hex box: the picker works in sRGB, the value is a linear intent. */
function ColorInput(props: {
  label: string;
  value: ColorIntent;
  onChange: (value: ColorIntent) => void;
}) {
  const { label, value, onChange } = props;
  const hex = hexOf(value);
  const [text, setText] = useState(hex);
  useEffect(() => setText(hex), [hex]);
  const apply = (next: string) => {
    const parsed = parseHex(next);
    if (parsed) onChange({ ...intentFromSrgb(parsed), whiteBoost: value.whiteBoost });
  };
  return (
    <div className={styles.colorInput}>
      <input
        type="color"
        aria-label={label}
        className={styles.colorSwatch}
        value={hex}
        onChange={(event) => apply(event.target.value)}
      />
      <input
        className={controls.input}
        aria-label={`${label} (hex)`}
        value={text}
        maxLength={7}
        spellCheck={false}
        onChange={(event) => {
          setText(event.target.value);
          apply(event.target.value);
        }}
        onBlur={() => setText(hex)}
      />
    </div>
  );
}

/** A tiny picture of a shape: one bar per fixture, tall where the fan is at "To". */
function ShapeGlyph({ shape }: { shape: FanShape }) {
  return (
    <span className={styles.glyph} aria-hidden="true">
      {fanWeights(7, shape).map((weight, index) => (
        <span key={index} style={{ height: `${20 + weight * 80}%` }} />
      ))}
    </span>
  );
}

const formatNumber = (n: number): string => String(Math.round(n * 10) / 10);

export interface FanDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The fixtures to fan across, in the order of the selection. */
  fixtureIds: readonly string[];
  /** The dialog closed: put the keyboard focus back where it was (optional). */
  onClosed?: () => void;
}

/**
 * Fan (SPEC §10.2): spread an attribute across the selected fixtures, in selection order, from
 * a first value to a last one. Applying writes every fixture's value in ONE command to the
 * edit target (Live: `programmer.setValues`; a cue: `cue.pasteValues`, one undo step), so
 * permissions and Show Lock work as for Home and Paste.
 */
export function FanDialog(props: FanDialogProps) {
  const { open, onOpenChange, fixtureIds } = props;
  const { t } = useTranslation();
  const toast = useToast();
  const can = useCan();
  const fixtures = useFixtures();
  const profiles = useProfiles();
  const target = useEditTarget();
  const live = useLiveCommand();
  const program = useProgramAction();

  const fixtureById = useMemo(
    () => new Map((fixtures.data ?? []).map((f) => [f.id as string, f])),
    [fixtures.data],
  );
  const profileById = useMemo(() => profileMap(profiles.data), [profiles.data]);
  const attributes = useMemo<FanAttribute[]>(
    () =>
      fanAttributes(deriveLayout(fixtureIds, fixtureById, profileById), fixtureById, profileById),
    [fixtureIds, fixtureById, profileById],
  );

  const [attributeId, setAttributeId] = useState('');
  const attribute = attributes.find((a) => a.id === attributeId) ?? attributes[0];
  const [shape, setShape] = useState<FanShape>('linear');
  const [from, setFrom] = useState(0);
  const [to, setTo] = useState(100);
  const [fromColor, setFromColor] = useState<ColorIntent>(RED);
  const [toColor, setToColor] = useState<ColorIntent>(BLUE);
  const [busy, setBusy] = useState(false);

  // Every opening starts from the first attribute and a linear fan.
  useEffect(() => {
    if (open) {
      setAttributeId('');
      setShape('linear');
      setBusy(false);
    }
  }, [open]);
  // A new attribute starts from its own sensible range.
  const attributeKey = attribute ? `${attribute.id}:${attribute.kind}` : '';
  useEffect(() => {
    if (!attribute) return;
    const defaults = fanDefaults(attribute);
    setFrom(defaults.from);
    setTo(defaults.to);
    // `attributeKey` is the attribute's identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attributeKey]);

  const rows = useMemo<FanRow[]>(
    () => (attribute ? fanRows(attribute, { shape, from, to, fromColor, toColor }) : []),
    [attribute, shape, from, to, fromColor, toColor],
  );

  const limits = attribute ? fanLimits(attribute) : { min: 0, max: 100 };
  const unit = attribute?.kind === 'angle' ? '°' : '%';
  const outOfRange = (n: number) => n < limits.min || n > limits.max;
  const rangeError =
    attribute && attribute.kind !== 'color' && (outOfRange(from) || outOfRange(to))
      ? t('fan.range', { min: formatNumber(limits.min), max: formatNumber(limits.max), unit })
      : undefined;

  // Same rule as the Home item of the fixture menu: the edit target must take a change.
  const blocked = writeReason({
    target,
    can: {
      programEdit: can('program.edit'),
      programLive: can('programmer.live'),
      patchEdit: false,
    },
  });
  const blockedText = blocked ? t(`fixtureMenu.reason.${blocked}`) : undefined;
  const where =
    target.kind === 'cue'
      ? t('fixtureClip.cue', { number: target.cueNumber })
      : t('fixtureClip.live');

  const nameOf = (id: string): string => {
    const fixture = fixtureById.get(id);
    return fixture ? `${fixture.number} · ${fixture.name}` : id;
  };

  const nameText = (item: FanAttribute): string =>
    'text' in item.name ? item.name.text : t(`fan.attribute.${item.name.id}`);

  const apply = async () => {
    if (!attribute || rows.length === 0 || blocked || rangeError) return;
    setBusy(true);
    const values = fanFixtureValues(attribute, rows);
    const out =
      target.kind === 'cue' && target.cueId
        ? await program(cuePasteValues, { cueIds: [target.cueId], values })
        : await live(programmerSetValues, { values });
    setBusy(false);
    if (!out) return;
    onOpenChange(false);
    toast.push({
      kind: 'success',
      durationMs: BRIEF_TOAST_MS,
      message: t('fan.applied', {
        fixtures: t('fixtureClip.fixtureCount', { count: rows.length }),
        what: nameText(attribute).toLowerCase(),
        to: where,
      }),
    });
  };

  const valueText = (row: FanRow): string => {
    if (row.color) return hexOf(row.color);
    if (row.degrees !== undefined) return `${formatNumber(row.degrees)}°`;
    return `${formatNumber(row.level * 100)}%`;
  };

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      onCloseAutoFocus={(event) => {
        if (!props.onClosed) return;
        event.preventDefault();
        props.onClosed();
      }}
      wide
      title={t('fan.title')}
      description={t('fan.description', {
        count: fixtureIds.length,
        to: where,
      })}
      footer={
        <>
          <Button size="touch" onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button
            size="touch"
            variant="primary"
            disabled={busy || !attribute || rows.length === 0 || blocked !== null || !!rangeError}
            title={blockedText}
            onClick={() => void apply()}
          >
            {t('fan.apply')}
          </Button>
        </>
      }
    >
      {!attribute ? (
        <p className={styles.empty}>{t('fan.nothing')}</p>
      ) : (
        <div className={styles.layout}>
          <div className={styles.form}>
            <Field label={t('fan.attributeLabel')}>
              <select
                className={controls.select}
                value={attribute.id}
                onChange={(event) => setAttributeId(event.target.value)}
              >
                {attributes.map((item) => (
                  <option key={item.id} value={item.id}>
                    {nameText(item)}
                    {item.fixtureIds.length < fixtureIds.length
                      ? ` (${t('fan.fixturesOf', { count: item.fixtureIds.length })})`
                      : ''}
                  </option>
                ))}
              </select>
            </Field>

            <fieldset className={styles.shapes}>
              <legend className={controls.label}>{t('fan.shapeLabel')}</legend>
              <div className={styles.shapeRow} role="radiogroup" aria-label={t('fan.shapeLabel')}>
                {FAN_SHAPES.map((value) => (
                  <label
                    key={value}
                    className={`${styles.shape} ${shape === value ? styles.shapeOn : ''}`}
                    title={t(`fan.shapeHint.${value}`)}
                  >
                    <input
                      type="radio"
                      name="fan-shape"
                      value={value}
                      checked={shape === value}
                      onChange={() => setShape(value)}
                    />
                    <ShapeGlyph shape={value} />
                    <span>{t(`fan.shape.${value}`)}</span>
                  </label>
                ))}
              </div>
            </fieldset>

            <div className={styles.ends}>
              {attribute.kind === 'color' ? (
                <>
                  <Field label={t('fan.from')}>
                    <ColorInput
                      label={t('fan.fromColor')}
                      value={fromColor}
                      onChange={setFromColor}
                    />
                  </Field>
                  <Field label={t('fan.to')}>
                    <ColorInput label={t('fan.toColor')} value={toColor} onChange={setToColor} />
                  </Field>
                </>
              ) : (
                <>
                  <Field label={`${t('fan.from')} (${unit})`} error={rangeError}>
                    <NumberField
                      aria-label={t('fan.fromValue', { unit })}
                      value={from}
                      onCommit={setFrom}
                      step={attribute.kind === 'angle' ? 1 : 5}
                    />
                  </Field>
                  <Field label={`${t('fan.to')} (${unit})`}>
                    <NumberField
                      aria-label={t('fan.toValue', { unit })}
                      value={to}
                      onCommit={setTo}
                      step={attribute.kind === 'angle' ? 1 : 5}
                    />
                  </Field>
                </>
              )}
            </div>
            <p className={styles.note}>
              {attribute.kind === 'color'
                ? t('fan.colorNote')
                : attribute.kind === 'angle'
                  ? t('fan.angleNote')
                  : attribute.id === 'Pan' || attribute.id === 'Tilt'
                    ? t('fan.percentTravelNote')
                    : t('fan.percentNote')}
            </p>
            {blockedText ? (
              <p className={styles.blocked} role="status">
                {blockedText}
              </p>
            ) : null}
          </div>

          <div className={styles.preview}>
            <h4 className={styles.previewTitle}>{t('fan.preview')}</h4>
            <ol className={styles.list} aria-label={t('fan.preview')} data-testid="fan-preview">
              {rows.map((row) => (
                <li key={row.fixtureId} className={styles.row} data-fixture={row.fixtureId}>
                  <span className={styles.rowName}>{nameOf(row.fixtureId)}</span>
                  {row.color ? (
                    <span
                      className={styles.rowSwatch}
                      style={{ background: hexOf(row.color) }}
                      aria-hidden="true"
                    />
                  ) : (
                    <span className={styles.bar} aria-hidden="true">
                      <span style={{ width: `${Math.round(row.level * 100)}%` }} />
                    </span>
                  )}
                  <span className={styles.rowValue}>{valueText(row)}</span>
                </li>
              ))}
            </ol>
          </div>
        </div>
      )}
    </Modal>
  );
}
