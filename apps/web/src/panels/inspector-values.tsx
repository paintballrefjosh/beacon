import type { Preset } from '@beacon/core';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditTarget } from '../api/edit-target.js';
import { usePresets } from '../api/program.js';
import { useFixtures, useProfiles } from '../api/rig-queries.js';
import { formatPercent } from '../lib/cue-format.js';
import { buildProgrammerLook, capabilityName } from '../lib/cue-look.js';
import { Button } from '../ui/button.js';
import { CloseIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { ValueChip } from './cue-contents.js';
import styles from './fixture-inspector.module.css';

/**
 * What the edit target holds for the selected fixtures (the programmer's values, or the values
 * of the cue being edited), one row per value. With a cue as the target each row has a button
 * that takes the value out of the cue again ("release this parameter from the cue").
 */
export function InspectorValues({ selection }: { selection: readonly string[] }) {
  const { t } = useTranslation();
  const target = useEditTarget();
  const fixtures = useFixtures();
  const profiles = useProfiles();
  const presets = usePresets();
  const presetById = useMemo(
    () => new Map<string, Preset>((presets.data ?? []).map((p) => [p.id as string, p])),
    [presets.data],
  );
  const groups = useMemo(() => {
    const chosen = new Set(selection);
    const values = Object.fromEntries(
      Object.entries(target.values ?? {}).filter(([id]) => chosen.has(id)),
    );
    return buildProgrammerLook(values, fixtures.data ?? [], profiles.data ?? []);
  }, [selection, target.values, fixtures.data, profiles.data]);

  if (target.kind === 'many') return null;
  const inCue = target.kind === 'cue';
  const title = inCue ? t('editTarget.valuesCue') : t('editTarget.valuesLive');

  return (
    <section className={panel.section} aria-label={title} data-testid="inspector-values">
      <h3 className={panel.sectionTitle}>{title}</h3>
      {groups.length === 0 ? (
        <p className={styles.hint}>{t('editTarget.valuesNone')}</p>
      ) : (
        <ul className={styles.values}>
          {groups.map((group) =>
            group.rows.map((row) => (
              <li
                key={`${group.fixtureId}:${row.key}`}
                className={styles.valueRow}
                data-fixture={group.fixture?.number}
                data-attribute={row.key}
                data-state={row.state}
              >
                <span className={styles.valueFixture}>
                  {group.fixture ? `${group.fixture.number}` : '?'}
                </span>
                <span className={styles.valueName}>{row.key}</span>
                <span className={styles.valueText}>
                  {row.value.kind === 'raw' ? (
                    `${formatPercent(row.value.value)}%`
                  ) : row.value.kind === 'capability' ? (
                    (capabilityName(row.channel, row.value.id) ?? row.value.id)
                  ) : (
                    <ValueChip row={row} presets={presetById} />
                  )}
                </span>
                {inCue ? (
                  <Button
                    variant="ghost"
                    disabled={!target.editable}
                    aria-label={t('editTarget.remove', {
                      attribute: `${row.key} (${group.fixture?.number ?? ''})`,
                    })}
                    title={t('editTarget.remove', { attribute: row.key })}
                    onClick={() => target.release([row.key], [group.fixtureId])}
                  >
                    <CloseIcon size={14} />
                  </Button>
                ) : null}
              </li>
            )),
          )}
        </ul>
      )}
    </section>
  );
}
