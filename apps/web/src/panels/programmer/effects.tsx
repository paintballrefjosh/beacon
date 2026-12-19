import type { EffectInstance } from '@beacon/core';
import { useTranslation } from 'react-i18next';
import { useProgrammerEffectActions } from '../../api/effects.js';
import { QUICK_EFFECTS, effectToDraft, formatRate, quickDraft } from '../../lib/fx-model.js';
import type { QuickEffect } from '../../lib/fx-model.js';
import { EFFECTS_PANEL_ID, fxEditorRequest } from '../../state/fx-editor.js';
import { Button } from '../../ui/button.js';
import { CloseIcon } from '../../ui/icons.js';
import { useOpenPanel } from '../open-panel.js';
import { KIND_ICONS } from '../effects/fx-icons.js';
import effectStyles from '../effects.module.css';
import { SectionFrame } from './section.js';

/**
 * The programmer's effects (SPEC §6): the effects it is running, each with Edit and Remove, and
 * quick-add buttons that open the Effects editor prefilled (an intensity pulse, a rainbow chase,
 * a pan/tilt circle). Effects are part of the programmer: Clear removes them, and recording a
 * cue or preset can take them along.
 */
export function EffectsSection(props: { effects: readonly EffectInstance[]; canEdit: boolean }) {
  const { effects, canEdit } = props;
  const { t } = useTranslation();
  const open = useOpenPanel();
  const fx = useProgrammerEffectActions();

  const quickAdd = (key: QuickEffect) => {
    fxEditorRequest.request({ ...quickDraft(key), name: t(`fx.quick.${key}`) }, false);
    open(EFFECTS_PANEL_ID);
  };
  const edit = (effect: EffectInstance) => {
    fxEditorRequest.request(effectToDraft(effect), true, effect.targets);
    open(EFFECTS_PANEL_ID);
  };

  return (
    <SectionFrame
      title={t('fx.programmer.title')}
      active={effects.length > 0}
      testId="effects"
      {...(canEdit && effects.length > 0
        ? {
            onRelease: () => void fx.clear(),
            releaseLabel: t('fx.programmer.releaseAll'),
          }
        : {})}
    >
      <div className={effectStyles.quick} role="group" aria-label={t('fx.programmer.quickAdd')}>
        {QUICK_EFFECTS.map((key) => (
          <Button
            key={key}
            size="touch"
            disabled={!canEdit}
            aria-label={t('fx.programmer.addQuick', { name: t(`fx.quick.${key}`) })}
            onClick={() => quickAdd(key)}
          >
            {t(`fx.quick.${key}`)}
          </Button>
        ))}
        <Button size="touch" disabled={!canEdit} onClick={() => open(EFFECTS_PANEL_ID)}>
          {t('fx.programmer.openEditor')}
        </Button>
      </div>
      {effects.length === 0 ? (
        <p className={effectStyles.rowMeta}>{t('fx.programmer.empty')}</p>
      ) : (
        <ul className={effectStyles.list} aria-label={t('fx.programmer.list')}>
          {effects.map((effect) => {
            const Icon = KIND_ICONS[effect.kind];
            return (
              <li key={effect.id} className={effectStyles.row} data-effect-id={effect.id}>
                <Icon size={20} />
                <span className={effectStyles.rowName}>{effect.name}</span>
                <span className={effectStyles.rowMeta}>
                  {t(`fx.kind.${effect.kind}`)} · {formatRate(effect.rate, t('fx.beat'))}
                </span>
                <Button
                  disabled={!canEdit}
                  aria-label={t('fx.running.edit', { name: effect.name })}
                  onClick={() => edit(effect)}
                >
                  {t('fx.running.editShort')}
                </Button>
                <Button
                  variant="ghost"
                  disabled={!canEdit}
                  aria-label={t('fx.programmer.remove', { name: effect.name })}
                  title={t('fx.programmer.remove', { name: effect.name })}
                  onClick={() => void fx.remove(effect.id)}
                >
                  <CloseIcon size={14} />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </SectionFrame>
  );
}
