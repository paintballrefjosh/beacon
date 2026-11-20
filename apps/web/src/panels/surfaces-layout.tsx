import type { Binding } from '@beacon/core';
import type { SurfaceTemplate, TemplateControl } from '@beacon/surfaces';
import { useTranslation } from 'react-i18next';
import { useControlActivity } from '../api/surfaces.js';
import { bindingsOfControl, controlKey, describeAction } from '../lib/surfaces.js';
import styles from './surfaces-layout.module.css';

interface ControlProps {
  surfaceId: string;
  control: TemplateControl;
  bindings: readonly Binding[];
  highlighted: ReadonlySet<string>;
  onSelect: (binding: Binding) => void;
}

/** One physical control: lit when it has a binding, flashing when it is touched. */
function Control({ surfaceId, control, bindings, highlighted, onSelect }: ControlProps) {
  const { t } = useTranslation();
  const activity = useControlActivity(surfaceId, controlKey(control.input));
  const bound = bindingsOfControl(control, bindings);
  const first = bound[0];
  const isFader = control.type === 'fader';
  const label = first
    ? t('surfaces.layout.boundTo', {
        control: control.name,
        action: describeAction(t, first.command, first.args),
      })
    : t('surfaces.layout.unbound', { control: control.name });
  const className = [
    styles.control,
    styles[control.type],
    first ? styles.bound : '',
    bound.some((binding) => highlighted.has(binding.id)) ? styles.learned : '',
  ]
    .filter(Boolean)
    .join(' ');
  const inner = (
    <>
      {isFader ? (
        <span
          className={styles.fill}
          style={{ height: `${Math.round((activity?.level ?? 0) * 100)}%` }}
        />
      ) : activity ? (
        <span key={activity.stamp} className={styles.flash} />
      ) : null}
    </>
  );
  const common = {
    className,
    title: label,
    'data-control': control.id,
    'data-bound': first ? 'true' : 'false',
    'data-activity': activity?.stamp ?? 0,
  };
  return first ? (
    <button type="button" aria-label={label} {...common} onClick={() => onSelect(first)}>
      {inner}
    </button>
  ) : (
    <span role="img" aria-label={label} {...common}>
      {inner}
    </span>
  );
}

/** Row and column of a pad id like `pad-r3-c5` (1-based; row 1 is the bottom row). */
function padPosition(id: string): { row: number; col: number } | null {
  const match = /^pad-r(\d+)-c(\d+)$/.exec(id);
  return match ? { row: Number(match[1]), col: Number(match[2]) } : null;
}

export interface ControlMapProps {
  surfaceId: string;
  template: SurfaceTemplate;
  bindings: readonly Binding[];
  highlighted: ReadonlySet<string>;
  onSelect: (binding: Binding) => void;
}

/**
 * The device as a picture: the pad grid, buttons, faders and knobs of the template, showing
 * which controls are bound and flashing live as the operator touches them.
 */
export function ControlMap({
  surfaceId,
  template,
  bindings,
  highlighted,
  onSelect,
}: ControlMapProps) {
  const { t } = useTranslation();
  const pads = template.controls.filter((c) => padPosition(c.id));
  const buttons = template.controls.filter((c) => c.type === 'button');
  const faders = template.controls.filter((c) => c.type === 'fader');
  const knobs = template.controls.filter((c) => c.type === 'knob' || c.type === 'encoder');
  const columns = Math.max(1, ...pads.map((c) => padPosition(c.id)?.col ?? 1));
  const rows = Math.max(1, ...pads.map((c) => padPosition(c.id)?.row ?? 1));
  const props = { surfaceId, bindings, highlighted, onSelect };

  return (
    <div
      className={styles.map}
      role="group"
      aria-label={t('surfaces.layout.title', { name: template.name })}
    >
      {pads.length > 0 ? (
        <div
          className={styles.padGrid}
          style={{ gridTemplateColumns: `repeat(${columns}, 1fr)` }}
          data-rows={rows}
        >
          {pads
            .slice()
            .sort((a, b) => {
              const pa = padPosition(a.id);
              const pb = padPosition(b.id);
              // Top row first: row 1 is the bottom row of the hardware.
              return (pb?.row ?? 0) - (pa?.row ?? 0) || (pa?.col ?? 0) - (pb?.col ?? 0);
            })
            .map((control) => (
              <Control key={control.id} control={control} {...props} />
            ))}
        </div>
      ) : null}
      {buttons.length > 0 ? (
        <div className={styles.strip}>
          {buttons.map((control) => (
            <Control key={control.id} control={control} {...props} />
          ))}
        </div>
      ) : null}
      {knobs.length > 0 ? (
        <div className={styles.strip}>
          {knobs.map((control) => (
            <Control key={control.id} control={control} {...props} />
          ))}
        </div>
      ) : null}
      {faders.length > 0 ? (
        <div className={styles.faders}>
          {faders.map((control) => (
            <Control key={control.id} control={control} {...props} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
