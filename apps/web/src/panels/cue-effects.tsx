import type { EffectInstance } from '@beacon/core';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { stopEffectsOf } from '../api/effects-contract.js';
import { formatRate } from '../lib/fx-model.js';
import { cueEffectRows } from '../lib/fx-resolve.js';
import type { FxCue } from '../lib/fx-resolve.js';
import { Button } from '../ui/button.js';
import panel from '../ui/panel.module.css';
import { KIND_ICONS } from './effects/fx-icons.js';
import effectStyles from './effects.module.css';

export interface CueEffectsProps {
  cue: FxCue;
  cues: readonly FxCue[];
  canEdit: boolean;
  /** Change the cue's effect list and/or the tracked effects it stops. */
  onChange: (input: { effects?: EffectInstance[]; stopEffects?: string[] }) => void;
}

/**
 * The effects of a cue (SPEC §6): the ones recorded in it, the ones a tracking cue carries over
 * from earlier cues, and the tracked ones it stops. A recorded effect can be removed from the
 * cue; a tracked one can be stopped (`stopEffects`) and resumed again. Hidden when the cue has
 * no effects at all.
 */
export function CueEffects({ cue, cues, canEdit, onChange }: CueEffectsProps) {
  const { t } = useTranslation();
  const rows = useMemo(() => cueEffectRows(cues, cue.id), [cues, cue.id]);
  if (rows.length === 0) return null;
  const stops = stopEffectsOf(cue);
  const tracking = cue.mode === 'tracking';
  return (
    <section className={effectStyles.section} aria-label={t('cueEditor.effects.title')}>
      <h3 className={panel.sectionTitle}>{t('cueEditor.effects.title')}</h3>
      <ul className={effectStyles.list} aria-label={t('cueEditor.effects.list')}>
        {rows.map(({ effect, state, from }) => {
          const Icon = KIND_ICONS[effect.kind];
          return (
            <li
              key={`${state}:${effect.id}`}
              className={effectStyles.row}
              data-effect-id={effect.id}
              data-state={state}
            >
              <Icon size={20} />
              <span className={effectStyles.rowName}>{effect.name}</span>
              <span className={effectStyles.rowMeta}>
                {t(`fx.kind.${effect.kind}`)} · {formatRate(effect.rate, t('fx.beat'))}
              </span>
              <span className={effectStyles.state} data-state={state}>
                {state === 'tracked'
                  ? t('cueEditor.effects.state.tracked', { number: from?.cueNumber ?? '' })
                  : t(`cueEditor.effects.state.${state}`)}
              </span>
              {state === 'recorded' ? (
                <Button
                  variant="ghost"
                  disabled={!canEdit}
                  aria-label={t('cueEditor.effects.remove', { name: effect.name })}
                  onClick={() =>
                    onChange({ effects: cue.effects.filter((e) => e.id !== effect.id) })
                  }
                >
                  {t('cueEditor.effects.removeShort')}
                </Button>
              ) : null}
              {state === 'tracked' && tracking ? (
                <Button
                  variant="ghost"
                  disabled={!canEdit}
                  title={t('cueEditor.effects.stopHint')}
                  aria-label={t('cueEditor.effects.stop', { name: effect.name })}
                  onClick={() => onChange({ stopEffects: [...stops, effect.id] })}
                >
                  {t('cueEditor.effects.stopShort')}
                </Button>
              ) : null}
              {state === 'stopped' ? (
                <Button
                  variant="ghost"
                  disabled={!canEdit}
                  aria-label={t('cueEditor.effects.resume', { name: effect.name })}
                  onClick={() => onChange({ stopEffects: stops.filter((id) => id !== effect.id) })}
                >
                  {t('cueEditor.effects.resumeShort')}
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
