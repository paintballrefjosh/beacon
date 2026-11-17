import { memo } from 'react';
import type { CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { DMX_CHANNELS, dmxFillPercent, formatDmxValue } from '../lib/dmx.js';
import type { ValueMode } from '../lib/dmx.js';
import styles from './output-grid.module.css';

interface CellProps {
  channel: number;
  value: number;
  mode: ValueMode;
  label: string;
}

/** One slot. Memoised so a frame only re-renders the cells whose value changed. */
const Cell = memo(function Cell({ channel, value, mode, label }: CellProps) {
  return (
    <li
      className={`${styles.cell} ${value > 0 ? styles.lit : ''}`}
      style={{ '--fill': `${dmxFillPercent(value)}%` } as CSSProperties}
      aria-label={label}
      data-channel={channel}
      data-value={value}
    >
      <span className={styles.channel} aria-hidden="true">
        {channel}
      </span>
      <span className={styles.value} aria-hidden="true">
        {formatDmxValue(value, mode)}
      </span>
    </li>
  );
});

export interface OutputGridProps {
  /** Slot values; slot 1 is index 0. Missing slots count as 0. */
  values: Uint8Array;
  mode: ValueMode;
  /** Accessible name of the grid, e.g. "Universe 3". */
  label: string;
}

/** The 512-slot universe grid of the Output Monitor. */
export function OutputGrid({ values, mode, label }: OutputGridProps) {
  const { t } = useTranslation();
  const cells = [];
  for (let index = 0; index < DMX_CHANNELS; index++) {
    const value = values[index] ?? 0;
    cells.push(
      <Cell
        key={index}
        channel={index + 1}
        value={value}
        mode={mode}
        label={t('outputMonitor.cellLabel', { channel: index + 1, value })}
      />,
    );
  }
  return (
    <ul className={styles.grid} aria-label={label}>
      {cells}
    </ul>
  );
}
