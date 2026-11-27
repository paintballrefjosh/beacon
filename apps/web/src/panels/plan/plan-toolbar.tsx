import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { align, arrangeArc, arrangeGrid, arrangeLine, distribute } from '../../lib/plan/edit.js';
import type { TranslationKey } from '../../i18n/index.js';
import type { AlignMode, PlanPoint } from '../../lib/plan/edit.js';
import { Button } from '../../ui/button.js';
import { Field } from '../../ui/field.js';
import controls from '../../ui/controls.module.css';
import type { IconComponent } from '../../ui/icons.js';
import {
  AlignBottomIcon,
  AlignCenterXIcon,
  AlignCenterYIcon,
  AlignLeftIcon,
  AlignRightIcon,
  AlignTopIcon,
  ArrangeIcon,
  DistributeXIcon,
  DistributeYIcon,
} from './icons.js';
import styles from './plan-toolbar.module.css';

export interface PlanToolbarProps {
  /** The selected fixtures at their current positions, in selection order. */
  points: readonly PlanPoint[];
  canEdit: boolean;
  /** Apply new positions as one bulk move. */
  onApply: (points: PlanPoint[]) => void;
}

type ArrangeKind = 'line' | 'arc' | 'grid';

const ALIGN_BUTTONS: { mode: AlignMode; icon: IconComponent; key: TranslationKey }[] = [
  { mode: 'left', icon: AlignLeftIcon, key: 'plan.align.left' },
  { mode: 'centerX', icon: AlignCenterXIcon, key: 'plan.align.centerX' },
  { mode: 'right', icon: AlignRightIcon, key: 'plan.align.right' },
  { mode: 'top', icon: AlignTopIcon, key: 'plan.align.top' },
  { mode: 'centerY', icon: AlignCenterYIcon, key: 'plan.align.centerY' },
  { mode: 'bottom', icon: AlignBottomIcon, key: 'plan.align.bottom' },
];

const num = (value: string, fallback: number): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

/** Align, distribute and arrange the selection (positions are computed here, sent as one bulk move). */
export function PlanToolbar({ points, canEdit, onApply }: PlanToolbarProps) {
  const { t } = useTranslation();
  const [arrangeOpen, setArrangeOpen] = useState(false);
  const [kind, setKind] = useState<ArrangeKind>('line');
  const [spacing, setSpacing] = useState('1');
  const [angle, setAngle] = useState('0');
  const [radius, setRadius] = useState('3');
  const [start, setStart] = useState('20');
  const [sweep, setSweep] = useState('140');
  const [columns, setColumns] = useState('4');
  const [spacingX, setSpacingX] = useState('1');
  const [spacingY, setSpacingY] = useState('1');

  const count = points.length;
  const enabled = canEdit && count >= 2;

  const apply = () => {
    let next: PlanPoint[];
    if (kind === 'line') {
      next = arrangeLine(points, { spacing: num(spacing, 1), angleDeg: num(angle, 0) });
    } else if (kind === 'arc') {
      next = arrangeArc(points, {
        radius: Math.max(0.1, num(radius, 3)),
        startDeg: num(start, 0),
        sweepDeg: num(sweep, 180),
      });
    } else {
      next = arrangeGrid(points, {
        columns: Math.max(1, Math.round(num(columns, 4))),
        spacingX: num(spacingX, 1),
        spacingY: num(spacingY, 1),
      });
    }
    onApply(next);
    setArrangeOpen(false);
  };

  return (
    <div className={styles.root} role="toolbar" aria-label={t('plan.toolbar.label')}>
      <div className={styles.group} role="group" aria-label={t('plan.align.group')}>
        {ALIGN_BUTTONS.map(({ mode, icon: Icon, key }) => (
          <Button
            key={mode}
            variant="ghost"
            disabled={!enabled}
            aria-label={t(key)}
            title={t(key)}
            onClick={() => onApply(align(points, mode))}
          >
            <Icon />
          </Button>
        ))}
      </div>
      <div className={styles.group} role="group" aria-label={t('plan.distribute.group')}>
        <Button
          variant="ghost"
          disabled={!canEdit || count < 3}
          aria-label={t('plan.distribute.x')}
          title={t('plan.distribute.x')}
          onClick={() => onApply(distribute(points, 'x'))}
        >
          <DistributeXIcon />
        </Button>
        <Button
          variant="ghost"
          disabled={!canEdit || count < 3}
          aria-label={t('plan.distribute.y')}
          title={t('plan.distribute.y')}
          onClick={() => onApply(distribute(points, 'y'))}
        >
          <DistributeYIcon />
        </Button>
      </div>
      <Button
        variant="ghost"
        disabled={!enabled}
        aria-expanded={arrangeOpen}
        aria-controls="plan-arrange"
        onClick={() => setArrangeOpen((open) => !open)}
      >
        <ArrangeIcon />
        {t('plan.arrange.title')}
      </Button>
      {count > 0 ? (
        <span className={styles.count} data-testid="plan-selected-count">
          {t('plan.selected', { count })}
        </span>
      ) : null}

      {arrangeOpen && enabled ? (
        <form
          id="plan-arrange"
          className={styles.arrange}
          onSubmit={(event) => {
            event.preventDefault();
            apply();
          }}
        >
          <Field label={t('plan.arrange.kind')}>
            <select
              className={controls.select}
              value={kind}
              onChange={(event) => setKind(event.target.value as ArrangeKind)}
            >
              <option value="line">{t('plan.arrange.line')}</option>
              <option value="arc">{t('plan.arrange.arc')}</option>
              <option value="grid">{t('plan.arrange.grid')}</option>
            </select>
          </Field>
          {kind === 'line' ? (
            <>
              <NumberField
                label={t('plan.arrange.spacing')}
                value={spacing}
                onChange={setSpacing}
              />
              <NumberField
                label={t('plan.arrange.angle')}
                value={angle}
                onChange={setAngle}
                step={5}
              />
            </>
          ) : null}
          {kind === 'arc' ? (
            <>
              <NumberField label={t('plan.arrange.radius')} value={radius} onChange={setRadius} />
              <NumberField
                label={t('plan.arrange.start')}
                value={start}
                onChange={setStart}
                step={5}
              />
              <NumberField
                label={t('plan.arrange.sweep')}
                value={sweep}
                onChange={setSweep}
                step={5}
              />
            </>
          ) : null}
          {kind === 'grid' ? (
            <>
              <NumberField
                label={t('plan.arrange.columns')}
                value={columns}
                onChange={setColumns}
                step={1}
              />
              <NumberField
                label={t('plan.arrange.spacingX')}
                value={spacingX}
                onChange={setSpacingX}
              />
              <NumberField
                label={t('plan.arrange.spacingY')}
                value={spacingY}
                onChange={setSpacingY}
              />
            </>
          ) : null}
          <Button type="submit" variant="primary">
            {t('plan.arrange.apply')}
          </Button>
        </form>
      ) : null}
    </div>
  );
}

function NumberField(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  step?: number;
}) {
  return (
    <Field label={props.label}>
      <input
        className={controls.input}
        type="number"
        step={props.step ?? 0.1}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
      />
    </Field>
  );
}
