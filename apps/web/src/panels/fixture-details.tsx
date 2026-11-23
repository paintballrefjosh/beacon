import { attributeCategory, channelByteWidth, fixtureUpdate } from '@beacon/core';
import type { FixtureProfile } from '@beacon/core';
import { useQueries } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useFixtures, usePatchMap, useProfiles } from '../api/rig.js';
import { rdmKeys, useRdmLines } from '../api/rdm.js';
import { rdmDevicesSchema } from '../api/rdm-contract.js';
import type { RdmDevice } from '../api/rdm-contract.js';
import { useCan, useClient } from '../api/session.js';
import { useRigRun } from '../api/use-rig-run.js';
import { describeError } from '../lib/command-errors.js';
import { parseField } from '../lib/inspector.js';
import { buildRows, formatAddress } from '../lib/patch-rows.js';
import type { PatchRow } from '../lib/patch-rows.js';
import { rangeText } from '../lib/patch-universe.js';
import { errorMessage } from '../lib/errors.js';
import { fixtureSelection, useFixtureSelection } from '../state/selection.js';
import { Button } from '../ui/button.js';
import { InfoIcon } from '../ui/icons.js';
import controls from '../ui/controls.module.css';
import panel from '../ui/panel.module.css';
import { CommitField } from './commit-field.js';
import { FixtureEditDialog } from './fixture-edit-dialog.js';
import { definePanel } from './panel-definition.js';
import { usePatchEdits } from './use-patch-edits.js';
import styles from './fixture-details.module.css';

const MIXED = '—';

/** `1.001` for the channel at `offset` of a fixture patched at `universe.address`. */
function channelAddress(row: PatchRow, offset: number): string {
  return row.universe === null || row.address === null
    ? MIXED
    : formatAddress(row.universe, row.address + offset);
}

/** The RDM device that is matched to a fixture, from any line, once discovery has found it. */
function useRdmDevice(fixtureId: string | null): RdmDevice | undefined {
  const client = useClient();
  const lines = useRdmLines();
  const queries = useQueries({
    queries: (fixtureId === null ? [] : (lines.data ?? [])).map((line) => ({
      queryKey: rdmKeys.devices(line.id),
      queryFn: () =>
        client.request('GET', `/rdm/lines/${encodeURIComponent(line.id)}/devices`, {
          schema: rdmDevicesSchema,
        }),
      retry: false,
    })),
  });
  if (fixtureId === null) return undefined;
  for (const query of queries) {
    const hit = query.data?.find((device) => device.fixtureId === fixtureId);
    if (hit) return hit;
  }
  return undefined;
}

function ChannelTable({ row, profile }: { row: PatchRow; profile: FixtureProfile | undefined }) {
  const { t } = useTranslation();
  const mode = profile?.modes.find((m) => m.id === row.modeId);
  if (!mode) return <p className={panel.muted}>{t('fixtureDetails.noChannels')}</p>;
  const channels = [...mode.channels].sort((a, b) => a.offset - b.offset);
  return (
    <div className={styles.tableWrap}>
      <table className={panel.table} data-testid="fixture-channels">
        <thead>
          <tr>
            <th scope="col">{t('fixtureDetails.offset')}</th>
            <th scope="col">{t('fixtureDetails.absolute')}</th>
            <th scope="col">{t('fixtureDetails.attribute')}</th>
            <th scope="col">{t('fixtureDetails.category')}</th>
          </tr>
        </thead>
        <tbody>
          {channels.map((channel) => {
            const width = channelByteWidth(channel);
            return (
              <tr key={channel.offset}>
                <td className={styles.mono}>{channel.offset + 1}</td>
                <td className={styles.mono}>
                  {channelAddress(row, channel.offset)}
                  {width > 1
                    ? `–${String(row.address === null ? '' : row.address + channel.offset + width - 1).padStart(3, '0')}`
                    : ''}
                </td>
                <td>
                  {channel.attribute}
                  {channel.name && channel.name !== channel.attribute ? (
                    <span className={panel.muted}> · {channel.name}</span>
                  ) : null}
                </td>
                <td>{t(`fixtureDetails.categories.${attributeCategory(channel.attribute)}`)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function RdmInfo({ device }: { device: RdmDevice }) {
  const { t } = useTranslation();
  const facts: [string, string][] = [
    [t('fixtureDetails.rdmUid'), device.uid],
    [
      t('fixtureDetails.rdmDevice'),
      [device.manufacturer, device.model].filter(Boolean).join(' ') || MIXED,
    ],
    [t('fixtureDetails.rdmStart'), String(device.startAddress)],
    [
      t('fixtureDetails.rdmPersonality'),
      t('fixtureDetails.rdmPersonalityValue', {
        current: device.personality.current,
        count: device.personality.count,
      }),
    ],
  ];
  if (device.softwareVersion) facts.push([t('fixtureDetails.rdmSoftware'), device.softwareVersion]);
  if (device.lampHours !== undefined) {
    facts.push([t('fixtureDetails.rdmLampHours'), String(device.lampHours)]);
  }
  return (
    <dl className={styles.facts} data-testid="fixture-rdm">
      {facts.map(([label, value]) => (
        <div key={label} className={styles.fact}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * Fixture Details: everything about the selected fixture (profile, mode, where it is patched, its
 * channels, tags, position, RDM). An Admin edits name, number, mode, address and tags in place.
 * With several fixtures selected it summarises them and offers the bulk fields.
 */
function FixtureDetailsPanel() {
  const { t } = useTranslation();
  const canEdit = useCan()('patch.edit');
  const run = useRigRun();
  const fixtures = useFixtures();
  const profiles = useProfiles();
  const patchMap = usePatchMap();
  const selection = useFixtureSelection();
  const { edit } = usePatchEdits();
  const [editId, setEditId] = useState<string | null>(null);
  const [modeError, setModeError] = useState<string | null>(null);

  const { patched, unpatched } = useMemo(
    () => buildRows(fixtures.data ?? [], profiles.data ?? [], patchMap.data?.conflicts ?? []),
    [fixtures.data, profiles.data, patchMap.data],
  );
  const rowById = useMemo(
    () => new Map([...patched, ...unpatched].map((row) => [row.id, row])),
    [patched, unpatched],
  );
  const selected = useMemo(
    () => selection.flatMap((id) => rowById.get(id) ?? []),
    [selection, rowById],
  );
  const profilesById = useMemo(
    () => new Map((profiles.data ?? []).map((p) => [p.id as string, p])),
    [profiles.data],
  );
  const only = selected.length === 1 ? selected[0] : undefined;
  const fixture = only ? fixtures.data?.find((f) => f.id === only.id) : undefined;
  const rdm = useRdmDevice(only?.id ?? null);

  if (fixtures.isError || profiles.isError) {
    return (
      <div className={panel.root}>
        <p className={panel.empty} role="alert">
          {errorMessage(t, fixtures.error ?? profiles.error)}
        </p>
      </div>
    );
  }
  if (!fixtures.data || !profiles.data) {
    return (
      <div className={panel.root}>
        <p className={panel.muted}>{t('common.loading')}</p>
      </div>
    );
  }
  if (selected.length === 0) {
    return (
      <div className={panel.root}>
        <div className={panel.empty} data-testid="fixture-details-empty">
          <InfoIcon size={28} />
          <p>{t('fixtureDetails.empty')}</p>
        </div>
      </div>
    );
  }

  const disabled = !canEdit;
  const all = fixtures.data;

  /** Run a `fixture.update` for fixtures; resolves to an error text for the field, or `null`. */
  const update = async (
    ids: readonly string[],
    changes: Record<string, unknown>,
  ): Promise<string | null> => {
    try {
      await run(fixtureUpdate, {
        updates: ids.map((id) => ({ id, ...changes })),
      });
      return null;
    } catch (error) {
      const described = describeError(t, error);
      return [described.message, ...described.details].join(' ');
    }
  };

  const commitTags = (ids: readonly string[]) => async (text: string) => {
    const parsed = parseField('tags', text, {
      all,
      selected: all.filter((f) => ids.includes(f.id)),
    });
    if (!parsed.ok) return t(parsed.error.key, parsed.error.params ?? {});
    return update(ids, { tags: parsed.value });
  };

  // ---- several fixtures -------------------------------------------------------------------

  if (!only || !fixture) {
    const profileIds = [...new Set(selected.map((r) => r.profileId))];
    const universes = [
      ...new Set(selected.flatMap((r) => (r.universe === null ? [] : [r.universe]))),
    ];
    const unpatchedCount = selected.filter((r) => r.universe === null).length;
    const sameProfile =
      profileIds.length === 1 ? profilesById.get(profileIds[0] as string) : undefined;
    const sameMode =
      new Set(selected.map((r) => r.modeId)).size === 1 ? selected[0]?.modeId : undefined;
    const tags = selected.map((r) => r.tags);
    const sameTags = tags.every((list) => list.join('\u0000') === (tags[0] ?? []).join('\u0000'));
    const footprintTotal = selected.reduce((sum, r) => sum + r.footprint, 0);
    return (
      <div className={panel.root} data-testid="fixture-details-multi">
        <header className={styles.header}>
          <h2 className={styles.title}>
            {t('fixtureDetails.multiTitle', { count: selected.length })}
          </h2>
          <Button variant="ghost" onClick={() => fixtureSelection.clear()}>
            {t('fixtureDetails.clear')}
          </Button>
        </header>
        <section className={panel.section} aria-label={t('fixtureDetails.summary')}>
          <h3 className={panel.sectionTitle}>{t('fixtureDetails.summary')}</h3>
          <dl className={styles.facts}>
            <div className={styles.fact}>
              <dt>{t('fixtureDetails.profiles')}</dt>
              <dd>
                {profileIds
                  .map((id) => {
                    const p = profilesById.get(id);
                    const n = selected.filter((r) => r.profileId === id).length;
                    return `${p ? `${p.manufacturer} ${p.model}` : t('inspector.unknownProfile')} × ${n}`;
                  })
                  .join(', ')}
              </dd>
            </div>
            <div className={styles.fact}>
              <dt>{t('fixtureDetails.universes')}</dt>
              <dd>
                {universes.length > 0 ? universes.join(', ') : MIXED}
                {unpatchedCount > 0
                  ? ` · ${t('fixtureDetails.notPatchedCount', { count: unpatchedCount })}`
                  : ''}
              </dd>
            </div>
            <div className={styles.fact}>
              <dt>{t('fixtureDetails.footprint')}</dt>
              <dd>{t('fixtureDetails.channelsTotal', { count: footprintTotal })}</dd>
            </div>
          </dl>
          <ul className={styles.chips} aria-label={t('fixtureDetails.selectedList')}>
            {selected.map((row) => (
              <li key={row.id}>
                <button
                  type="button"
                  className={styles.chip}
                  onClick={() => fixtureSelection.set([row.id])}
                >
                  <span className={styles.mono}>{row.number}</span> {row.name}
                </button>
              </li>
            ))}
          </ul>
        </section>
        <section className={panel.section} aria-label={t('fixtureDetails.bulk')}>
          <h3 className={panel.sectionTitle}>{t('fixtureDetails.bulk')}</h3>
          <CommitField
            label={t('inspector.tags')}
            value={sameTags ? (tags[0] ?? []).join(', ') : ''}
            mixed={!sameTags}
            disabled={disabled}
            onCommit={commitTags(selected.map((r) => r.id))}
          />
          {sameProfile && sameProfile.modes.length > 1 ? (
            <div className={controls.field}>
              <label className={controls.label} htmlFor="fixture-details-bulk-mode">
                {t('patchEdit.mode')}
              </label>
              <select
                id="fixture-details-bulk-mode"
                className={controls.select}
                disabled={disabled}
                value={sameMode ?? ''}
                onChange={(event) => {
                  if (!event.target.value) return;
                  void update(
                    selected.map((r) => r.id),
                    { modeId: event.target.value },
                  ).then(setModeError);
                }}
              >
                {sameMode === undefined ? <option value="">{MIXED}</option> : null}
                {sameProfile.modes.map((m) => (
                  <option key={m.id} value={m.id}>
                    {t('patchEdit.modeOption', { name: m.name, count: m.footprint })}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          {modeError ? (
            <p className={controls.error} role="alert">
              {modeError}
            </p>
          ) : null}
          {disabled ? <p className={panel.muted}>{t('fixtureDetails.readOnly')}</p> : null}
        </section>
      </div>
    );
  }

  // ---- one fixture ------------------------------------------------------------------------

  const profile = profilesById.get(only.profileId);
  const modes =
    profile?.modes.map((m) => ({ id: m.id, name: m.name, footprint: m.footprint })) ?? [];
  const placed =
    fixture.position.x !== 0 ||
    fixture.position.y !== 0 ||
    fixture.position.z !== 0 ||
    fixture.rotation.x !== 0 ||
    fixture.rotation.y !== 0 ||
    fixture.rotation.z !== 0;
  const fmt = (n: number) => String(Math.round(n * 1000) / 1000);
  const addressText =
    only.universe === null || only.address === null
      ? ''
      : formatAddress(only.universe, only.address);

  return (
    <div className={panel.root} data-testid="fixture-details">
      <header className={styles.header}>
        <h2 className={styles.title}>
          <span className={styles.mono}>{only.number}</span> {only.name}
        </h2>
        {canEdit ? (
          <Button data-testid="fixture-details-edit" onClick={() => setEditId(only.id)}>
            {t('fixtureDetails.editDialog')}
          </Button>
        ) : (
          <span className={styles.readonly}>{t('inspector.readOnly')}</span>
        )}
      </header>

      <section className={panel.section} aria-label={t('inspector.identity')}>
        <h3 className={panel.sectionTitle}>{t('inspector.identity')}</h3>
        <div className={styles.grid2}>
          <CommitField
            label={t('inspector.name')}
            value={only.name}
            mixed={false}
            disabled={disabled}
            onCommit={async (text) => {
              const result = await edit(only, 'name', text, false);
              return result.ok ? null : result.message;
            }}
          />
          <CommitField
            label={t('inspector.number')}
            value={String(only.number)}
            mixed={false}
            disabled={disabled}
            type="number"
            onCommit={async (text) => {
              const result = await edit(only, 'number', text, false);
              return result.ok ? null : result.message;
            }}
          />
        </div>
        <CommitField
          label={t('inspector.tags')}
          value={only.tags.join(', ')}
          mixed={false}
          disabled={disabled}
          onCommit={commitTags([only.id])}
        />
      </section>

      <section className={panel.section} aria-label={t('fixtureDetails.type')}>
        <h3 className={panel.sectionTitle}>{t('fixtureDetails.type')}</h3>
        <dl className={styles.facts}>
          <div className={styles.fact}>
            <dt>{t('inspector.profile')}</dt>
            <dd data-testid="fixture-profile">
              {profile ? `${profile.manufacturer} ${profile.model}` : t('inspector.unknownProfile')}
            </dd>
          </div>
        </dl>
        <div className={controls.field}>
          <label className={controls.label} htmlFor="fixture-details-mode">
            {t('patchEdit.mode')}
          </label>
          <select
            id="fixture-details-mode"
            className={controls.select}
            disabled={disabled || modes.length < 2}
            value={only.modeId}
            onChange={(event) => {
              void update([only.id], { modeId: event.target.value }).then(setModeError);
            }}
          >
            {modes.length === 0 ? <option value={only.modeId}>{only.modeName}</option> : null}
            {modes.map((m) => (
              <option key={m.id} value={m.id}>
                {t('patchEdit.modeOption', { name: m.name, count: m.footprint })}
              </option>
            ))}
          </select>
          {modeError ? (
            <span className={controls.error} role="alert">
              {modeError}
            </span>
          ) : null}
        </div>
      </section>

      <section className={panel.section} aria-label={t('inspector.patch')}>
        <h3 className={panel.sectionTitle}>{t('inspector.patch')}</h3>
        <CommitField
          label={t('fixtureDetails.address')}
          value={addressText}
          mixed={false}
          disabled={disabled}
          onCommit={async (text) => {
            const result = await edit(only, 'address', text, false);
            return result.ok ? null : [result.message, ...result.details].join(' ');
          }}
        />
        <p className={styles.hint}>{t('fixtureDetails.addressHint')}</p>
        <dl className={styles.facts}>
          <div className={styles.fact}>
            <dt>{t('fixtureDetails.range')}</dt>
            <dd data-testid="fixture-range">
              {only.universe !== null && only.address !== null
                ? rangeText(
                    only.universe,
                    only.address,
                    only.address + Math.max(1, only.footprint) - 1,
                  )
                : t('inspector.unpatched')}
            </dd>
          </div>
          <div className={styles.fact}>
            <dt>{t('fixtureDetails.footprint')}</dt>
            <dd>{t('fixtureDetails.channelsTotal', { count: only.footprint })}</dd>
          </div>
        </dl>
        {only.overflow ? (
          <p className={styles.warn} role="status">
            {t('patch.overflow', { end: only.endAddress ?? 0 })}
          </p>
        ) : null}
        {only.conflictsWith.length > 0 ? (
          <p className={styles.warn} role="status">
            {t('patch.overlapsWith', {
              list: only.conflictsWith.map((c) => `${c.number} ${c.name}`).join(', '),
            })}
          </p>
        ) : null}
      </section>

      <section className={panel.section} aria-label={t('fixtureDetails.channels')}>
        <h3 className={panel.sectionTitle}>{t('fixtureDetails.channels')}</h3>
        <ChannelTable row={only} profile={profile} />
      </section>

      <section className={panel.section} aria-label={t('inspector.position')}>
        <h3 className={panel.sectionTitle}>{t('inspector.position')}</h3>
        {placed ? (
          <dl className={styles.facts} data-testid="fixture-position">
            <div className={styles.fact}>
              <dt>{t('fixtureDetails.positionM')}</dt>
              <dd className={styles.mono}>
                {fmt(fixture.position.x)}, {fmt(fixture.position.y)}, {fmt(fixture.position.z)}
              </dd>
            </div>
            <div className={styles.fact}>
              <dt>{t('fixtureDetails.rotationDeg')}</dt>
              <dd className={styles.mono}>
                {fmt(fixture.rotation.x)}, {fmt(fixture.rotation.y)}, {fmt(fixture.rotation.z)}
              </dd>
            </div>
          </dl>
        ) : (
          <p className={panel.muted}>{t('fixtureDetails.notPlaced')}</p>
        )}
      </section>

      {rdm ? (
        <section className={panel.section} aria-label={t('fixtureDetails.rdm')}>
          <h3 className={panel.sectionTitle}>{t('fixtureDetails.rdm')}</h3>
          <RdmInfo device={rdm} />
        </section>
      ) : null}

      {canEdit ? (
        <FixtureEditDialog
          open={editId !== null}
          onOpenChange={(open) => !open && setEditId(null)}
          row={editId === only.id ? only : null}
          modes={modes}
          run={run}
        />
      ) : null}
    </div>
  );
}

export const fixtureDetailsPanel = definePanel({
  id: 'fixtureDetails',
  titleKey: 'fixtureDetails.panelTitle',
  descriptionKey: 'fixtureDetails.panelDescription',
  icon: InfoIcon,
  component: FixtureDetailsPanel,
  permission: 'show.view',
  singleton: true,
});
