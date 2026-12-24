import {
  programmerApplyPreset,
  programmerClear,
  resolveGroupFixtures,
  selectionSet,
} from '@beacon/core';
import type { Preset } from '@beacon/core';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePresetMarks } from '../api/limits.js';
import { useLiveCommand } from '../api/live-command.js';
import { usePresetSource } from '../api/preset-links.js';
import { useGroups, usePresetCategories, usePresets } from '../api/program.js';
import { useProgrammer } from '../api/programmer.js';
import { useFixtures, useProfiles } from '../api/rig-queries.js';
import { assignmentsOf } from '../api/selection-assignments.js';
import { FALLBACK_CATEGORIES } from '../lib/preset-categories.js';
import { presetFits, presetPreview, splitSwatchBackground } from '../lib/preset-preview.js';
import type { PresetPreview } from '../lib/preset-preview.js';
import { useOptimisticValue } from '../lib/use-live-value.js';
import { PresetPreviewView } from '../panels/preset-preview.js';
import { useFavoritePresets } from '../state/favorite-presets.js';
import { Button } from '../ui/button.js';
import { ApprovedMark, LimitMark } from '../ui/limit-mark.js';
import {
  FAVORITES_TAB,
  byNumber,
  favoritesOf,
  presetTabs,
  sameFixtures,
  selectionLabel,
} from './remote-model.js';
import styles from './remote.module.css';

const NO_SELECTION: readonly string[] = [];

export interface PresetsTabProps {
  /** The live connection is up (the buttons are off while it is not). */
  connected: boolean;
  /** The category last chosen; the shell keeps it while other tabs are open. */
  category: string | null;
  onCategory: (id: string) => void;
}

/**
 * Presets as big buttons: pick lights (a group, all of them, or what the Focus tab selected), then
 * tap a preset to put it on them in Live. The rules are the Presets panel's: a preset with nothing
 * for the selected lights is dimmed, one they use is marked. Favorites come first; they are chosen
 * in a mode of their own, where a tap adds or removes a star and nothing reaches the lights.
 */
export function PresetsTab({ connected, category, onCategory }: PresetsTabProps) {
  const { t } = useTranslation();
  const run = useLiveCommand();
  const buffer = useProgrammer();
  const fixtures = useFixtures().data;
  const profiles = useProfiles().data;
  const groupsData = useGroups().data;
  const presets = usePresets();
  const marks = usePresetMarks(presets.data);
  const categories = usePresetCategories().data ?? FALLBACK_CATEGORIES;
  const presetSource = usePresetSource();
  const [chosen, setSelection] = useOptimisticValue<readonly string[]>(
    buffer?.selection ?? NO_SELECTION,
  );

  const allFixtures = useMemo(() => byNumber(fixtures ?? []), [fixtures]);
  const allIds = useMemo(() => allFixtures.map((fixture) => fixture.id as string), [allFixtures]);
  const groups = useMemo(() => groupsData ?? [], [groupsData]);
  const fixtureById = useMemo(
    () => new Map(allFixtures.map((fixture) => [fixture.id as string, fixture])),
    [allFixtures],
  );
  const selection = useMemo(
    () => chosen.filter((id) => fixtureById.has(id)),
    [chosen, fixtureById],
  );
  const label = selectionLabel(selection, allFixtures, groups);

  const previews = useMemo(() => {
    const profileById = new Map((profiles ?? []).map((p) => [p.id as string, p]));
    return new Map(
      (presets.data ?? []).map((p) => [p.id as string, presetPreview(p, fixtureById, profileById)]),
    );
  }, [presets.data, fixtureById, profiles]);
  const used = useMemo(
    () =>
      assignmentsOf({
        selection,
        values: buffer?.values,
        effects: [],
        groups: [],
        presets: presetSource,
      }).presetIds,
    [selection, buffer?.values, presetSource],
  );

  const { favorites, toggle } = useFavoritePresets();
  const [choosing, setChoosing] = useState(false);
  const starred = useMemo(() => new Set(favorites), [favorites]);
  const tabs = useMemo(() => {
    const all = presets.data ?? [];
    const mine = favoritesOf(all, favorites);
    return [
      ...(mine.length > 0
        ? [{ id: FAVORITES_TAB, name: t('remote.presets.favorites'), presets: mine }]
        : []),
      ...presetTabs(all, categories, t('presets.uncategorized')),
    ];
  }, [presets.data, favorites, categories, t]);
  const current = tabs.find((tab) => tab.id === category) ?? tabs[0];

  const selectAll = () => {
    setSelection(allIds);
    void run(selectionSet, { fixtureIds: allIds });
  };
  const selectGroup = (groupId: string) => {
    const group = groups.find((g) => g.id === groupId);
    if (!group) return;
    setSelection(resolveGroupFixtures(group.id, groups));
    void run(selectionSet, { groupIds: [groupId] });
  };
  const apply = (preset: Preset) =>
    void run(programmerApplyPreset, { presetId: preset.id, fixtureIds: [...selection] });

  const holds =
    (buffer?.effects.length ?? 0) > 0 ||
    Object.values(buffer?.values ?? {}).some((own) => Object.keys(own).length > 0);

  return (
    <div className={styles.presets}>
      <section className={styles.card} aria-label={t('remote.presets.lights')}>
        <div className={styles.presetTarget}>
          <div aria-live="polite" data-testid="remote-preset-target">
            <span className={styles.targetCaption}>{t('remote.presets.applyTo')}</span>
            <span className={styles.targetName}>
              {label.kind === 'none'
                ? t('remote.picker.none')
                : label.kind === 'one'
                  ? `${label.fixture.number} ${label.fixture.name}`
                  : label.group
                    ? label.group.name
                    : sameFixtures(selection, allIds)
                      ? t('remote.presets.allLights')
                      : t('remote.picker.manySelected', { count: label.count })}
            </span>
          </div>
          <Button
            className={styles.big}
            disabled={!connected || !holds}
            onClick={() => void run(programmerClear, {})}
          >
            {t('remote.clear')}
          </Button>
        </div>
        <div className={styles.chips} role="group" aria-label={t('remote.picker.groups')}>
          <button
            type="button"
            className={styles.chip}
            aria-pressed={sameFixtures(selection, allIds)}
            disabled={!connected || allIds.length === 0}
            onClick={selectAll}
          >
            {t('remote.picker.allFixtures')}
          </button>
          {groups.map((group) => {
            const members = resolveGroupFixtures(group.id, groups);
            return (
              <button
                key={group.id}
                type="button"
                className={styles.chip}
                aria-pressed={sameFixtures(selection, members)}
                disabled={!connected || members.length === 0}
                onClick={() => selectGroup(group.id)}
              >
                {group.color ? (
                  <span
                    className={styles.chipDot}
                    style={{ background: group.color }}
                    aria-hidden="true"
                  />
                ) : null}
                {group.name}
              </button>
            );
          })}
        </div>
      </section>

      {tabs.length > 1 ? (
        <div className={styles.chips} role="group" aria-label={t('presets.categories')}>
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={styles.chip}
              aria-pressed={tab.id === current?.id}
              onClick={() => onCategory(tab.id)}
            >
              {tab.id === FAVORITES_TAB ? <span aria-hidden="true">★</span> : null}
              {tab.name}
            </button>
          ))}
        </div>
      ) : null}

      {presets.isError ? (
        <p className={styles.error} role="alert">
          {t('errors.loadFailed')}
        </p>
      ) : presets.isPending ? (
        <p className={styles.hint}>{t('common.loading')}</p>
      ) : !current ? (
        <p className={styles.hint}>{t('remote.presets.empty')}</p>
      ) : (
        <>
          {choosing ? (
            <p className={styles.hint} role="status">
              {t('remote.presets.chooseHint')}
            </p>
          ) : selection.length === 0 ? (
            <p className={styles.hint}>{t('remote.presets.pickFirst')}</p>
          ) : null}
          <div className={styles.presetGrid} role="group" aria-label={current.name}>
            {current.presets.map((preset) => (
              <PresetButton
                key={preset.id}
                preset={preset}
                preview={previews.get(preset.id)}
                used={used.has(preset.id)}
                mark={marks.get(preset.id)}
                starred={choosing ? starred.has(preset.id) : undefined}
                disabled={
                  !choosing &&
                  (!connected ||
                    selection.length === 0 ||
                    !presetFits(preset, selection, fixtureById))
                }
                onTap={() => (choosing ? toggle(preset.id) : apply(preset))}
              />
            ))}
          </div>
          <Button
            className={styles.big}
            aria-pressed={choosing}
            onClick={() => {
              // The category on show stays, also when the first star adds a tab before it.
              onCategory(current.id);
              setChoosing(!choosing);
            }}
          >
            {t(choosing ? 'remote.presets.chooseDone' : 'remote.presets.choose')}
          </Button>
        </>
      )}
    </div>
  );
}

function PresetButton(props: {
  preset: Preset;
  preview: PresetPreview | undefined;
  used: boolean;
  /** The limits that would hold some of it back. */
  mark: string | undefined;
  /** While favorites are chosen: whether this is one. */
  starred: boolean | undefined;
  disabled: boolean;
  onTap: () => void;
}) {
  const { preset, preview, starred } = props;
  const used = props.used && starred === undefined;
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className={styles.preset}
      aria-label={used ? t('remote.presets.inUse', { name: preset.name }) : preset.name}
      aria-pressed={starred}
      data-used={used ? 'true' : undefined}
      disabled={props.disabled}
      onClick={props.onTap}
    >
      {preview && preview.colors.length > 0 ? (
        <span
          className={styles.presetColor}
          style={{ background: splitSwatchBackground(preview.colors) }}
          aria-hidden="true"
        />
      ) : null}
      <span className={styles.presetName}>{preset.name}</span>
      {props.mark ? (
        <LimitMark label={t('limits.mark.preset', { rules: props.mark })} />
      ) : preset.approved ? (
        <ApprovedMark by={preset.approved.by} />
      ) : null}
      {used ? (
        <span className={styles.presetCheck} aria-hidden="true">
          ✓
        </span>
      ) : null}
      {starred !== undefined ? (
        <span className={styles.presetStar} data-on={starred} aria-hidden="true">
          {starred ? '★' : '☆'}
        </span>
      ) : null}
      {/* The band above already shows the colors. */}
      {preview ? <PresetPreviewView preview={{ ...preview, colors: [] }} /> : null}
    </button>
  );
}
