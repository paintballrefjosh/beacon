import { programmerClear } from '@beacon/core';
import { useMemo, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useFixtureCopyPaste } from '../api/fixture-clipboard.js';
import { useLiveCommand } from '../api/live-command.js';
import { useProgrammer } from '../api/programmer.js';
import { usePresets } from '../api/program.js';
import { useFixtures, useProfiles } from '../api/rig.js';
import { useCan, useMe } from '../api/session.js';
import { buildProgrammerLook } from '../lib/cue-look.js';
import { fixtureSelection } from '../state/selection.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import panel from '../ui/panel.module.css';
import { CueContents } from './cue-contents.js';
import styles from './live-view.module.css';

const FADE_CHOICES = [0, 1, 2, 5] as const;

/** How many values (and effects) the programmer holds: what a clear or a copy would act on. */
export function useProgrammerHeld(): { values: number; effects: number } {
  const buffer = useProgrammer();
  return useMemo(
    () => ({
      values: Object.values(buffer?.values ?? {}).reduce(
        (n, own) => n + Object.keys(own).length,
        0,
      ),
      effects: buffer?.effects.length ?? 0,
    }),
    [buffer],
  );
}

/**
 * The Live tab: the manual overrides (your programmer) shown like a cue, fixtures by parameters
 * with their values and the effects, plus the way back. Live is for overriding and for testing
 * without changing cues; it never records. Clear releases everything set by hand (over a chosen
 * fade) so the lights return to what is next in the priority list; Copy puts all of it on the
 * cue clipboard, to paste into a cue (Paste merges the values into the selected cues, or makes
 * a new cue when none is selected). Ctrl+C copies the selected fixtures' values (all of Live
 * when no fixtures are selected).
 *
 * The server only exposes the programmer of the signed-in user, so this is always "your"
 * programmer; other users' programmers are not visible here.
 */
export function LiveView() {
  const { t } = useTranslation();
  const can = useCan();
  const canEdit = can('program.edit');
  const me = useMe();
  const live = useLiveCommand();
  const clipboard = useFixtureCopyPaste();
  const buffer = useProgrammer();
  const fixtures = useFixtures();
  const profiles = useProfiles();
  const presets = usePresets();
  const [fade, setFade] = useState<number>(0);

  const held = useProgrammerHeld();
  const hasProgrammed = held.values > 0 || held.effects > 0;
  const look = useMemo(
    () => buildProgrammerLook(buffer?.values ?? {}, fixtures.data ?? [], profiles.data ?? []),
    [buffer?.values, fixtures.data, profiles.data],
  );
  const presetById = useMemo(
    () => new Map((presets.data ?? []).map((preset) => [preset.id as string, preset])),
    [presets.data],
  );
  const blind = buffer?.mode === 'blind';

  const clear = () => {
    void live(programmerClear, fade > 0 ? { fadeSec: fade } : {});
  };

  /** Ctrl+C with no fixtures selected copies all of Live (with some selected, the global handler copies those). */
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    if (event.key.toLowerCase() !== 'c' || fixtureSelection.get().length > 0) return;
    if (!hasProgrammed) return;
    event.preventDefault();
    clipboard.copyAllLive();
  };

  return (
    <div
      className={`${panel.root} ${styles.root}`}
      data-testid="live-view"
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <div className={panel.toolbar} role="toolbar" aria-label={t('live.title')}>
        <div className={styles.who}>
          <strong data-testid="live-owner">
            {t('live.programmerOf', { name: me.actor.displayName })}
          </strong>
          <span className={panel.muted}>{t('live.programmerHint')}</span>
        </div>
        <span className={panel.spacer} />
        <span className={panel.muted} aria-live="polite" data-testid="live-count">
          {t('live.valueCount', { count: held.values })}
          {held.effects > 0 ? ` · ${t('live.effectCount', { count: held.effects })}` : ''}
        </span>
        <label className={styles.fade}>
          <span>{t('programmer.fade')}</span>
          <select
            className={controls.select}
            aria-label={t('programmer.clearFade')}
            value={fade}
            onChange={(event) => setFade(Number(event.target.value))}
          >
            {FADE_CHOICES.map((seconds) => (
              <option key={seconds} value={seconds}>
                {seconds === 0 ? t('programmer.fadeNone') : `${seconds} s`}
              </option>
            ))}
          </select>
        </label>
        <Button
          size="touch"
          variant="danger"
          className={styles.clear}
          disabled={!canEdit || !hasProgrammed}
          title={t('live.clearHint')}
          onClick={clear}
        >
          {t('live.clear')}
        </Button>
        <Button
          size="touch"
          disabled={!hasProgrammed}
          title={t('live.copyHint')}
          onClick={() => clipboard.copyAllLive()}
        >
          {t('live.copy')}
        </Button>
      </div>
      {blind ? (
        <div className={styles.blind} role="status">
          {t('live.blind')}
        </div>
      ) : null}
      <CueContents
        look={look}
        effects={buffer?.effects ?? []}
        presets={presetById}
        label={t('live.table')}
        emptyText={t('live.empty')}
      />
    </div>
  );
}
