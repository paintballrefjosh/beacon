import { useTranslation } from 'react-i18next';
import styles from './pool.module.css';

/** Swatches offered for groups; each reads on the dark, dim and light themes. */
export const GROUP_COLORS: readonly string[] = [
  '#e5484d',
  '#f76b15',
  '#ffb224',
  '#30a46c',
  '#12a594',
  '#3e63dd',
  '#8e4ec6',
  '#d6409f',
];

export interface ColorFieldProps {
  /** `#rrggbb`, or `null` for no colour. */
  value: string | null;
  onChange: (value: string | null) => void;
  label: string;
}

/** A colour choice: a row of big swatches, "none" and a free colour input. */
export function ColorField({ value, onChange, label }: ColorFieldProps) {
  const { t } = useTranslation();
  const current = value?.toLowerCase() ?? null;
  return (
    <div className={styles.colors} role="radiogroup" aria-label={label}>
      <button
        type="button"
        role="radio"
        aria-checked={current === null}
        aria-label={t('colorField.none')}
        title={t('colorField.none')}
        className={`${styles.colorChoice} ${styles.colorNone}`}
        onClick={() => onChange(null)}
      >
        {t('colorField.noneShort')}
      </button>
      {GROUP_COLORS.map((color) => (
        <button
          key={color}
          type="button"
          role="radio"
          aria-checked={current === color}
          aria-label={color}
          title={color}
          className={styles.colorChoice}
          style={{ background: color }}
          onClick={() => onChange(color)}
        />
      ))}
      <input
        type="color"
        className={styles.colorInput}
        aria-label={t('colorField.custom')}
        value={current ?? '#808080'}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}
