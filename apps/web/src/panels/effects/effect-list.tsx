import type { EffectInstance } from '@beacon/core';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/button.js';
import controls from '../../ui/controls.module.css';
import panel from '../../ui/panel.module.css';
import styles from '../effects.module.css';
import { KIND_ICONS } from './fx-icons.js';

/** One effect of the list at the top of the Effects panel. */
export interface EffectRow {
  effect: EffectInstance;
  /** Waveform or shape and speed, as short text. */
  summary: string;
  /** The FX preset the effect comes from, by name (`null`: the effect's own). */
  preset: string | null;
  /** Runs in Live on top of the cue being edited. */
  overCue: boolean;
  /** Plays on a selected fixture. */
  assigned: boolean;
  /** Its settings are in the editor. */
  open: boolean;
}

/**
 * Every effect of the edit target (Live, or the selected cue), and over a cue also Live's, so
 * nothing runs on the lights without being listed. A click on a row selects the effect's
 * fixtures and opens its settings.
 */
export function EffectList(props: {
  title: string;
  rows: readonly EffectRow[];
  filter: boolean;
  onFilter: (filter: boolean) => void;
  /** Why there are no rows. */
  empty: string;
  onOpen: (effect: EffectInstance) => void;
  onStop: (effect: EffectInstance) => void;
  canStop: (row: EffectRow) => boolean;
  stopHint: string | undefined;
  onAdd: () => void;
  canAdd: boolean;
  addHint: string | undefined;
  /** Stops every Live effect; absent while a cue is the edit target. */
  onStopAll: (() => void) | undefined;
  canStopAll: boolean;
}) {
  const { t } = useTranslation();
  return (
    <section className={styles.section} aria-label={props.title} data-testid="fx-list">
      <div className={styles.listHead}>
        <h3 className={panel.sectionTitle}>{props.title}</h3>
        <label className={controls.checkbox} title={t('fx.list.filterHint')}>
          <input
            type="checkbox"
            checked={props.filter}
            onChange={(event) => props.onFilter(event.target.checked)}
          />
          {t('fx.list.filter')}
        </label>
      </div>
      {props.rows.length === 0 ? (
        <p className={panel.muted}>{props.empty}</p>
      ) : (
        <ul className={styles.list}>
          {props.rows.map((row) => {
            const Icon = KIND_ICONS[row.effect.kind];
            const { effect } = row;
            return (
              <li
                key={effect.id}
                className={[
                  styles.row,
                  row.assigned ? styles.assigned : '',
                  row.open ? styles.rowOpen : '',
                ].join(' ')}
                data-effect-id={effect.id}
                data-assigned={row.assigned ? 'true' : undefined}
                data-open={row.open ? 'true' : undefined}
              >
                <button
                  type="button"
                  className={styles.rowButton}
                  aria-pressed={row.open}
                  aria-label={t('fx.list.open', { name: effect.name })}
                  title={row.overCue ? t('fx.list.liveOverCue') : undefined}
                  onClick={() => props.onOpen(effect)}
                >
                  <Icon size={20} />
                  <span className={styles.rowName}>{effect.name}</span>
                  <span className={styles.rowMeta}>{row.summary}</span>
                  {row.preset !== null ? (
                    <span className={styles.presetTag}>
                      {t('fx.list.preset', { name: row.preset })}
                    </span>
                  ) : null}
                  {row.overCue ? (
                    <span className={styles.presetTag}>{t('fx.list.live')}</span>
                  ) : null}
                </button>
                <Button
                  variant="danger"
                  disabled={!props.canStop(row)}
                  title={row.overCue ? undefined : props.stopHint}
                  aria-label={t('fx.list.stop', { name: effect.name })}
                  onClick={() => props.onStop(effect)}
                >
                  {t('fx.list.stopShort')}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      <div className={styles.listActions}>
        <Button
          variant="primary"
          size="touch"
          disabled={!props.canAdd}
          title={props.addHint}
          onClick={props.onAdd}
        >
          {t('fx.list.add')}
        </Button>
        {props.onStopAll ? (
          <Button disabled={!props.canStopAll} onClick={props.onStopAll}>
            {t('fx.list.stopAll')}
          </Button>
        ) : null}
      </div>
    </section>
  );
}
