import {
  resolveGroupFixtures,
  programmerClear,
  programmerHighlight,
  programmerSetMode,
  selectionClear,
  selectionSet,
} from '@beacon/core';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLiveCommand } from '../api/live-command.js';
import { useProgrammer } from '../api/programmer.js';
import { useGroups } from '../api/program.js';
import { profileMap, useFixtures, useProfiles } from '../api/rig-queries.js';
import { useCan } from '../api/session.js';
import { deriveLayout } from '../lib/programmer-model.js';
import { useOptimisticValue } from '../lib/use-live-value.js';
import { Button } from '../ui/button.js';
import { FixturePicker } from './fixture-picker.js';
import { BeamControl, ColorControl, IntensityControl, PositionControl } from './focus-controls.js';
import { BulbIcon, FlashIcon } from './remote-icons.js';
import {
  FLASH_MS,
  fixturePool,
  remoteControls,
  selectionLabel,
  stepFixture,
} from './remote-model.js';
import styles from './remote.module.css';

const NO_SELECTION: readonly string[] = [];

export interface FocusTabProps {
  /** The live connection is up (controls are off while it is not). */
  connected: boolean;
}

/**
 * The focus remote: pick a fixture, highlight it, and set intensity, color, position, zoom and
 * focus on the user's own programmer (live: focusing a light needs it on the output). Every
 * command acts on the server-side selection, so there is nothing to keep in step.
 */
export function FocusTab({ connected }: FocusTabProps) {
  const { t } = useTranslation();
  const can = useCan();
  const run = useLiveCommand();
  const buffer = useProgrammer();
  const fixtures = useFixtures().data;
  const groups = useGroups().data;
  const profiles = useProfiles().data;
  const [poolGroup, setPoolGroup] = useState<string | null>(null);

  const allFixtures = useMemo(() => fixtures ?? [], [fixtures]);
  const allGroups = useMemo(() => groups ?? [], [groups]);
  const [selection, setSelection] = useOptimisticValue<readonly string[]>(
    buffer?.selection ?? NO_SELECTION,
  );
  const [highlight, setHighlight] = useOptimisticValue<boolean>(buffer?.highlight ?? false);
  const blind = buffer?.mode === 'blind';

  const pool = useMemo(
    () => fixturePool(allFixtures, allGroups, poolGroup),
    [allFixtures, allGroups, poolGroup],
  );
  const label = useMemo(
    () => selectionLabel(selection, allFixtures, allGroups),
    [selection, allFixtures, allGroups],
  );
  const layout = useMemo(
    () =>
      deriveLayout(
        selection,
        new Map(allFixtures.map((fixture) => [fixture.id as string, fixture])),
        profileMap(profiles),
      ),
    [selection, allFixtures, profiles],
  );
  const controls = useMemo(() => remoteControls(layout), [layout]);

  const idle = !connected || selection.length === 0;

  // ---- selection ---------------------------------------------------------------------------

  const select = (ids: string[]) => {
    setSelection(ids);
    void run(selectionSet, { fixtureIds: ids });
  };
  const step = (direction: 'next' | 'prev') => {
    const fixture = stepFixture(pool, selection, direction);
    if (fixture) select([fixture.id]);
  };
  const chooseGroup = (groupId: string | null) => {
    setPoolGroup(groupId);
    const members = fixturePool(allFixtures, allGroups, groupId);
    const first = members[0];
    // Keep the fixture on screen when it is in the group, else start at the group's first.
    if (first && !(selection.length === 1 && members.some((f) => f.id === selection[0]))) {
      select([first.id]);
    }
  };
  const selectWholeGroup = (groupId: string) => {
    const group = allGroups.find((g) => g.id === groupId);
    if (!group) return;
    setSelection(resolveGroupFixtures(group.id, allGroups));
    void run(selectionSet, { groupIds: [groupId] });
  };

  // ---- highlight and flash -----------------------------------------------------------------

  const [flashing, setFlashing] = useState(false);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const runRef = useRef(run);
  runRef.current = run;
  const flashingRef = useRef(false);
  const stopFlash = () => {
    clearTimeout(flashTimer.current);
    flashTimer.current = undefined;
    if (flashingRef.current) {
      flashingRef.current = false;
      setFlashing(false);
      setHighlight(false);
      void runRef.current(programmerHighlight, { on: false });
    }
  };
  const stopFlashRef = useRef(stopFlash);
  stopFlashRef.current = stopFlash;
  useEffect(() => () => stopFlashRef.current(), []);

  const toggleHighlight = () => {
    const next = !highlight;
    clearTimeout(flashTimer.current);
    flashingRef.current = false;
    setFlashing(false);
    setHighlight(next);
    void run(programmerHighlight, { on: next });
  };
  /** Identify: highlight for a moment, then back to where it was. */
  const flash = () => {
    if (highlight && !flashingRef.current) return;
    clearTimeout(flashTimer.current);
    flashingRef.current = true;
    setFlashing(true);
    setHighlight(true);
    void run(programmerHighlight, { on: true });
    flashTimer.current = setTimeout(stopFlash, FLASH_MS);
  };

  // ---- clear and release -------------------------------------------------------------------

  /** Clear the programmed values; highlight stays so the light can still be seen. */
  const clear = async () => {
    await run(programmerClear, {});
    if (highlight) await run(programmerHighlight, { on: true });
  };
  /** Give the fixtures back to the show: clear everything and drop the selection. */
  const release = async () => {
    setSelection([]);
    setHighlight(false);
    await run(programmerClear, {});
    await run(selectionClear, {});
  };

  const goLive = () => void run(programmerSetMode, { mode: 'live' });

  const shared = { values: buffer?.values, ids: selection, run, disabled: idle };

  return (
    <div className={styles.focus}>
      {blind ? (
        <div className={styles.banner} data-tone="warn" role="status" data-testid="remote-blind">
          <div>
            <strong>{t('remote.blind.title')}</strong>
            <span>{t('remote.blind.body')}</span>
          </div>
          {can('programmer.live') ? (
            <Button variant="primary" className={styles.big} onClick={goLive}>
              {t('remote.blind.goLive')}
            </Button>
          ) : (
            <span>{t('remote.blind.noLive')}</span>
          )}
        </div>
      ) : null}

      <div className={styles.column}>
        <FixturePicker
          fixtures={allFixtures}
          groups={allGroups}
          label={label}
          groupId={poolGroup}
          disabled={!connected}
          onSelect={(id) => select([id])}
          onStep={step}
          onGroup={chooseGroup}
          onSelectGroup={selectWholeGroup}
        />
        <div className={styles.buttonRow}>
          <Button
            className={`${styles.big} ${styles.highlight}`}
            disabled={idle}
            aria-pressed={highlight && !flashing}
            onClick={toggleHighlight}
          >
            <BulbIcon size={24} />
            {t('remote.highlight')}
          </Button>
          <Button className={styles.big} disabled={idle} aria-pressed={flashing} onClick={flash}>
            <FlashIcon size={24} />
            {t('remote.flash')}
          </Button>
        </div>
        <div className={styles.buttonRow}>
          <Button className={styles.big} disabled={idle} onClick={() => void clear()}>
            {t('remote.clear')}
          </Button>
          <Button
            variant="danger"
            className={styles.big}
            disabled={idle}
            onClick={() => void release()}
          >
            {t('remote.release')}
          </Button>
        </div>
      </div>

      <div className={styles.column}>
        {selection.length === 0 ? <p className={styles.hint}>{t('remote.pickFirst')}</p> : null}
        {controls.intensity ? <IntensityControl {...shared} /> : null}
        {controls.color || controls.wheel ? <ColorControl {...shared} controls={controls} /> : null}
        {controls.position ? <PositionControl {...shared} /> : null}
        {controls.zoom ? (
          <BeamControl {...shared} attribute={controls.zoom} title={t('remote.zoom')} />
        ) : null}
        {controls.focus ? (
          <BeamControl {...shared} attribute={controls.focus} title={t('remote.focus')} />
        ) : null}
      </div>
    </div>
  );
}
