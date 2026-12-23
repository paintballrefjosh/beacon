import {
  cuelistBack,
  cuelistGo,
  cuelistPause,
  cuelistReleaseAll,
  cuelistSetMaster,
  masterBlackoutToggle,
  masterGrandSet,
} from '@beacon/core';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMasterBand } from '../api/limits.js';
import { useRestoreHouseLook } from '../api/house-look.js';
import { useLiveCommand } from '../api/live-command.js';
import { usePlaybackLive } from '../api/playback.js';
import type { CuelistLive } from '../api/playback.js';
import { usePlaybackSettings } from '../api/playback-settings.js';
import { useCuelists, useCuelistsWithCues } from '../api/program.js';
import { useCan, useConnectionState, useMe } from '../api/session.js';
import { useShowLock } from '../api/show-lock.js';
import { formatPercent, formatSeconds } from '../i18n/format.js';
import { cueSwatches } from '../lib/cue-swatches.js';
import { useOptimisticValue, useThrottledSender } from '../lib/use-live-value.js';
import { cueFocus, useCueFocus } from '../state/cue-focus.js';
import {
  loadServiceCuelist,
  pickServiceCuelist,
  saveServiceCuelist,
  serviceCandidates,
} from '../state/service-cuelist.js';
import { Button } from '../ui/button.js';
import { ConfirmDialog } from '../ui/dialog.js';
import { Fader } from '../ui/fader.js';
import { HoldButton } from '../ui/hold-button.js';
import { HomeIcon, LockIcon, ServiceIcon, UnlockIcon } from '../ui/icons.js';
import { BackIcon, PauseIcon, PlayIcon, StopIcon } from '../ui/program-icons.js';
import { definePanel } from './panel-definition.js';
import styles from './service.module.css';
import { TempoControls } from './tempo-controls.js';
import { TimecodeReadout } from './timecode-readout.js';

/** How long Restore House Look has to be held (SPEC §10.3: guarded against accidental taps). */
export const HOUSE_HOLD_MS = 1000;
const HINT_MS = 3500;

/** A big horizontal fader with its label and readout. */
function LevelFader(props: {
  label: string;
  value: number;
  disabled: boolean;
  testId: string;
  onSend: (level: number) => void;
  /** `grand` or a cuelist id, for its limit. */
  master: string;
}) {
  const [level, setLevel] = useOptimisticValue(props.value);
  const send = useThrottledSender(props.onSend);
  const allowed = useMasterBand(props.master);
  return (
    <div className={styles.level} data-fader={props.testId}>
      <div className={styles.levelHead}>
        <span className={styles.levelLabel}>{props.label}</span>
        <output className={styles.levelValue} aria-label={`${props.label} ${formatPercent(level)}`}>
          {formatPercent(level)}
        </output>
      </div>
      <Fader
        big
        label={props.label}
        value={level}
        allowed={allowed}
        disabled={props.disabled}
        onChange={(value) => {
          setLevel(value);
          send.push(value);
        }}
        onCommit={() => send.flush()}
      />
    </div>
  );
}

type StripState = 'previous' | 'current' | 'next' | 'upcoming';

interface StripCue {
  id: string;
  number: string;
  name: string;
  state: StripState;
}

/** Previous 1, current, next 3 around the running cue (or the first four when not running). */
export function stripAround(
  cues: readonly { id: string; number: string; name: string }[],
  activeId: string | null,
  activeNumber: string | null,
  nextNumber: string | null,
): StripCue[] {
  const index = cues.findIndex((cue) => cue.id === activeId || cue.number === activeNumber);
  const running = activeNumber !== null && index >= 0;
  const from = running ? Math.max(0, index - 1) : 0;
  const to = running ? index + 4 : 4;
  return cues.slice(from, to).map((cue, i) => {
    const position = from + i;
    let state: StripState = 'upcoming';
    if (running && position < index) state = 'previous';
    else if (running && position === index) state = 'current';
    else if (cue.number === nextNumber) state = 'next';
    return { id: cue.id, number: cue.number, name: cue.name, state };
  });
}

function statusOf(live: CuelistLive | undefined) {
  if (live?.paused) return 'paused' as const;
  if (!live || live.activeCueNumber === null) return 'idle' as const;
  if (live.releasing) return 'releasing' as const;
  if (live.progress < 1) return 'fading' as const;
  return 'running' as const;
}

/**
 * Whether Pause / Resume would do anything: the cuelist is paused, or something in it moves (a
 * fade, a release or a waiting follow), which is all the engine can pause.
 */
function canPauseOrResume(live: CuelistLive | undefined): boolean {
  if (!live) return false;
  if (live.paused || live.releasing) return true;
  return live.activeCueNumber !== null && (live.progress < 1 || live.pendingTriggerSec != null);
}

/**
 * Service (SPEC §10.2, §10.3): the Operator's "Sunday" screen. Big GO, Back and Pause, what is on
 * stage and what comes next, the masters, Blackout, Restore House Look, Release All and Show
 * Lock, and nothing that edits the show. Everything is touch-sized, and a lost server
 * connection is a banner you cannot miss, with GO disabled and the reason given.
 */
function ServicePanel() {
  const { t } = useTranslation();
  const me = useMe();
  const userId = me.actor.id;
  const can = useCan();
  const canRun = can('playback.run');
  const connection = useConnectionState();
  const connected = connection === 'open';
  const run = useLiveCommand();
  const live = usePlaybackLive();
  const cuelists = useCuelists();
  const withCues = useCuelistsWithCues();
  const settings = usePlaybackSettings();
  const lock = useShowLock();
  const house = useRestoreHouseLook();
  const focus = useCueFocus();
  const [remembered, setRemembered] = useState(() => loadServiceCuelist(userId));
  const [confirmRelease, setConfirmRelease] = useState(false);
  const [confirmHouse, setConfirmHouse] = useState(false);
  const [holdHint, setHoldHint] = useState(false);
  const hintTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(hintTimer.current), []);

  const selected = useMemo(
    () => pickServiceCuelist(cuelists.data ?? [], remembered, focus.cuelistId),
    [cuelists.data, remembered, focus.cuelistId],
  );
  const selectedId = selected?.id ?? null;

  // The keyboard shortcuts (Space = GO) act on the focused cuelist: keep it the service one.
  useEffect(() => {
    if (selectedId && focus.cuelistId !== selectedId) cueFocus.focusCuelist(selectedId);
  }, [selectedId, focus.cuelistId]);

  const choose = (id: string) => {
    setRemembered(id);
    saveServiceCuelist(userId, id);
    cueFocus.focusCuelist(id);
  };

  const [blackout, setBlackout] = useOptimisticValue<boolean>(live.blackout ?? false);

  const cues = useMemo(
    () => withCues.data?.find((list) => list.id === selectedId)?.cues ?? [],
    [withCues.data, selectedId],
  );
  const state = selectedId ? live.cuelists.get(selectedId) : undefined;
  const active = state && state.activeCueNumber !== null ? state : null;
  const currentCue = active
    ? (cues.find((cue) => cue.id === active.activeCueId) ??
      cues.find((cue) => cue.number === active.activeCueNumber))
    : undefined;
  const nextCue = state
    ? (cues.find((cue) => cue.id === state.nextCueId) ??
      cues.find((cue) => cue.number === state.nextCueNumber))
    : undefined;
  const nextNumber = state?.nextCueNumber ?? null;
  const nextSwatches = useMemo(() => cueSwatches(nextCue?.values), [nextCue]);
  const strip = useMemo(
    () =>
      stripAround(cues, active?.activeCueId ?? null, active?.activeCueNumber ?? null, nextNumber),
    [cues, active?.activeCueId, active?.activeCueNumber, nextNumber],
  );
  const status = statusOf(state);
  const progress = active ? active.progress : 0;
  const paused = state?.paused ?? false;

  const reason = !canRun
    ? t('service.reasonNoPermission')
    : !connected
      ? t('service.reasonDisconnected')
      : !selected
        ? t('service.reasonNoCuelist')
        : null;
  const controlsOff = !canRun || !connected;

  const transport = (kind: 'go' | 'back' | 'pause') => {
    if (!selectedId || reason) return;
    const command = { go: cuelistGo, back: cuelistBack, pause: cuelistPause }[kind];
    void run(command, { cuelistId: selectedId });
  };

  const toggleBlackout = () => {
    const next = !blackout;
    setBlackout(next);
    void run(masterBlackoutToggle, { on: next });
  };

  const releaseAll = () => {
    setConfirmRelease(false);
    void run(cuelistReleaseAll, {});
  };

  const restoreHouse = () => {
    setConfirmHouse(false);
    setHoldHint(false);
    void house.restore();
  };

  const showHoldHint = () => {
    setHoldHint(true);
    clearTimeout(hintTimer.current);
    hintTimer.current = setTimeout(() => setHoldHint(false), HINT_MS);
  };

  const candidates = serviceCandidates(cuelists.data ?? []);

  if (cuelists.isError) {
    return (
      <div className={styles.root}>
        <div className={styles.banner} data-tone="error" role="alert">
          {t('errors.loadFailed')}
        </div>
      </div>
    );
  }

  return (
    <div className={styles.root} data-state={connected ? 'online' : 'offline'}>
      {!connected ? (
        <div className={styles.banner} data-tone="error" role="alert" data-testid="service-offline">
          <strong>{t('service.disconnectedTitle')}</strong>
          <span>
            {connection === 'closed'
              ? t('service.disconnectedClosed')
              : t('service.disconnectedReconnecting')}
          </span>
        </div>
      ) : null}
      {blackout ? (
        <div className={styles.banner} data-tone="blackout" role="status">
          {t('service.blackoutBanner')}
        </div>
      ) : null}

      <header className={styles.head}>
        {cuelists.isPending ? (
          <p className={styles.muted}>{t('common.loading')}</p>
        ) : candidates.length === 0 ? (
          <p className={styles.muted}>{t('service.noCuelists')}</p>
        ) : candidates.length === 1 ? (
          <h2 className={styles.listName}>
            <span className={styles.listNumber}>{candidates[0]?.number}</span>
            {candidates[0]?.name}
          </h2>
        ) : (
          <div className={styles.picker} role="radiogroup" aria-label={t('service.pickCuelist')}>
            {candidates.map((cuelist) => (
              <button
                key={cuelist.id}
                type="button"
                role="radio"
                aria-checked={cuelist.id === selectedId}
                className={styles.pick}
                onClick={() => choose(cuelist.id)}
              >
                <span className={styles.listNumber}>{cuelist.number}</span>
                <span className={styles.pickName}>{cuelist.name}</span>
              </button>
            ))}
          </div>
        )}
      </header>

      <div className={styles.grid}>
        <section className={`${styles.card} ${styles.now}`} aria-label={t('service.nowLabel')}>
          <div className={styles.cardHead}>
            <span className={styles.cardLabel}>{t('service.now')}</span>
            <span className={styles.chip} data-status={status} role="status">
              {status === 'fading'
                ? t('service.fading', { percent: formatPercent(progress) })
                : t(`service.status.${status}`)}
            </span>
          </div>
          {active ? (
            <>
              <div className={styles.cueMain} data-role="current">
                <span className={styles.cueNumber}>{active.activeCueNumber}</span>
                <span className={styles.cueName}>
                  {active.activeCueName || currentCue?.name || ''}
                </span>
              </div>
              {currentCue?.notes ? (
                <p className={styles.notes} data-role="notes">
                  {currentCue.notes}
                </p>
              ) : null}
            </>
          ) : (
            <p className={styles.idle} data-role="current">
              {t('service.idle')}
            </p>
          )}
          <div
            className={styles.progress}
            role="progressbar"
            aria-label={t('service.progress')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(progress * 100)}
            data-fading={active && progress < 1 ? 'true' : undefined}
          >
            <div className={styles.progressFill} style={{ width: `${progress * 100}%` }} />
          </div>
          {selected?.timecode?.enabled ? (
            <div className={styles.timecode}>
              <TimecodeReadout settings={selected.timecode} size="large" />
            </div>
          ) : null}
          {state?.pendingTriggerSec != null ? (
            <p className={styles.follow} data-role="pending">
              {t('service.followIn', { time: formatSeconds(state.pendingTriggerSec) })}
            </p>
          ) : null}
        </section>

        <div className={`${styles.transport}`}>
          <Button
            size="touch"
            className={styles.back}
            disabled={controlsOff || !selected}
            aria-describedby={reason ? 'service-go-reason' : undefined}
            onClick={() => transport('back')}
          >
            <BackIcon size={28} />
            {t('service.back')}
          </Button>
          <Button
            size="touch"
            className={`${styles.pause} ${paused ? styles.pauseOn : ''}`}
            disabled={controlsOff || !selected || !canPauseOrResume(state)}
            aria-pressed={paused}
            aria-describedby={reason ? 'service-go-reason' : undefined}
            title={t('cuelists.pauseTitle')}
            onClick={() => transport('pause')}
          >
            {paused ? <PlayIcon size={28} /> : <PauseIcon size={28} />}
            {paused ? t('cuelists.resume') : t('cuelists.pause')}
          </Button>
          <Button
            size="touch"
            variant="primary"
            className={styles.go}
            disabled={controlsOff || !selected}
            aria-describedby={reason ? 'service-go-reason' : undefined}
            onClick={() => transport('go')}
          >
            <PlayIcon size={40} />
            {t('service.go')}
          </Button>
          {reason ? (
            <p id="service-go-reason" className={styles.reason} role="status">
              {reason}
            </p>
          ) : null}
        </div>

        <section className={`${styles.card} ${styles.next}`} aria-label={t('service.nextLabel')}>
          <span className={styles.cardLabel}>{t('service.next')}</span>
          {nextNumber !== null ? (
            <>
              <span className={styles.nextMain} data-role="next">
                <span className={styles.nextNumber}>{nextNumber}</span>
                <span className={styles.nextName}>{nextCue?.name ?? ''}</span>
              </span>
              {nextCue?.notes ? (
                <p className={styles.nextNotes} data-role="next-notes">
                  {nextCue.notes}
                </p>
              ) : null}
              {nextSwatches.length > 0 ? (
                <ul
                  className={styles.swatches}
                  data-role="next-look"
                  aria-label={t('service.nextLook', { count: nextSwatches.length })}
                >
                  {nextSwatches.map((color) => (
                    <li
                      key={color}
                      className={styles.swatch}
                      style={{ background: color }}
                      data-color={color}
                    />
                  ))}
                </ul>
              ) : null}
            </>
          ) : (
            <span className={styles.nextEnd} data-role="next">
              {selected ? t('service.endOfList') : '—'}
            </span>
          )}
        </section>

        <div className={styles.tempo}>
          <TempoControls variant="card" />
        </div>

        <ol className={styles.strip} aria-label={t('service.stripLabel')}>
          {strip.map((cue) => (
            <li
              key={cue.id}
              className={styles.stripCue}
              data-state={cue.state}
              aria-current={cue.state === 'current' ? 'step' : undefined}
            >
              <span className={styles.stripNumber}>{cue.number}</span>
              <span className={styles.stripName}>{cue.name || t('service.unnamedCue')}</span>
            </li>
          ))}
        </ol>

        <section
          className={`${styles.card} ${styles.masters}`}
          aria-label={t('service.mastersLabel')}
        >
          {selected ? (
            <LevelFader
              testId="cuelist"
              master={selected.id}
              label={t('service.cuelistMaster', { name: selected.name })}
              value={state?.master ?? selected.masterLevel}
              disabled={controlsOff}
              onSend={(level) => void run(cuelistSetMaster, { cuelistId: selected.id, level })}
            />
          ) : null}
          <LevelFader
            testId="grand"
            master="grand"
            label={t('playback.grandMaster')}
            value={live.grandMaster ?? 1}
            disabled={controlsOff}
            onSend={(level) => void run(masterGrandSet, { level })}
          />
          <Button
            size="touch"
            variant={blackout ? 'danger' : 'default'}
            className={`${styles.big} ${blackout ? styles.blackoutOn : ''}`}
            aria-pressed={blackout}
            disabled={controlsOff}
            title={t('playback.blackoutHint')}
            onClick={toggleBlackout}
          >
            {blackout ? t('service.blackoutOn') : t('playback.blackout')}
          </Button>
        </section>

        <section
          className={`${styles.card} ${styles.actions}`}
          aria-label={t('service.actionsLabel')}
        >
          {settings.confirmRestoreHouse ? (
            <Button
              size="touch"
              variant="danger"
              className={styles.big}
              disabled={controlsOff || house.busy}
              onClick={() => setConfirmHouse(true)}
            >
              <HomeIcon size={26} />
              {t('service.restoreHouse')}
            </Button>
          ) : (
            <HoldButton
              className={styles.big}
              holdMs={HOUSE_HOLD_MS}
              disabled={controlsOff || house.busy}
              aria-describedby="service-house-hint"
              onHold={restoreHouse}
              onEarlyRelease={showHoldHint}
            >
              <HomeIcon size={26} />
              {t('service.restoreHouse')}
            </HoldButton>
          )}
          <p
            id="service-house-hint"
            className={styles.hint}
            data-emphasis={holdHint ? 'true' : undefined}
            role={holdHint ? 'status' : undefined}
          >
            {settings.confirmRestoreHouse
              ? t('service.restoreHouseConfirmHint')
              : t('service.restoreHouseHoldHint', { count: HOUSE_HOLD_MS / 1000 })}
          </p>

          <Button
            size="touch"
            variant="danger"
            className={styles.big}
            disabled={controlsOff}
            onClick={() => (settings.confirmReleaseAll ? setConfirmRelease(true) : releaseAll())}
          >
            <StopIcon size={22} />
            {t('playback.releaseAll')}
          </Button>

          {lock.canToggle ? (
            <Button
              size="touch"
              className={`${styles.big} ${lock.locked ? styles.lockOn : ''}`}
              title={lock.lockedSummary ?? undefined}
              aria-pressed={lock.locked}
              disabled={lock.busy || lock.loading || !connected}
              onClick={lock.toggle}
            >
              {lock.locked ? <LockIcon size={22} /> : <UnlockIcon size={22} />}
              {lock.locked ? t('lock.locked') : t('lock.unlocked')}
            </Button>
          ) : (
            <p className={`${styles.lockState} ${lock.locked ? styles.lockOn : ''}`} role="status">
              {lock.locked ? <LockIcon size={22} /> : <UnlockIcon size={22} />}
              {lock.locked ? t('lock.locked') : t('lock.unlocked')}
            </p>
          )}
          {lock.lockedSummary ? (
            <p className={styles.hint} data-role="lock-info">
              {lock.lockedSummary}
            </p>
          ) : null}
        </section>
      </div>

      <ConfirmDialog
        open={confirmRelease}
        onOpenChange={setConfirmRelease}
        title={t('playback.releaseAllTitle')}
        message={t('playback.releaseAllMessage')}
        confirmLabel={t('playback.releaseAll')}
        danger
        onConfirm={releaseAll}
      />
      <ConfirmDialog
        open={confirmHouse}
        onOpenChange={setConfirmHouse}
        title={t('service.restoreHouseTitle')}
        message={t('service.restoreHouseMessage')}
        confirmLabel={t('service.restoreHouse')}
        danger
        onConfirm={restoreHouse}
      />
    </div>
  );
}

export const servicePanel = definePanel({
  id: 'service',
  titleKey: 'service.panelTitle',
  descriptionKey: 'service.panelDescription',
  icon: ServiceIcon,
  component: ServicePanel,
  permission: 'show.view',
  singleton: true,
});
