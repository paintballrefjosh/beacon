import { cuelistBack, cuelistGo, cuelistPause, cuelistRelease } from '@beacon/core';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLiveCommand } from '../api/live-command.js';
import { usePlaybackLive } from '../api/playback.js';
import { useCuelist, useCuelists } from '../api/program.js';
import { useCan, useMe } from '../api/session.js';
import { useShowLock } from '../api/show-lock.js';
import {
  loadServiceCuelist,
  pickServiceCuelist,
  saveServiceCuelist,
  serviceCandidates,
} from '../state/service-cuelist.js';
import { Button } from '../ui/button.js';
import { HoldButton } from '../ui/hold-button.js';
import { LockIcon } from '../ui/icons.js';
import { BackIcon, PauseIcon, PlayIcon } from '../ui/program-icons.js';
import styles from './remote.module.css';

export interface PlaybackTabProps {
  connected: boolean;
}

/**
 * A small playback surface for Operators: the service cuelist's GO, Back and Release with the
 * running and the next cue by name. Release needs a one second hold so a stray touch cannot
 * take the look off the stage. Show Lock is shown (it blocks edits, not playback).
 */
export function PlaybackTab({ connected }: PlaybackTabProps) {
  const { t } = useTranslation();
  const me = useMe();
  const can = useCan();
  const run = useLiveCommand();
  const live = usePlaybackLive();
  const lock = useShowLock();
  const cuelists = useCuelists();
  const [remembered, setRemembered] = useState(() => loadServiceCuelist(me.actor.id));
  const selected = useMemo(
    () => pickServiceCuelist(cuelists.data ?? [], remembered, null),
    [cuelists.data, remembered],
  );
  const selectedId = selected?.id ?? null;
  const detail = useCuelist(selectedId);
  const state = selectedId ? live.cuelists.get(selectedId) : undefined;
  const candidates = serviceCandidates(cuelists.data ?? []);
  const canRun = can('playback.run');
  const off = !canRun || !connected || selectedId === null;

  const cues = detail.data?.cues ?? [];
  const nextCue = state
    ? (cues.find((cue) => cue.id === state.nextCueId) ??
      cues.find((cue) => cue.number === state.nextCueNumber))
    : undefined;
  const running = state !== undefined && state.activeCueNumber !== null;

  const transport = (kind: 'go' | 'back') => {
    if (selectedId) void run(kind === 'go' ? cuelistGo : cuelistBack, { cuelistId: selectedId });
  };

  if (!canRun) {
    return (
      <div className={styles.notice} role="status">
        <h2>{t('remote.playback.noAccessTitle')}</h2>
        <p>{t('remote.playback.noAccess')}</p>
      </div>
    );
  }

  return (
    <div className={styles.playback}>
      {lock.locked ? (
        <div className={styles.banner} data-tone="info" role="status" data-testid="remote-locked">
          <LockIcon size={20} />
          <div>
            <strong>{t('lock.locked')}</strong>
            <span>{lock.lockedSummary ?? t('remote.playback.lockedHint')}</span>
          </div>
        </div>
      ) : null}

      {candidates.length > 1 ? (
        <div className={styles.chips} role="group" aria-label={t('remote.playback.cuelist')}>
          {candidates.map((list) => (
            <button
              key={list.id}
              type="button"
              className={styles.chip}
              aria-pressed={list.id === selectedId}
              onClick={() => {
                setRemembered(list.id);
                saveServiceCuelist(me.actor.id, list.id);
              }}
            >
              {list.name}
            </button>
          ))}
        </div>
      ) : null}

      <section className={styles.card} aria-label={t('remote.playback.title')}>
        {selected ? (
          <h2 className={styles.cardTitle}>{selected.name}</h2>
        ) : (
          <p className={styles.hint}>
            {cuelists.isPending ? t('common.loading') : t('remote.playback.noCuelist')}
          </p>
        )}
        <dl className={styles.cues}>
          <div>
            <dt>{t('remote.playback.now')}</dt>
            <dd data-testid="remote-now">
              {running ? (
                <>
                  <span className={styles.cueNumber}>{state?.activeCueNumber}</span>
                  {state?.activeCueName ?? ''}
                </>
              ) : (
                t('remote.playback.idle')
              )}
            </dd>
          </div>
          <div>
            <dt>{t('remote.playback.next')}</dt>
            <dd data-testid="remote-next">
              {state?.nextCueNumber ? (
                <>
                  <span className={styles.cueNumber}>{state.nextCueNumber}</span>
                  {nextCue?.name ?? ''}
                </>
              ) : (
                t('remote.playback.endOfList')
              )}
            </dd>
          </div>
        </dl>
      </section>

      <Button
        variant="primary"
        className={styles.go}
        disabled={off}
        onClick={() => transport('go')}
      >
        <PlayIcon size={32} />
        {t('remote.playback.go')}
      </Button>
      <div className={styles.buttonRow}>
        <Button className={styles.big} disabled={off} onClick={() => transport('back')}>
          <BackIcon size={22} />
          {t('remote.playback.back')}
        </Button>
        <Button
          className={styles.big}
          disabled={off || !(running || state?.releasing)}
          aria-pressed={state?.paused ?? false}
          onClick={() => {
            if (selectedId) void run(cuelistPause, { cuelistId: selectedId });
          }}
        >
          {state?.paused ? <PlayIcon size={22} /> : <PauseIcon size={22} />}
          {state?.paused ? t('remote.playback.resume') : t('remote.playback.pause')}
        </Button>
        <HoldButton
          className={styles.big}
          disabled={off}
          holdMs={1000}
          onHold={() => {
            if (selectedId) void run(cuelistRelease, { cuelistId: selectedId });
          }}
        >
          {t('remote.playback.releaseHold')}
        </HoldButton>
      </div>
    </div>
  );
}
