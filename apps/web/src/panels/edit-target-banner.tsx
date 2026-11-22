import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditTarget } from '../api/edit-target.js';
import { Button } from '../ui/button.js';
import styles from './edit-target-banner.module.css';

/** The one-line sentence for the current target ("Editing Cue 5 · Worship Set (not live)"). */
export function useEditTargetText(): { text: string; hint: string; tone: Tone } {
  const { t } = useTranslation();
  const target = useEditTarget();
  if (target.kind === 'many') {
    return {
      text: t('editTarget.many'),
      hint: t('editTarget.manyHint', { count: target.count }),
      tone: 'idle',
    };
  }
  if (target.kind === 'cue') {
    return target.cueIsLive
      ? {
          text: t('editTarget.cueLive', { number: target.cueNumber }),
          hint: t('editTarget.cueLiveHint'),
          tone: 'live',
        }
      : {
          text: t('editTarget.cue', { number: target.cueNumber, cuelist: target.cuelistName }),
          hint: t('editTarget.cueHint'),
          tone: 'cue',
        };
  }
  return { text: t('editTarget.live'), hint: t('editTarget.liveHint'), tone: 'programmer' };
}

type Tone = 'programmer' | 'cue' | 'live' | 'idle';

export interface EditTargetBannerProps {
  /** Extra controls on the right (the plan adds "Show preview"). */
  children?: ReactNode;
  /** A compact one-line version (the plan header). */
  compact?: boolean;
}

/**
 * What the value controls change right now: "Live (programmer)", "Editing Cue 5 · Worship Set
 * (not live)", "Editing Cue 5 · LIVE" or "Select one cue to edit it", with one click back to
 * Live. It is the same everywhere (2D Plan, Programmer, Inspector) because it reads the shared
 * edit target. When the controls are disabled it also says why.
 */
export function EditTargetBanner({ children, compact = false }: EditTargetBannerProps) {
  const { t } = useTranslation();
  const target = useEditTarget();
  const { text, hint, tone } = useEditTargetText();
  const why =
    target.blocked === 'readOnly'
      ? t('editTarget.readOnly')
      : target.blocked === 'locked'
        ? t('editTarget.locked')
        : null;
  const badge =
    tone === 'live'
      ? t('editTarget.badgeLive')
      : tone === 'cue'
        ? t('editTarget.badgeEditing')
        : null;
  return (
    <div
      className={`${styles.banner} ${compact ? styles.compact : ''}`}
      data-tone={tone}
      data-testid="edit-target-banner"
      data-kind={target.kind}
      data-cue-live={target.cueIsLive ? 'true' : undefined}
      role="status"
      aria-label={t('editTarget.label')}
      title={hint}
    >
      {badge ? <span className={styles.badge}>{badge}</span> : null}
      <span className={styles.text} data-testid="edit-target-text">
        {text}
      </span>
      {why ? <span className={styles.why}>{why}</span> : null}
      <span className={styles.spacer} />
      {children}
      {target.kind !== 'live' ? (
        <Button
          className={styles.back}
          title={t('editTarget.backToLiveHint')}
          onClick={target.backToLive}
          data-testid="edit-target-back"
        >
          {t('editTarget.backToLive')}
        </Button>
      ) : null}
    </div>
  );
}
