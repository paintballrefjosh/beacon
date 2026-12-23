import {
  cuelistBack,
  cuelistPause,
  cuelistGo,
  cuelistRelease,
  cuelistReleaseAll,
  cuelistSetMaster,
  masterBlackoutToggle,
  masterGrandSet,
} from '@beacon/core';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMasterBand } from '../api/limits.js';
import { useLiveCommand } from '../api/live-command.js';
import type { LiveCommand } from '../api/live-command.js';
import { usePlaybackLive } from '../api/playback.js';
import type { CuelistLive } from '../api/playback.js';
import { useCuelists, useCuelistsWithCues } from '../api/program.js';
import type { CuelistListItem, CuelistListWithCues } from '../api/program.js';
import { useCan, useMe } from '../api/session.js';
import { formatSeconds } from '../i18n/format.js';
import { percent } from '../lib/programmer-model.js';
import { useOptimisticValue, useThrottledSender } from '../lib/use-live-value.js';
import { cueFocus, useCueFocus } from '../state/cue-focus.js';
import { bindingParts, useShortcutBindings } from '../state/shortcut-registry.js';
import { Button } from '../ui/button.js';
import { usePlaybackSettings } from '../api/playback-settings.js';
import { ConfirmDialog } from '../ui/dialog.js';
import { Fader } from '../ui/fader.js';
import { FaderIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { BackIcon, PauseIcon, PlayIcon, StopIcon } from '../ui/program-icons.js';
import styles from './playback.module.css';
import { definePanel } from './panel-definition.js';
import { TempoControls } from './tempo-controls.js';
import { TimecodeReadout } from './timecode-readout.js';

/** A binding as short text for a hint ("Shift+Space"), or a dash when unbound. */
function shortcutLabel(binding: string | undefined): string {
  return binding ? bindingParts(binding).join('+') : '—';
}

function MasterFader(props: {
  label: string;
  title: string;
  value: number;
  canRun: boolean;
  onSend: (level: number) => void;
  testId: string;
  /** `grand` or a cuelist id, for its limit. */
  master: string;
}) {
  const [level, setLevel] = useOptimisticValue(props.value);
  const send = useThrottledSender(props.onSend);
  const allowed = useMasterBand(props.master);
  return (
    <div className={styles.faderBlock} data-fader={props.testId}>
      <output className={styles.level} aria-label={`${props.label} ${percent(level)}%`}>
        {percent(level)}
      </output>
      <Fader
        orientation="vertical"
        label={props.label}
        value={level}
        allowed={allowed}
        disabled={!props.canRun}
        onChange={(value) => {
          setLevel(value);
          send.push(value);
        }}
        onCommit={() => send.flush()}
      />
      <span className={styles.faderTitle}>{props.title}</span>
    </div>
  );
}

interface StripProps {
  cuelist: CuelistListItem;
  live: CuelistLive | undefined;
  withCues: CuelistListWithCues | undefined;
  focused: boolean;
  canRun: boolean;
  run: LiveCommand;
}

function CuelistStrip({ cuelist, live, withCues, focused, canRun, run }: StripProps) {
  const { t } = useTranslation();
  const active = live && live.activeCueNumber !== null ? live : null;
  const nextCue = withCues?.cues.find(
    (cue) =>
      cue.id === live?.nextCueId || (live?.nextCueId == null && cue.number === live?.nextCueNumber),
  );
  const progress = active ? active.progress : 0;
  const fading = active !== null && progress < 1;

  const transport = (kind: 'go' | 'back' | 'pause' | 'release') => {
    cueFocus.focusCuelist(cuelist.id);
    const input = { cuelistId: cuelist.id };
    if (kind === 'go') void run(cuelistGo, input);
    else if (kind === 'back') void run(cuelistBack, input);
    else if (kind === 'pause') void run(cuelistPause, input);
    else void run(cuelistRelease, input);
  };

  return (
    <li
      className={`${styles.strip} ${focused ? styles.focused : ''} ${active ? styles.running : ''}`}
      data-cuelist={cuelist.number}
      data-running={active ? 'true' : undefined}
    >
      <button
        type="button"
        className={styles.stripHead}
        aria-pressed={focused}
        aria-label={t('cuelists.focusLabel', { number: cuelist.number, name: cuelist.name })}
        onClick={() => cueFocus.focusCuelist(cuelist.id)}
      >
        <span className={styles.stripNumber}>{cuelist.number}</span>
        <span className={styles.stripName}>{cuelist.name}</span>
      </button>

      <div className={styles.cueInfo} aria-live="off">
        {active ? (
          <>
            <span className={styles.currentCue} data-role="current">
              <span className={styles.cueLabel}>{t('playback.current')}</span>
              <span className={styles.cueNumber}>{active.activeCueNumber}</span>
              <span className={styles.cueName}>{active.activeCueName}</span>
            </span>
          </>
        ) : (
          <span className={styles.idle}>{t('playback.idle')}</span>
        )}
        <span className={styles.nextCue} data-role="next">
          <span className={styles.cueLabel}>{t('playback.next')}</span>
          <span className={styles.cueNumber}>{live?.nextCueNumber ?? '—'}</span>
          <span className={styles.cueName}>{nextCue?.name ?? ''}</span>
        </span>
      </div>

      <TimecodeReadout settings={cuelist.timecode} size="compact" />

      <div
        className={styles.progress}
        role="progressbar"
        aria-label={t('playback.progress', { name: cuelist.name })}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(progress * 100)}
        data-fading={fading ? 'true' : undefined}
      >
        <div className={styles.progressFill} style={{ width: `${progress * 100}%` }} />
      </div>
      <div className={styles.status} aria-live="polite">
        {live?.pendingTriggerSec != null ? (
          <span className={styles.pending} data-role="pending">
            {t('playback.followIn', { time: formatSeconds(live.pendingTriggerSec) })}
          </span>
        ) : live?.releasing ? (
          <span className={styles.pending}>{t('playback.releasing')}</span>
        ) : null}
        {live?.paused ? (
          <span className={styles.pending} data-role="paused">
            {t('playback.paused')}
          </span>
        ) : null}
      </div>

      <MasterFader
        testId={`cuelist-${cuelist.number}`}
        master={cuelist.id}
        label={t('playback.masterOf', { name: cuelist.name })}
        title={t('playback.master')}
        value={live?.master ?? cuelist.masterLevel}
        canRun={canRun}
        onSend={(level) => void run(cuelistSetMaster, { cuelistId: cuelist.id, level })}
      />

      <div
        className={styles.transport}
        role="group"
        aria-label={t('cuelists.transport', { name: cuelist.name })}
      >
        <Button
          size="touch"
          variant="primary"
          className={styles.go}
          disabled={!canRun}
          aria-label={t('cuelists.goOf', { name: cuelist.name })}
          onClick={() => transport('go')}
        >
          <PlayIcon size={18} />
          {t('cuelists.go')}
        </Button>
        <div className={styles.transportRow}>
          <Button
            size="touch"
            disabled={!canRun}
            aria-label={t('cuelists.backOf', { name: cuelist.name })}
            onClick={() => transport('back')}
          >
            <BackIcon size={16} />
            {t('cuelists.back')}
          </Button>
          <Button
            size="touch"
            disabled={!canRun || !(active || live?.releasing)}
            aria-label={
              live?.paused
                ? t('cuelists.resumeOf', { name: cuelist.name })
                : t('cuelists.pauseOf', { name: cuelist.name })
            }
            aria-pressed={live?.paused ?? false}
            title={t('cuelists.pauseTitle')}
            onClick={() => transport('pause')}
          >
            {live?.paused ? <PlayIcon size={16} /> : <PauseIcon size={16} />}
            {live?.paused ? t('cuelists.resume') : t('cuelists.pause')}
          </Button>
          <Button
            size="touch"
            disabled={!canRun}
            aria-label={t('cuelists.releaseOf', { name: cuelist.name })}
            onClick={() => transport('release')}
          >
            <StopIcon size={16} />
            {t('cuelists.release')}
          </Button>
        </div>
      </div>
    </li>
  );
}

/**
 * Playback / Faders (SPEC §10.2): Grand Master, blackout and a strip per cuelist with its
 * master, GO / Back / Release, the current and next cue, the fade progress and any pending
 * follow countdown. Operators use it; running playback needs `playback.run`.
 */
function PlaybackPanel() {
  const { t } = useTranslation();
  const can = useCan();
  const canRun = can('playback.run');
  const run = useLiveCommand();
  const live = usePlaybackLive();
  const cuelists = useCuelists();
  const withCues = useCuelistsWithCues();
  const focus = useCueFocus();
  const bindings = useShortcutBindings(useMe().actor.id);
  const settings = usePlaybackSettings();
  const [confirmAll, setConfirmAll] = useState(false);
  const [blackout, setBlackout] = useOptimisticValue<boolean>(live.blackout ?? false);

  const toggleBlackout = () => {
    const next = !blackout;
    setBlackout(next);
    void run(masterBlackoutToggle, { on: next });
  };

  const releaseAll = async () => {
    setConfirmAll(false);
    await run(cuelistReleaseAll, {});
  };

  let strips;
  if (cuelists.isError) {
    strips = (
      <div className={panel.empty} role="alert">
        {t('errors.loadFailed')}
      </div>
    );
  } else if (cuelists.isPending) {
    strips = <p className={panel.muted}>{t('common.loading')}</p>;
  } else if (cuelists.data.length === 0) {
    strips = <div className={panel.empty}>{t('playback.empty')}</div>;
  } else {
    strips = (
      <ul className={styles.strips} aria-label={t('playback.stripsLabel')}>
        {cuelists.data.map((cuelist) => (
          <CuelistStrip
            key={cuelist.id}
            cuelist={cuelist}
            live={live.cuelists.get(cuelist.id)}
            withCues={withCues.data?.find((l) => l.id === cuelist.id)}
            focused={focus.cuelistId === cuelist.id}
            canRun={canRun}
            run={run}
          />
        ))}
      </ul>
    );
  }

  return (
    <div className={`${panel.root} ${styles.operator}`}>
      <div className={panel.toolbar} role="toolbar" aria-label={t('playback.toolbar')}>
        <Button
          size="touch"
          variant={blackout ? 'danger' : 'default'}
          className={`${styles.blackout} ${blackout ? styles.blackoutOn : ''}`}
          aria-pressed={blackout}
          disabled={!canRun}
          title={t('playback.blackoutHint')}
          onClick={toggleBlackout}
        >
          {blackout ? t('playback.blackoutOn') : t('playback.blackout')}
        </Button>
        <Button
          size="touch"
          variant="danger"
          disabled={!canRun}
          onClick={() => (settings.confirmReleaseAll ? setConfirmAll(true) : void releaseAll())}
        >
          <StopIcon size={16} />
          {t('playback.releaseAll')}
        </Button>
        <TempoControls variant="bar" />
        <span className={panel.spacer} />
        <span className={panel.muted} title={t('shortcuts.help')}>
          {t('playback.shortcutsShort', {
            go: shortcutLabel(bindings.go[0]),
            back: shortcutLabel(bindings.back[0]),
          })}
        </span>
      </div>

      {blackout ? (
        <div className={styles.blackoutBanner} role="status">
          {t('playback.blackoutBanner')}
        </div>
      ) : null}

      <div className={styles.board}>
        <div className={styles.master} data-master="grand">
          <MasterFader
            testId="grand"
            master="grand"
            label={t('playback.grandMaster')}
            title={t('playback.grandMasterShort')}
            value={live.grandMaster ?? 1}
            canRun={canRun}
            onSend={(level) => void run(masterGrandSet, { level })}
          />
        </div>
        {strips}
      </div>

      <ConfirmDialog
        open={confirmAll}
        onOpenChange={setConfirmAll}
        title={t('playback.releaseAllTitle')}
        message={t('playback.releaseAllMessage')}
        confirmLabel={t('playback.releaseAll')}
        danger
        onConfirm={() => void releaseAll()}
      />
    </div>
  );
}

export const playbackPanel = definePanel({
  id: 'playback',
  titleKey: 'playback.panelTitle',
  descriptionKey: 'playback.panelDescription',
  icon: FaderIcon,
  component: PlaybackPanel,
  permission: 'show.view',
  singleton: true,
});
