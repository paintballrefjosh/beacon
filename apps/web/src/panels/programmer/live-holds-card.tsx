import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLiveRelease } from '../../api/live-holds.js';
import { useProgrammer } from '../../api/programmer.js';
import { liveHolds } from '../../lib/live-holds.js';
import type { HoldGroup } from '../../lib/live-holds.js';
import { Button } from '../../ui/button.js';
import { WarningIcon } from '../../ui/rig-icons.js';
import styles from '../programmer.module.css';

export interface LiveHoldsCardProps {
  /** The fixtures selected in the panel. */
  selection: readonly string[];
  /** The number of the cue the controls are editing. */
  cueNumber: string;
  canEdit: boolean;
}

/**
 * Shown at the top of Fixture Controls while a cue is the edit target and Live holds values on
 * any of the selected fixtures. Live has priority over cues, so what is set in the cue will not
 * show on those fixtures until Live lets go: the card says so, and releases just those fixtures
 * (and just the attributes Live holds on them) in one click. It pulses for a few seconds when
 * it appears or when the set of held fixtures changes, then stays steady (no motion at all with
 * `prefers-reduced-motion`). Renders nothing when Live holds nothing on the selection.
 */
export function LiveHoldsCard({ selection, cueNumber, canEdit }: LiveHoldsCardProps) {
  const { t } = useTranslation();
  const buffer = useProgrammer();
  const release = useLiveRelease();
  const [busy, setBusy] = useState(false);
  // A blind buffer is staged, not on the output: it overrides nothing.
  const holds = liveHolds(buffer?.mode === 'blind' ? undefined : buffer?.values, selection);
  if (holds.fixtureIds.length === 0) return null;

  const held = holds.fixtureIds.length;
  const groups = holds.groups.map((group: HoldGroup) => t(`liveHolds.group.${group}`)).join(', ');
  const message =
    held === selection.length
      ? t('liveHolds.all', { count: held, groups })
      : t('liveHolds.some', { held, total: selection.length, groups });
  const onRelease = async () => {
    setBusy(true);
    try {
      await release(holds.attributes, holds.fixtureIds);
    } finally {
      setBusy(false);
    }
  };

  return (
    // Keyed by the held fixtures: a new set pulses again.
    <div
      key={holds.fixtureIds.join(',')}
      className={styles.liveCard}
      role="status"
      data-testid="live-holds-card"
      data-held={held}
    >
      <WarningIcon size={18} />
      <p className={styles.liveCardText}>
        <strong>{message}</strong> {t('liveHolds.tail', { count: held, cue: cueNumber })}
      </p>
      <Button
        size="touch"
        disabled={!canEdit || busy}
        title={t('liveHolds.releaseHint', { count: held })}
        onClick={() => void onRelease()}
        data-testid="live-holds-release"
      >
        {t('liveHolds.release')}
      </Button>
    </div>
  );
}
