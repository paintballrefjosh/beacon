import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import styles from './set-mark.module.css';

/**
 * A tab label with the animated "set on the selected fixtures" underline when `on` (SPEC §10.2).
 * Screen readers hear "set on the selection" after the label.
 */
export function SetMark(props: { on: boolean; children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <span
      className={props.on ? styles.setMark : undefined}
      data-set={props.on ? 'true' : undefined}
    >
      {props.children}
      {props.on ? <span className="sr-only">{` ${t('setMark.label')}`}</span> : null}
    </span>
  );
}
