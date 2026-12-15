import type { EffectInstance, Preset } from '@beacon/core';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePresetCategories } from '../api/program.js';
import { formatRate } from '../lib/fx-model.js';
import { categoryName } from '../lib/preset-categories.js';
import { formatPercent, toDmx } from '../lib/cue-format.js';
import { capabilityName } from '../lib/cue-look.js';
import type { FixtureLookRows, LookRow } from '../lib/cue-look.js';
import { colorIntentHex } from '../lib/program-colors.js';
import panel from '../ui/panel.module.css';
import styles from './cue-editor.module.css';
import contentStyles from './cue-contents.module.css';
import { KIND_ICONS } from './effects/fx-icons.js';
import effectStyles from './effects.module.css';
import grid from './grid.module.css';

/** The 8/16/24-bit resolution of the channel behind a row (8 when the profile has none). */
export const resolutionOf = (row: LookRow): 8 | 16 | 24 => row.channel?.resolution ?? 8;

/** A color swatch or a preset chip: the values that are not a plain number. */
export function ValueChip(props: { row: LookRow; presets: ReadonlyMap<string, Preset> }) {
  const { t } = useTranslation();
  const categories = usePresetCategories();
  const { value } = props.row;
  if (value.kind === 'color') {
    const color = colorIntentHex(value.color);
    return (
      <span className={styles.colorValue}>
        <span
          className={styles.swatch}
          style={{ background: color }}
          role="img"
          aria-label={t('cueEditor.swatch', { color })}
        />
        <span className={grid.mono}>{color}</span>
        {value.color.whiteBoost ? (
          <span className={styles.tag}>{t('cueEditor.whiteBoost')}</span>
        ) : null}
      </span>
    );
  }
  if (value.kind === 'preset') {
    const preset = props.presets.get(value.presetId);
    return preset ? (
      <span
        className={styles.presetChip}
        title={t('cueEditor.presetTitle', {
          category: categoryName(categories.data, preset.category),
        })}
      >
        {t('cueEditor.presetChip', { number: preset.number, name: preset.name })}
        {value.except
          ? ` ${t('presetLink.except', {
              what: value.except.map((family) => t(`presetLink.family.${family}`)).join(', '),
            })}`
          : ''}
      </span>
    ) : (
      <span className={`${styles.presetChip} ${styles.missing}`}>
        {t('cueEditor.presetMissing')}
      </span>
    );
  }
  return null;
}

export interface CueContentsProps {
  /** Fixtures and their values, in display order (see `buildCueLook`, `buildProgrammerLook`). */
  look: readonly FixtureLookRows[];
  /** Effects to list under the fixtures. */
  effects: readonly EffectInstance[];
  presets: ReadonlyMap<string, Preset>;
  /** Accessible name of the table. */
  label: string;
  /** Shown instead of the table when there is nothing in `look` or `effects`. */
  emptyText: string;
}

/**
 * The contents of a cue, read only: every fixture with its parameters and values, then the
 * effects. The Live tab shows the programmer through it, so the programmer reads like a cue
 * ("what is set by hand right now"). Values can be shown as percent or DMX.
 */
export function CueContents(props: CueContentsProps) {
  const { t } = useTranslation();
  const [unit, setUnit] = useState<'percent' | 'dmx'>('percent');
  const rows = props.look;
  const empty = rows.length === 0 && props.effects.length === 0;
  const effectList = props.effects;
  if (empty) return <div className={panel.empty}>{props.emptyText}</div>;
  return (
    <div className={contentStyles.root} data-testid="cue-contents">
      <div className={styles.chips} role="group" aria-label={t('cueEditor.units')}>
        {(['percent', 'dmx'] as const).map((u) => (
          <button
            key={u}
            type="button"
            className={styles.chip}
            aria-pressed={unit === u}
            onClick={() => setUnit(u)}
          >
            {t(`cueEditor.unit.${u}`)}
          </button>
        ))}
      </div>
      {rows.length > 0 ? (
        <div className={grid.scroller} role="grid" aria-label={props.label} tabIndex={0}>
          <div className={`${grid.grid} ${contentStyles.grid}`}>
            <div className={`${grid.row} ${grid.head}`} role="row">
              <div role="columnheader">{t('cueEditor.column.attribute')}</div>
              <div role="columnheader">{t('cueEditor.column.category')}</div>
              <div role="columnheader">{t('cueEditor.column.value')}</div>
            </div>
            {rows.map((group) => {
              const fixtureLabel = group.fixture
                ? `${group.fixture.number} ${group.fixture.name}`
                : t('cueEditor.unknownFixture');
              return (
                <div key={group.fixtureId} role="rowgroup" data-fixture={group.fixture?.number}>
                  <div
                    className={`${grid.row} ${styles.fixtureRow} ${contentStyles.fixtureRow}`}
                    role="row"
                  >
                    <div role="gridcell" className={contentStyles.fixtureName}>
                      <strong>{fixtureLabel}</strong>
                      {group.profile ? (
                        <span className={grid.muted}>
                          {' '}
                          · {group.profile.shortName ?? group.profile.model}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  {group.rows.map((row) => {
                    const capabilityId = row.value.kind === 'capability' ? row.value.id : '';
                    return (
                      <div
                        key={row.key}
                        className={grid.row}
                        role="row"
                        data-attribute={row.key}
                        data-state={row.state}
                      >
                        <div role="gridcell" className={styles.attribute}>
                          <span>{row.key}</span>
                          {row.channel?.name && row.channel.name !== row.attribute ? (
                            <span className={grid.muted}> · {row.channel.name}</span>
                          ) : null}
                        </div>
                        <div role="gridcell" className={grid.muted}>
                          {t(`cueEditor.category.${row.category}`)}
                        </div>
                        <div role="gridcell" data-col="value" className={contentStyles.value}>
                          {row.value.kind === 'raw' ? (
                            <span className={grid.mono}>
                              {unit === 'percent'
                                ? `${formatPercent(row.value.value)}%`
                                : toDmx(row.value.value, resolutionOf(row))}
                            </span>
                          ) : row.value.kind === 'capability' ? (
                            <span>
                              {capabilityName(row.channel, capabilityId) ?? capabilityId}
                              {row.value.value !== undefined
                                ? ` (${formatPercent(row.value.value)}%)`
                                : ''}
                            </span>
                          ) : (
                            <ValueChip row={row} presets={props.presets} />
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
      {effectList.length > 0 ? (
        <section className={effectStyles.section} aria-label={t('cueEditor.effects.title')}>
          <h3 className={panel.sectionTitle}>{t('cueEditor.effects.title')}</h3>
          <ul className={effectStyles.list} aria-label={t('cueEditor.effects.list')}>
            {effectList.map((effect) => {
              const Icon = KIND_ICONS[effect.kind];
              return (
                <li
                  key={effect.id}
                  className={effectStyles.row}
                  data-effect-id={effect.id}
                  data-state="recorded"
                >
                  <Icon size={20} />
                  <span className={effectStyles.rowName}>{effect.name}</span>
                  <span className={effectStyles.rowMeta}>
                    {t(`fx.kind.${effect.kind}`)} · {formatRate(effect.rate, t('fx.beat'))}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
