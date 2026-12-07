import { PLAN_LABEL_VISIBILITIES } from '@beacon/core';
import type { PlanChanges, PlanLabelMode, PlanLabelVisibility, VenuePlan } from '@beacon/core';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/button.js';
import { Modal } from '../../ui/dialog.js';
import { Field } from '../../ui/field.js';
import controls from '../../ui/controls.module.css';
import styles from './plan-settings.module.css';

export interface PlanSettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  plan: VenuePlan;
  busy: boolean;
  onSave: (changes: PlanChanges) => void;
  onUpload: (file: File) => void;
  onRemoveBackground: () => void;
  /** Close the dialog and let the user pick two points on the background. */
  onCalibrate: () => void;
  /** Close this dialog and open the 3D room and scene settings (hidden when omitted). */
  onOpenScene?: () => void;
}

interface Draft {
  widthM: string;
  depthM: string;
  gridM: string;
  snap: boolean;
  labelNumber: boolean;
  labelName: boolean;
  labelIntensity: boolean;
  labelVisibility: PlanLabelVisibility;
  opacity: number;
  bgX: string;
  bgY: string;
  bgWidth: string;
  bgHeight: string;
  rotation: string;
}

function toDraft(plan: VenuePlan): Draft {
  const bg = plan.background;
  return {
    widthM: String(plan.widthM),
    depthM: String(plan.depthM),
    gridM: String(plan.gridM),
    snap: plan.snap,
    labelNumber: plan.labels === 'number' || plan.labels === 'both',
    labelName: plan.labels === 'name' || plan.labels === 'both',
    labelIntensity: plan.labelIntensity,
    labelVisibility: plan.labelVisibility,
    opacity: bg?.opacity ?? 0.5,
    bgX: String(bg?.x ?? 0),
    bgY: String(bg?.y ?? 0),
    bgWidth: String(bg?.widthM ?? 0),
    bgHeight: String(bg?.heightM ?? 0),
    rotation: String(bg?.rotationDeg ?? 0),
  };
}

/** The label mode for the Number and Name boxes. */
const labelModeOf = (draft: Pick<Draft, 'labelNumber' | 'labelName'>): PlanLabelMode =>
  draft.labelNumber ? (draft.labelName ? 'both' : 'number') : draft.labelName ? 'name' : 'none';

const parse = (value: string): number => (value.trim() === '' ? Number.NaN : Number(value));

/** Stage size, grid, snapping, labels and the background image with its placement. */
export function PlanSettingsDialog(props: PlanSettingsDialogProps) {
  const { t } = useTranslation();
  const { open, onOpenChange, plan, busy } = props;
  const [draft, setDraft] = useState<Draft>(() => toDraft(plan));
  const [keepAspect, setKeepAspect] = useState(true);
  const fileRef = useRef<HTMLInputElement>(null);
  const bg = plan.background;

  // Start from the saved plan whenever the dialog opens or the image changes (an upload); other
  // live changes must not wipe what is being typed.
  const planRef = useRef(plan);
  planRef.current = plan;
  const imageId = bg?.imageId;
  useEffect(() => {
    if (open) setDraft(toDraft(planRef.current));
  }, [open, imageId]);

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));

  const errors: Partial<Record<keyof Draft, string>> = {};
  const positive = (key: keyof Draft, max: number) => {
    const n = parse(draft[key] as string);
    if (!(n > 0) || n > max) errors[key] = t('plan.settings.invalidPositive', { max });
  };
  positive('widthM', 1000);
  positive('depthM', 1000);
  if (!(parse(draft.gridM) >= 0.01) || parse(draft.gridM) > 100) {
    errors.gridM = t('plan.settings.invalidGrid');
  }
  if (bg) {
    positive('bgWidth', 10000);
    positive('bgHeight', 10000);
    for (const key of ['bgX', 'bgY'] as const) {
      if (!Number.isFinite(parse(draft[key]))) errors[key] = t('plan.settings.invalidNumber');
    }
    const rotation = parse(draft.rotation);
    if (!(rotation >= -360 && rotation <= 360))
      errors.rotation = t('plan.settings.invalidRotation');
  }
  const valid = Object.keys(errors).length === 0;

  const onBgWidth = (value: string) => {
    setDraft((current) => {
      const next = { ...current, bgWidth: value };
      const w = parse(value);
      if (keepAspect && bg && w > 0)
        next.bgHeight = String(Math.round(w * (bg.heightM / bg.widthM) * 1000) / 1000);
      return next;
    });
  };
  const onBgHeight = (value: string) => {
    setDraft((current) => {
      const next = { ...current, bgHeight: value };
      const h = parse(value);
      if (keepAspect && bg && h > 0)
        next.bgWidth = String(Math.round(h * (bg.widthM / bg.heightM) * 1000) / 1000);
      return next;
    });
  };

  const save = () => {
    if (!valid) return;
    const changes: PlanChanges = {};
    if (parse(draft.widthM) !== plan.widthM) changes.widthM = parse(draft.widthM);
    if (parse(draft.depthM) !== plan.depthM) changes.depthM = parse(draft.depthM);
    if (parse(draft.gridM) !== plan.gridM) changes.gridM = parse(draft.gridM);
    if (draft.snap !== plan.snap) changes.snap = draft.snap;
    if (labelModeOf(draft) !== plan.labels) changes.labels = labelModeOf(draft);
    if (draft.labelIntensity !== plan.labelIntensity) {
      changes.labelIntensity = draft.labelIntensity;
    }
    if (draft.labelVisibility !== plan.labelVisibility) {
      changes.labelVisibility = draft.labelVisibility;
    }
    if (bg) {
      const placement = {
        x: parse(draft.bgX),
        y: parse(draft.bgY),
        widthM: parse(draft.bgWidth),
        heightM: parse(draft.bgHeight),
        opacity: draft.opacity,
        rotationDeg: parse(draft.rotation),
      };
      const changed = (Object.keys(placement) as (keyof typeof placement)[]).some(
        (key) => placement[key] !== bg[key],
      );
      if (changed) changes.background = placement;
    }
    props.onSave(changes);
  };

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t('plan.settings.title')}
      description={t('plan.settings.description')}
      footer={
        <>
          <Button size="touch" onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button size="touch" variant="primary" disabled={!valid || busy} onClick={save}>
            {t('plan.settings.save')}
          </Button>
        </>
      }
    >
      <fieldset className={styles.group}>
        <legend className={styles.legend}>{t('plan.settings.stage')}</legend>
        <p className={styles.hint}>{t('plan.settings.stageHint')}</p>
        <div className={styles.row}>
          <Field label={t('plan.settings.width')} error={errors.widthM}>
            <input
              className={controls.input}
              type="number"
              step={0.5}
              value={draft.widthM}
              onChange={(event) => set('widthM', event.target.value)}
            />
          </Field>
          <Field label={t('plan.settings.depth')} error={errors.depthM}>
            <input
              className={controls.input}
              type="number"
              step={0.5}
              value={draft.depthM}
              onChange={(event) => set('depthM', event.target.value)}
            />
          </Field>
          <Field label={t('plan.settings.grid')} error={errors.gridM}>
            <input
              className={controls.input}
              type="number"
              step={0.1}
              value={draft.gridM}
              onChange={(event) => set('gridM', event.target.value)}
            />
          </Field>
        </div>
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={draft.snap}
            onChange={(event) => set('snap', event.target.checked)}
          />
          {t('plan.settings.snap')}
        </label>
        <fieldset className={styles.labelValues}>
          <legend>{t('plan.settings.labels')}</legend>
          <label className={controls.checkbox}>
            <input
              type="checkbox"
              checked={draft.labelNumber}
              onChange={(event) => set('labelNumber', event.target.checked)}
            />
            {t('plan.settings.labelValue.number')}
          </label>
          <label className={controls.checkbox}>
            <input
              type="checkbox"
              checked={draft.labelName}
              onChange={(event) => set('labelName', event.target.checked)}
            />
            {t('plan.settings.labelValue.name')}
          </label>
          <label className={controls.checkbox}>
            <input
              type="checkbox"
              checked={draft.labelIntensity}
              onChange={(event) => set('labelIntensity', event.target.checked)}
            />
            {t('plan.settings.labelValue.intensity')}
          </label>
        </fieldset>
        <Field label={t('plan.settings.labelVisibility')}>
          <select
            className={controls.select}
            value={draft.labelVisibility}
            onChange={(event) => set('labelVisibility', event.target.value as PlanLabelVisibility)}
          >
            {PLAN_LABEL_VISIBILITIES.map((mode) => (
              <option key={mode} value={mode}>
                {t(`plan.settings.labelShow.${mode}`)}
              </option>
            ))}
          </select>
        </Field>
      </fieldset>

      <fieldset className={styles.group}>
        <legend className={styles.legend}>{t('plan.settings.background')}</legend>
        <input
          ref={fileRef}
          type="file"
          hidden
          accept="image/png,image/jpeg,image/webp,image/svg+xml"
          data-testid="plan-background-file"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) props.onUpload(file);
            event.target.value = '';
          }}
        />
        <div className={styles.row}>
          <Button disabled={busy} onClick={() => fileRef.current?.click()}>
            {bg ? t('plan.settings.replaceImage') : t('plan.settings.uploadImage')}
          </Button>
          {bg ? (
            <>
              <Button disabled={busy} onClick={props.onCalibrate}>
                {t('plan.settings.calibrate')}
              </Button>
              <Button variant="danger" disabled={busy} onClick={props.onRemoveBackground}>
                {t('plan.settings.removeImage')}
              </Button>
            </>
          ) : null}
        </div>
        <p className={styles.hint}>{t('plan.settings.imageHint')}</p>
        {bg ? (
          <>
            <Field label={t('plan.settings.opacity', { percent: Math.round(draft.opacity * 100) })}>
              <input
                className={styles.slider}
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={draft.opacity}
                onChange={(event) => set('opacity', Number(event.target.value))}
              />
            </Field>
            <div className={styles.row}>
              <Field label={t('plan.settings.bgX')} error={errors.bgX}>
                <input
                  className={controls.input}
                  type="number"
                  step={0.1}
                  value={draft.bgX}
                  onChange={(event) => set('bgX', event.target.value)}
                />
              </Field>
              <Field label={t('plan.settings.bgY')} error={errors.bgY}>
                <input
                  className={controls.input}
                  type="number"
                  step={0.1}
                  value={draft.bgY}
                  onChange={(event) => set('bgY', event.target.value)}
                />
              </Field>
              <Field label={t('plan.settings.bgRotation')} error={errors.rotation}>
                <input
                  className={controls.input}
                  type="number"
                  step={1}
                  value={draft.rotation}
                  onChange={(event) => set('rotation', event.target.value)}
                />
              </Field>
            </div>
            <div className={styles.row}>
              <Field label={t('plan.settings.bgWidth')} error={errors.bgWidth}>
                <input
                  className={controls.input}
                  type="number"
                  step={0.1}
                  value={draft.bgWidth}
                  onChange={(event) => onBgWidth(event.target.value)}
                />
              </Field>
              <Field label={t('plan.settings.bgHeight')} error={errors.bgHeight}>
                <input
                  className={controls.input}
                  type="number"
                  step={0.1}
                  value={draft.bgHeight}
                  onChange={(event) => onBgHeight(event.target.value)}
                />
              </Field>
            </div>
            <label className={controls.checkbox}>
              <input
                type="checkbox"
                checked={keepAspect}
                onChange={(event) => setKeepAspect(event.target.checked)}
              />
              {t('plan.settings.keepAspect')}
            </label>
          </>
        ) : null}
      </fieldset>

      {props.onOpenScene ? (
        <fieldset className={styles.group}>
          <legend className={styles.legend}>{t('scene.planGroup')}</legend>
          <p className={styles.hint}>{t('scene.planHint')}</p>
          <div className={styles.row}>
            <Button data-testid="plan-open-scene" onClick={props.onOpenScene}>
              {t('scene.title')}…
            </Button>
          </div>
        </fieldset>
      ) : null}
    </Modal>
  );
}
