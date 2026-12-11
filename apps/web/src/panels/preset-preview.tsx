import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { formatPercent } from '../lib/cue-format.js';
import { hasPreview, splitSwatchBackground } from '../lib/preset-preview.js';
import type { PresetPreview } from '../lib/preset-preview.js';
import styles from './preset-preview.module.css';

/**
 * What a preset tile holds, at a glance (SPEC 4.6): a swatch of the colors, a small square with
 * a dot per pan/tilt position, and a thin level bar. Each part only appears when the preset holds
 * that kind of value, and every part has a text label, so the preview is never color alone.
 * Renders nothing for a preset with none of them.
 */
/** The preview as plain text lines (colors, positions, level): the detail a tile's tooltip shows. */
export function previewLines(t: TFunction, preview: PresetPreview): string[] {
  const { colors, dots, level } = preview;
  const lines: string[] = [];
  if (colors.length > 0)
    lines.push(t('presets.preview.colors', { count: colors.length, colors: colors.join(', ') }));
  if (dots.length > 0) lines.push(t('presets.preview.positions', { count: dots.length }));
  if (level)
    lines.push(
      level.min === level.max
        ? t('presets.preview.level', { level: formatPercent(level.max) })
        : t('presets.preview.levelRange', {
            min: formatPercent(level.min),
            max: formatPercent(level.max),
          }),
    );
  return lines;
}

export function PresetPreviewView(props: { preview: PresetPreview }) {
  const { t } = useTranslation();
  const { colors, dots, level } = props.preview;
  if (!hasPreview(props.preview)) return null;
  return (
    <span className={styles.preview} data-testid="preset-preview">
      {colors.length > 0 ? (
        <span
          className={styles.swatch}
          data-count={colors.length}
          style={{ background: splitSwatchBackground(colors) }}
          role="img"
          aria-label={t('presets.preview.colors', {
            count: colors.length,
            colors: colors.join(', '),
          })}
          title={t('presets.preview.colors', { count: colors.length, colors: colors.join(', ') })}
        />
      ) : null}
      {dots.length > 0 ? (
        <span
          className={styles.position}
          role="img"
          aria-label={t('presets.preview.positions', { count: dots.length })}
          title={t('presets.preview.positions', { count: dots.length })}
        >
          {dots.map((dot, i) => (
            <span
              key={i}
              className={styles.dot}
              style={{ left: `${dot.pan * 100}%`, top: `${(1 - dot.tilt) * 100}%` }}
            />
          ))}
        </span>
      ) : null}
      {level ? (
        <span
          className={styles.level}
          role="img"
          aria-label={
            level.min === level.max
              ? t('presets.preview.level', { level: formatPercent(level.max) })
              : t('presets.preview.levelRange', {
                  min: formatPercent(level.min),
                  max: formatPercent(level.max),
                })
          }
          title={
            level.min === level.max
              ? t('presets.preview.level', { level: formatPercent(level.max) })
              : t('presets.preview.levelRange', {
                  min: formatPercent(level.min),
                  max: formatPercent(level.max),
                })
          }
        >
          <span className={styles.levelRange} style={{ width: `${level.max * 100}%` }} />
          <span className={styles.levelFill} style={{ width: `${level.min * 100}%` }} />
        </span>
      ) : null}
    </span>
  );
}
