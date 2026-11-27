import { attributeCategory, channelByteWidth, fixtureDelete, fixtureUpdate } from '@beacon/core';
import type { FixtureProfile } from '@beacon/core';
import { useQueries } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useFixtures, usePatchMap, useProfiles } from '../api/rig.js';
import { rdmKeys, useRdmLines } from '../api/rdm.js';
import { rdmDevicesSchema } from '../api/rdm-contract.js';
import type { RdmDevice } from '../api/rdm-contract.js';
import { useCan, useClient } from '../api/session.js';
import { useRigRun } from '../api/use-rig-run.js';
import { describeError } from '../lib/command-errors.js';
import { parseField } from '../lib/inspector.js';
import { buildRows, formatAddress, parseAddressInput } from '../lib/patch-rows.js';
import type { PatchRow } from '../lib/patch-rows.js';
import { rangeText } from '../lib/patch-universe.js';
import { errorMessage } from '../lib/errors.js';
import { fixtureSelection, useFixtureSelection } from '../state/selection.js';
import { unsavedGuards } from '../state/unsaved-guard.js';
import { Button } from '../ui/button.js';
import { ConfirmDialog, Modal } from '../ui/dialog.js';
import { InfoIcon } from '../ui/icons.js';
import controls from '../ui/controls.module.css';
import panel from '../ui/panel.module.css';
import { useToast } from '../ui/toast.js';
import { useFixtureMenu } from './fixture-menu.js';
import { definePanel } from './panel-definition.js';
import type { PanelProps } from './panel-definition.js';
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

// ---- staged edits -------------------------------------------------------------------------

/** The fields that can be staged. For several fixtures only `tags` and `modeId` apply. */
type DraftKey = 'name' | 'number' | 'tags' | 'modeId' | 'address';
type Draft = Partial<Record<DraftKey, string>>;
type Problems = Partial<Record<DraftKey | 'form', string>>;

const NO_DRAFT: Draft = Object.freeze({});
const idsKey = (ids: readonly string[]): string => ids.join('\u0000');
const sameIds = (a: readonly string[], b: readonly string[]): boolean => idsKey(a) === idsKey(b);

/** What the stored fixture(s) say for each field, as the text the field shows. */
function baselineOf(rows: readonly PatchRow[]): Record<DraftKey, string> {
  const first = rows[0];
  if (rows.length === 1 && first) {
    return {
      name: first.name,
      number: String(first.number),
      tags: first.tags.join(', '),
      modeId: first.modeId,
      address:
        first.universe === null || first.address === null
          ? ''
          : formatAddress(first.universe, first.address),
    };
  }
  const tags = rows.map((r) => r.tags);
  const sameTags = tags.every((list) => list.join('\u0000') === (tags[0] ?? []).join('\u0000'));
  const sameMode = new Set(rows.map((r) => r.modeId)).size === 1 ? (first?.modeId ?? '') : '';
  return {
    name: '',
    number: '',
    tags: sameTags ? (tags[0] ?? []).join(', ') : '',
    modeId: sameMode,
    address: '',
  };
}

const changedKeys = (values: Draft, base: Record<DraftKey, string>): DraftKey[] =>
  (Object.keys(values) as DraftKey[]).filter((key) => values[key] !== base[key]);

/** A text field whose value is staged: it changes the draft, and is applied by Save. */
function StagedField({
  label,
  value,
  onChange,
  error,
  disabled,
  placeholder,
  testId,
  onEnter,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  error?: string | undefined;
  disabled: boolean;
  placeholder?: string | undefined;
  testId?: string | undefined;
  onEnter: () => void;
}) {
  const id = useId();
  return (
    <div className={controls.field}>
      <label className={controls.label} htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        className={controls.input}
        type="text"
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        title={error}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        data-testid={testId}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') onEnter();
        }}
      />
      {error ? (
        <span id={`${id}-error`} className={controls.error} role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}

/**
 * Fixture Details: everything about the selected fixture (profile, mode, where it is patched, its
 * channels, tags, position, RDM). Edits are staged, not applied one field at a time: name,
 * number, mode, address and tags are changed in place, and Save applies all of them as one
 * undoable `fixture.update`; Revert puts the stored values back. With several fixtures selected
 * it summarises them and the bulk fields (tags, mode) are staged the same way.
 *
 * Navigating away with unsaved edits (another fixture selected in the grid or the plan, the panel
 * closed, another page) asks Apply / Discard / Cancel. Cancel keeps the fixture being edited: the
 * shared selection goes back to it, so every panel agrees on what is selected.
 */
function FixtureDetailsPanel(props: PanelProps) {
  const { t } = useTranslation();
  const canEdit = useCan()('patch.edit');
  const run = useRigRun();
  const toast = useToast();
  const fixtures = useFixtures();
  const profiles = useProfiles();
  const patchMap = usePatchMap();
  const selection = useFixtureSelection();
  // The right-click menu of fixtures (the chips of a multiple selection, SPEC §10.2).
  const fixtureMenu = useFixtureMenu();

  const { patched, unpatched } = useMemo(
    () => buildRows(fixtures.data ?? [], profiles.data ?? [], patchMap.data?.conflicts ?? []),
    [fixtures.data, profiles.data, patchMap.data],
  );
  const rowById = useMemo(
    () => new Map([...patched, ...unpatched].map((row) => [row.id, row])),
    [patched, unpatched],
  );
  const profilesById = useMemo(
    () => new Map((profiles.data ?? []).map((p) => [p.id as string, p])),
    [profiles.data],
  );
  const rowsOf = (ids: readonly string[]): PatchRow[] => ids.flatMap((id) => rowById.get(id) ?? []);

  // What the panel is editing (`shownIds`) follows the selection while nothing is unsaved. With
  // unsaved edits it stays on its fixtures (it is "pinned") until the user has decided.
  const [shownIds, setShownIds] = useState<readonly string[]>(() => [...selection]);
  const [draftState, setDraftState] = useState<{ key: string; values: Draft }>({
    key: idsKey(shownIds),
    values: NO_DRAFT,
  });
  const [serverProblems, setServerProblems] = useState<Problems>({});
  const [saving, setSaving] = useState(false);
  const [leaving, setLeaving] = useState<((stay: boolean) => void) | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const shownRows = rowsOf(shownIds);
  const shownBase = baselineOf(shownRows);
  const shownValues = draftState.key === idsKey(shownIds) ? draftState.values : NO_DRAFT;
  const dirty = canEdit && changedKeys(shownValues, shownBase).length > 0;

  const ids = dirty ? shownIds : selection;
  const selected = rowsOf(ids);
  const only = selected.length === 1 ? selected[0] : undefined;
  const fixture = only ? fixtures.data?.find((f) => f.id === only.id) : undefined;
  const rdm = useRdmDevice(only?.id ?? null);
  const base = baselineOf(selected);
  const values = draftState.key === idsKey(ids) ? draftState.values : NO_DRAFT;
  const valueOf = (key: DraftKey): string => values[key] ?? base[key];
  const profile = only ? profilesById.get(only.profileId) : undefined;
  const sameProfile =
    !only && selected.length > 0 && new Set(selected.map((r) => r.profileId)).size === 1
      ? profilesById.get(selected[0]?.profileId as string)
      : undefined;
  const modes = (only ? profile : sameProfile)?.modes ?? [];

  const setField = (key: DraftKey, value: string) => {
    setServerProblems((current) => {
      if (!current[key] && !current.form) return current;
      const { [key]: _gone, form: _form, ...rest } = current;
      return rest;
    });
    setDraftState((current) => ({
      key: idsKey(ids),
      values: { ...(current.key === idsKey(ids) ? current.values : NO_DRAFT), [key]: value },
    }));
  };
  const resetDraft = (nextIds: readonly string[]) => {
    setDraftState({ key: idsKey(nextIds), values: NO_DRAFT });
    setServerProblems({});
  };

  /** What is wrong with the staged values right now, before anything is sent. */
  const liveProblems = ((): Problems => {
    const problems: Problems = {};
    const changed = new Set(changedKeys(values, base));
    const all = fixtures.data ?? [];
    const context = { all, selected: all.filter((f) => ids.includes(f.id)) };
    if (changed.has('name')) {
      const parsed = parseField('name', valueOf('name'), context);
      if (!parsed.ok) problems.name = t(parsed.error.key, parsed.error.params ?? {});
    }
    if (changed.has('number')) {
      const parsed = parseField('number', valueOf('number'), context);
      if (!parsed.ok) problems.number = t(parsed.error.key, parsed.error.params ?? {});
    }
    if (changed.has('tags')) {
      const parsed = parseField('tags', valueOf('tags'), context);
      if (!parsed.ok) problems.tags = t(parsed.error.key, parsed.error.params ?? {});
    }
    if (only && (changed.has('address') || changed.has('modeId'))) {
      const parsed = parseAddressInput(valueOf('address'), only.universe);
      if (parsed.kind === 'error') {
        problems.address = t(`patch.addressError.${parsed.reason}`);
      } else if (parsed.kind === 'patch') {
        const footprint =
          modes.find((m) => m.id === valueOf('modeId'))?.footprint ?? only.footprint;
        const end = parsed.address + Math.max(1, footprint) - 1;
        if (end > 512) {
          problems.address = t('patch.overflow', { end });
        } else {
          const hits = patched.filter(
            (r) =>
              r.id !== only.id &&
              r.universe === parsed.universe &&
              r.address !== null &&
              r.address <= end &&
              r.address + Math.max(1, r.footprint) - 1 >= parsed.address,
          );
          if (hits.length > 0) {
            problems.address = t('patch.overlapsWith', {
              list: hits.map((r) => `${r.number} ${r.name}`).join(', '),
            });
          }
        }
      }
    }
    return problems;
  })();
  const problems: Problems = { ...serverProblems, ...liveProblems };
  const hasProblem = Object.values(problems).some(Boolean);

  /** Apply everything staged as one `fixture.update`. `true` when it was applied. */
  const save = async (): Promise<boolean> => {
    if (!canEdit || changedKeys(shownValues, shownBase).length === 0) return true;
    if (hasProblem || !sameIds(ids, shownIds)) return false;
    const all = fixtures.data ?? [];
    const context = { all, selected: all.filter((f) => shownIds.includes(f.id)) };
    const changes: Record<string, unknown> = {};
    for (const key of changedKeys(shownValues, shownBase)) {
      const text = shownValues[key] ?? '';
      if (key === 'modeId') {
        changes['modeId'] = text;
      } else if (key === 'address') {
        const parsed = parseAddressInput(text, shownRows[0]?.universe ?? null);
        if (parsed.kind === 'error') return false;
        changes['patch'] =
          parsed.kind === 'unpatch' ? null : { universe: parsed.universe, address: parsed.address };
      } else {
        const parsed = parseField(key, text, context);
        if (!parsed.ok) return false;
        changes[key] = parsed.value;
      }
    }
    setSaving(true);
    setServerProblems({});
    try {
      await run(fixtureUpdate, { updates: shownIds.map((id) => ({ id, ...changes })) });
      resetDraft(shownIds);
      return true;
    } catch (error) {
      const described = describeError(t, error);
      const text = [described.message, ...described.details].join(' ');
      const where: DraftKey | 'form' =
        described.overlaps !== null || /past 512|does not fit|overlap/i.test(text)
          ? 'address'
          : /\bnumber\b/i.test(text) && 'number' in changes
            ? 'number'
            : 'form';
      setServerProblems({ [where]: text });
      return false;
    } finally {
      setSaving(false);
    }
  };

  // The latest of these, for the guard and the prompt, which outlive a render.
  const latest = useRef({ dirty, save, shownIds, resetDraft });
  latest.current = { dirty, save, shownIds, resetDraft };

  /** Ask what to do with the unsaved edits: `true` to carry on (applied or discarded). */
  const askLeave = (): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      setLeaving(() => (stay: boolean) => {
        setLeaving(null);
        resolve(!stay);
      });
    });
  const asking = useRef(false);

  const panelId = (props as Partial<PanelProps>).api?.id ?? 'fixtureDetails';
  useEffect(
    () =>
      unsavedGuards.register({
        owner: panelId,
        isDirty: () => latest.current.dirty,
        confirm: askLeave,
      }),
    // `askLeave` only calls state setters.
    [panelId],
  );
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  // Follow the selection, or ask first when there are unsaved edits.
  useEffect(() => {
    if (sameIds(selection, shownIds)) return;
    if (!dirty) {
      setShownIds([...selection]);
      resetDraft(selection);
      return;
    }
    if (asking.current) return;
    asking.current = true;
    void askLeave().then((carryOn) => {
      asking.current = false;
      // Cancel (or an Apply that was refused): the selection goes back to what is being edited.
      if (!carryOn) fixtureSelection.set(latest.current.shownIds);
    });
  }, [selection, shownIds, dirty]);

  const onPrompt = async (choice: 'apply' | 'discard' | 'cancel') => {
    const answer = leaving;
    if (!answer) return;
    if (choice === 'apply') {
      answer(!(await latest.current.save()));
    } else if (choice === 'discard') {
      latest.current.resetDraft(latest.current.shownIds);
      answer(false);
    } else {
      answer(true);
    }
  };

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
  const doDelete = async () => {
    setDeleteError(null);
    try {
      await run(fixtureDelete, { ids: selected.map((r) => r.id) });
      fixtureSelection.remove(selected.map((r) => r.id));
      resetDraft([]);
      setDeleting(false);
      toast.push({ kind: 'success', message: t('patch.deleted', { count: selected.length }) });
    } catch (error) {
      setDeleteError(errorMessage(t, error));
    }
  };

  const title = only ? (
    <h2 className={styles.title}>
      <span className={styles.mono}>{only.number}</span> {only.name}
    </h2>
  ) : (
    <h2 className={styles.title}>{t('fixtureDetails.multiTitle', { count: selected.length })}</h2>
  );
  const header = (
    <header className={styles.header}>
      {title}
      <div className={styles.headerActions}>
        {!only ? (
          <Button variant="ghost" onClick={() => fixtureSelection.clear()}>
            {t('fixtureDetails.clear')}
          </Button>
        ) : null}
        {canEdit ? (
          <Button
            variant="danger"
            data-testid="fixture-details-delete"
            onClick={() => {
              setDeleteError(null);
              setDeleting(true);
            }}
          >
            {t('fixtureDetails.delete')}
          </Button>
        ) : (
          <span className={styles.readonly}>{t('inspector.readOnly')}</span>
        )}
      </div>
    </header>
  );

  const footer = canEdit ? (
    <footer className={styles.footer} data-testid="fixture-details-footer" data-dirty={dirty}>
      <span className={styles.unsaved} role="status">
        {dirty ? t('fixtureDetails.unsaved') : ''}
      </span>
      {problems.form ? (
        <span className={controls.error} role="alert">
          {problems.form}
        </span>
      ) : null}
      <Button disabled={!dirty || saving} onClick={() => resetDraft(shownIds)}>
        {t('fixtureDetails.revert')}
      </Button>
      <Button
        variant="primary"
        disabled={!dirty || saving || hasProblem}
        onClick={() => void save()}
        data-testid="fixture-details-save"
      >
        {t('fixtureDetails.save')}
      </Button>
    </footer>
  ) : null;

  const dialogs = (
    <>
      <Modal
        open={leaving !== null}
        onOpenChange={(open) => {
          if (!open) void onPrompt('cancel');
        }}
        title={t('fixtureDetails.leaveTitle')}
        description={t('fixtureDetails.leaveMessage', {
          name: only ? `${only.number} ${only.name}` : t('fixtureDetails.theSelected'),
        })}
        footer={
          <>
            <Button onClick={() => void onPrompt('cancel')}>{t('common.cancel')}</Button>
            <Button variant="danger" onClick={() => void onPrompt('discard')}>
              {t('fixtureDetails.leaveDiscard')}
            </Button>
            <Button variant="primary" onClick={() => void onPrompt('apply')}>
              {t('fixtureDetails.leaveApply')}
            </Button>
          </>
        }
      >
        <p className={panel.muted}>{t('fixtureDetails.leaveHint')}</p>
      </Modal>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={t('patch.deleteTitle', { count: selected.length })}
        message={
          deleteError ??
          t('patch.deleteMessage', {
            names:
              selected
                .slice(0, 5)
                .map((r) => `${r.number} ${r.name}`)
                .join(', ') +
              (selected.length > 5 ? ` ${t('rig.andMore', { count: selected.length - 5 })}` : ''),
          })
        }
        confirmLabel={t('patch.delete')}
        danger
        onConfirm={() => void doDelete()}
      />
    </>
  );

  // ---- several fixtures -------------------------------------------------------------------

  if (!only || !fixture) {
    const profileIds = [...new Set(selected.map((r) => r.profileId))];
    const universes = [
      ...new Set(selected.flatMap((r) => (r.universe === null ? [] : [r.universe]))),
    ];
    const unpatchedCount = selected.filter((r) => r.universe === null).length;
    const footprintTotal = selected.reduce((sum, r) => sum + r.footprint, 0);
    const tagsMixed = base.tags === '' && selected.some((r) => r.tags.length > 0);
    return (
      <div className={styles.shell} data-testid="fixture-details-multi">
        <div className={styles.scroll}>
          {header}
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
                    onContextMenu={fixtureMenu.onContextMenu(row.id)}
                    onKeyDown={(event) =>
                      void fixtureMenu.onKeyDown(event, event.currentTarget, row.id)
                    }
                  >
                    <span className={styles.mono}>{row.number}</span> {row.name}
                  </button>
                </li>
              ))}
            </ul>
          </section>
          <section className={panel.section} aria-label={t('fixtureDetails.bulk')}>
            <h3 className={panel.sectionTitle}>{t('fixtureDetails.bulk')}</h3>
            <StagedField
              label={t('inspector.tags')}
              value={valueOf('tags')}
              onChange={(value) => setField('tags', value)}
              error={problems.tags}
              disabled={disabled}
              placeholder={tagsMixed ? MIXED : undefined}
              onEnter={() => void save()}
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
                  value={valueOf('modeId')}
                  onChange={(event) => setField('modeId', event.target.value)}
                >
                  {base.modeId === '' ? <option value="">{MIXED}</option> : null}
                  {sameProfile.modes.map((m) => (
                    <option key={m.id} value={m.id}>
                      {t('patchEdit.modeOption', { name: m.name, count: m.footprint })}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
            {disabled ? <p className={panel.muted}>{t('fixtureDetails.readOnly')}</p> : null}
          </section>
        </div>
        {footer}
        {dialogs}
        {fixtureMenu.menu}
      </div>
    );
  }

  // ---- one fixture ------------------------------------------------------------------------

  const placed =
    fixture.position.x !== 0 ||
    fixture.position.y !== 0 ||
    fixture.position.z !== 0 ||
    fixture.rotation.x !== 0 ||
    fixture.rotation.y !== 0 ||
    fixture.rotation.z !== 0;
  const fmt = (n: number) => String(Math.round(n * 1000) / 1000);
  // The addresses it will use once saved, while the address or mode is being changed.
  const staged = values.address !== undefined || values.modeId !== undefined;
  const stagedPatch = staged ? parseAddressInput(valueOf('address'), only.universe) : null;
  const stagedFootprint =
    modes.find((m) => m.id === valueOf('modeId'))?.footprint ?? only.footprint;

  return (
    <div className={styles.shell} data-testid="fixture-details">
      <div className={styles.scroll}>
        {header}

        <section className={panel.section} aria-label={t('inspector.identity')}>
          <h3 className={panel.sectionTitle}>{t('inspector.identity')}</h3>
          <div className={styles.grid2}>
            <StagedField
              label={t('inspector.name')}
              value={valueOf('name')}
              onChange={(value) => setField('name', value)}
              error={problems.name}
              disabled={disabled}
              onEnter={() => void save()}
            />
            <StagedField
              label={t('inspector.number')}
              value={valueOf('number')}
              onChange={(value) => setField('number', value)}
              error={problems.number}
              disabled={disabled}
              onEnter={() => void save()}
            />
          </div>
          <StagedField
            label={t('inspector.tags')}
            value={valueOf('tags')}
            onChange={(value) => setField('tags', value)}
            error={problems.tags}
            disabled={disabled}
            onEnter={() => void save()}
          />
        </section>

        <section className={panel.section} aria-label={t('fixtureDetails.type')}>
          <h3 className={panel.sectionTitle}>{t('fixtureDetails.type')}</h3>
          <dl className={styles.facts}>
            <div className={styles.fact}>
              <dt>{t('inspector.profile')}</dt>
              <dd data-testid="fixture-profile">
                {profile
                  ? `${profile.manufacturer} ${profile.model}`
                  : t('inspector.unknownProfile')}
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
              value={valueOf('modeId')}
              onChange={(event) => setField('modeId', event.target.value)}
            >
              {modes.length === 0 ? <option value={only.modeId}>{only.modeName}</option> : null}
              {modes.map((m) => (
                <option key={m.id} value={m.id}>
                  {t('patchEdit.modeOption', { name: m.name, count: m.footprint })}
                </option>
              ))}
            </select>
          </div>
        </section>

        <section className={panel.section} aria-label={t('inspector.patch')}>
          <h3 className={panel.sectionTitle}>{t('inspector.patch')}</h3>
          <StagedField
            label={t('fixtureDetails.address')}
            value={valueOf('address')}
            onChange={(value) => setField('address', value)}
            error={problems.address}
            disabled={disabled}
            testId="fixture-details-address"
            onEnter={() => void save()}
          />
          <p className={styles.hint}>{t('fixtureDetails.addressHint')}</p>
          <dl className={styles.facts}>
            <div className={styles.fact}>
              <dt>{t('fixtureDetails.range')}</dt>
              <dd data-testid="fixture-range">
                {stagedPatch?.kind === 'patch'
                  ? rangeText(
                      stagedPatch.universe,
                      stagedPatch.address,
                      stagedPatch.address + Math.max(1, stagedFootprint) - 1,
                    )
                  : staged && stagedPatch?.kind === 'unpatch'
                    ? t('inspector.unpatched')
                    : only.universe !== null && only.address !== null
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
              <dd>{t('fixtureDetails.channelsTotal', { count: stagedFootprint })}</dd>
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
      </div>
      {footer}
      {dialogs}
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
