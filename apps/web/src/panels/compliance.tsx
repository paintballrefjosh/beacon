import {
  complianceAccept,
  complianceFix,
  complianceUnaccept,
  presetApprove,
  presetUnapprove,
} from '@beacon/core';
import type { Compliance, ComplianceItem, Fixture } from '@beacon/core';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useCompliance } from '../api/limits.js';
import { useShows, useStatus } from '../api/queries.js';
import { useFixtures } from '../api/rig-queries.js';

import { useCommand } from '../api/use-command.js';
import type { T } from '../i18n/index.js';
import { queryKeys } from '../lib/changes.js';
import { levelText } from '../lib/limit-note.js';
import { requestCuelistTab } from '../state/closed-cuelists.js';
import { cueFocus } from '../state/cue-focus.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { ConfirmDialog, Modal } from '../ui/dialog.js';
import { Field } from '../ui/field.js';
import { LockIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { useToast } from '../ui/toast.js';
import { pageRequests } from '../workspace/page-request.js';
import styles from './compliance.module.css';
import { ComplianceActivity } from './compliance-activity.js';
import { definePanel } from './panel-definition.js';

/** Where a value is, in words. */
export function whereText(t: T, item: ComplianceItem): string {
  const { where } = item;
  switch (where.kind) {
    case 'live':
      return t('compliance.where.live', { who: where.who });
    case 'cue':
      return t(where.name ? 'compliance.where.cueNamed' : 'compliance.where.cue', { ...where });
    case 'preset':
      return t('compliance.where.preset', { name: where.name });
    case 'master':
      return where.master === 'grand'
        ? t('limits.grand')
        : t('compliance.where.master', { name: where.name });
  }
}

const MAX_FOUND = 6;
const foundText = (item: ComplianceItem): string => {
  const found = item.found ?? [];
  return found.length > MAX_FOUND ? `${found.slice(0, MAX_FOUND).join(', ')} …` : found.join(', ');
};

/** "at 100%, allowed 80%", or that an effect cannot be checked. */
export function valueText(t: T, item: ComplianceItem): string {
  if (!item.unchecked && item.constraint) {
    const values = {
      attribute: item.effectName
        ? t('compliance.effectNamed', { effect: item.effectName })
        : item.attribute,
      found: foundText(item),
      only: item.only?.join(', ') ?? '',
    };
    switch (item.constraint) {
      case 'colors':
        return t('compliance.colorValue', values);
      case 'notColors':
      case 'capabilities':
        return t('compliance.functionValue', values);
      case 'presetsOnly':
        return item.effectName
          ? t('compliance.presetsOnlyEffect', values)
          : t('compliance.presetsOnlyValue', values);
    }
  }
  if (item.unchecked || item.low === undefined || item.high === undefined) {
    return t('compliance.unchecked', { effect: item.effectName ?? '' });
  }
  const value =
    item.low === item.high
      ? levelText(item.high)
      : `${levelText(item.low)}–${levelText(item.high)}`;
  return t(item.effectName ? 'compliance.effectValue' : 'compliance.value', {
    attribute: item.attribute,
    effect: item.effectName ?? '',
    value,
    allowed: levelText(item.allowed ?? 0),
  });
}

/**
 * A field of a CSV file. A text that a spreadsheet would run as a formula gets a leading quote:
 * names come from other people.
 */
const csvField = (text: string): string => {
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

/** The list as a CSV file. Exported for tests. */
export function complianceCsv(
  t: T,
  items: readonly ComplianceItem[],
  names: (ids: readonly string[]) => string,
): string {
  const rows = [
    ['where', 'fixtures', 'attribute', 'value', 'allowed', 'limit', 'mode', 'status'].map((key) =>
      t(`compliance.csv.${key as 'where'}`),
    ),
    ...items.map((item) => [
      whereText(t, item),
      names(item.fixtureIds),
      item.effectName ? `${item.attribute} (${item.effectName})` : item.attribute,
      item.low === undefined || item.high === undefined
        ? foundText(item)
        : item.low === item.high
          ? levelText(item.high)
          : `${levelText(item.low)}–${levelText(item.high)}`,
      item.allowed === undefined ? (item.only?.join(', ') ?? '') : levelText(item.allowed),
      item.ruleName || t('limits.masters'),
      t(`limits.modes.${item.mode}`),
      t(
        item.accepted
          ? 'compliance.csv.accepted'
          : item.unchecked
            ? 'compliance.csv.notChecked'
            : 'compliance.csv.past',
      ),
    ]),
  ];
  return `\uFEFF${rows.map((row) => row.map(csvField).join(',')).join('\r\n')}\r\n`;
}

function namesOf(t: T, fixtures: readonly Fixture[] | undefined, ids: readonly string[], max = 4) {
  const byId = new Map<string, string>(fixtures?.map((f) => [f.id, f.name]));
  const names = ids.map((id) => byId.get(id) ?? '?');
  return names.length <= max
    ? names.join(', ')
    : t('compliance.more', { names: names.slice(0, max).join(', '), count: names.length - max });
}

/**
 * The list on paper, for the weekly check: every entry under its limit, with room to tick it off.
 * It is on the page only while the browser prints, and then it is all there is.
 */
function CompliancePrint(props: {
  /** The filters in use, in words: the list may leave things out. */
  filters: string;
  items: readonly ComplianceItem[];
  approvalsLost: Compliance['approvalsLost'];
  fixtures: readonly Fixture[] | undefined;
  onDone: () => void;
}) {
  const { filters, items, approvalsLost, fixtures, onDone } = props;
  const { t } = useTranslation();
  const showId = useStatus().data?.currentShowId;
  const show = useShows().data?.find((s) => s.id === showId);
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    const finish = () => done.current();
    window.addEventListener('afterprint', finish);
    window.print();
    return () => window.removeEventListener('afterprint', finish);
  }, []);
  const open = items.filter((item) => !item.accepted);
  const nameOf = (item: ComplianceItem) =>
    item.where.kind === 'master' ? t('limits.masters') : item.ruleName;
  const groups = [...new Set(open.map((item) => item.ruleId))].map((id) =>
    open.filter((item) => item.ruleId === id),
  );
  const accepted = items.filter((item) => item.accepted);
  const table = (title: string, rows: readonly ComplianceItem[], withLimit: boolean) => (
    <section key={title + (rows[0]?.id ?? '')}>
      <h2>
        {title} ({rows.length})
      </h2>
      <table>
        <thead>
          <tr>
            <th scope="col">{t('compliance.csv.where')}</th>
            <th scope="col">{t('compliance.csv.value')}</th>
            <th scope="col">{t('compliance.csv.fixtures')}</th>
            <th scope="col">{t(withLimit ? 'compliance.accepted' : 'compliance.printDone')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((item) => (
            <tr key={item.id}>
              <td>{whereText(t, item)}</td>
              <td>
                {withLimit ? `${nameOf(item)}: ` : ''}
                {valueText(t, item)}
              </td>
              <td>{namesOf(t, fixtures, item.fixtureIds, 12)}</td>
              <td>
                {item.accepted
                  ? [item.accepted.by, item.accepted.note].filter(Boolean).join(': ')
                  : '☐'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
  return createPortal(
    <div className={styles.print} data-testid="compliance-print">
      <h1>{t('compliance.title')}</h1>
      <p>{[show?.name, new Date().toLocaleString()].filter(Boolean).join(' · ')}</p>
      {filters ? <p>{t('compliance.printOnly', { filters })}</p> : null}
      {items.length === 0 && approvalsLost.length === 0 ? (
        <p>{t(filters ? 'compliance.noMatch' : 'compliance.empty')}</p>
      ) : null}
      {groups.map((rows) => rows[0] && table(nameOf(rows[0]), rows, false))}
      {approvalsLost.length > 0 ? (
        <section>
          <h2>{t('compliance.approvalsLost')}</h2>
          <ul>
            {approvalsLost.map(({ presetId, name, by, at }) => (
              <li key={presetId}>
                {t('compliance.where.preset', { name })}:{' '}
                {t('compliance.approvalLost', { by, when: new Date(at).toLocaleString() })}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {accepted.length > 0 ? table(t('compliance.accepted'), accepted, true) : null}
    </div>,
    document.body,
  );
}

/** Go to the place an entry is about. */
function open(item: ComplianceItem): void {
  const { where } = item;
  if (where.kind === 'cue') {
    requestCuelistTab(where.cuelistId);
    cueFocus.focusCue(where.cuelistId, where.cueId);
    pageRequests.request({ page: '2d', panel: 'cuelistTabs' });
  } else if (where.kind === 'preset') pageRequests.request({ page: '2d', panel: 'presets' });
  else if (where.kind === 'master') pageRequests.request({ page: '2d', panel: 'playback' });
  else pageRequests.request({ page: '2d', panel: 'programmer' });
}

/** One choice of a filter. It keeps its name, also when nothing on the list has it any more. */
interface Choice {
  id: string;
  name: string;
}

function FilterSelect(props: {
  label: string;
  all: string;
  options: readonly Choice[];
  value: Choice | null;
  onChange: (value: Choice | null) => void;
}) {
  const { label, all, value, onChange } = props;
  const options =
    value && !props.options.some((option) => option.id === value.id)
      ? [...props.options, value]
      : props.options;
  return (
    <select
      className={`${controls.select} ${styles.filter}`}
      aria-label={label}
      value={value?.id ?? ''}
      onChange={(event) =>
        onChange(options.find((option) => option.id === event.target.value) ?? null)
      }
    >
      <option value="">{all}</option>
      {options.map(({ id, name }) => (
        <option key={id} value={id}>
          {name}
        </option>
      ))}
    </select>
  );
}

const PLACE_KINDS = ['live', 'preset', 'master'] as const;

/** Which choice of the place filter an entry belongs to: its cuelist, or its kind of place. */
const placeOf = ({ where }: ComplianceItem): string =>
  where.kind === 'cue' ? where.cuelistId : where.kind;

/** Compliance (docs/design/limits.md §7): what is past a limit, and what admins did past one. */
function CompliancePanel() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<'list' | 'activity'>('list');
  return (
    <div className={panel.root} data-testid="compliance">
      <div role="tablist" aria-label={t('compliance.title')} className={styles.tabs}>
        {(['list', 'activity'] as const).map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={styles.tab}
            onClick={() => setTab(id)}
          >
            {t(`compliance.tab.${id}`)}
          </button>
        ))}
      </div>
      {tab === 'list' ? <ComplianceList /> : <ComplianceActivity />}
    </div>
  );
}

function ComplianceList() {
  const { t } = useTranslation();
  const toast = useToast();
  const list = useCompliance();
  const fixtures = useFixtures().data;
  const [rule, setRule] = useState<Choice | null>(null);
  const [place, setPlace] = useState<Choice | null>(null);
  const [fixture, setFixture] = useState<Choice | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [accepting, setAccepting] = useState<ComplianceItem | null>(null);
  const [note, setNote] = useState('');
  const [printing, setPrinting] = useState(false);
  const refresh = [queryKeys.compliance, queryKeys.presets, queryKeys.history];
  const accept = useCommand(complianceAccept, {
    invalidate: refresh,
    onSuccess: () => setAccepting(null),
  });
  const unaccept = useCommand(complianceUnaccept, { invalidate: refresh });
  const approve = useCommand(presetApprove, { invalidate: refresh });
  const unapprove = useCommand(presetUnapprove, { invalidate: refresh });
  const fix = useCommand(complianceFix, {
    invalidate: [queryKeys.compliance, queryKeys.presets, queryKeys.cuelists, queryKeys.history],
    onSuccess: (result) => {
      setConfirmAll(false);
      toast.push({ kind: 'success', message: t('limits.fixed', { count: result.values }) });
    },
  });

  const items = useMemo(() => list.data?.items ?? [], [list.data]);
  const rules = useMemo(
    () =>
      new Map(
        items.map((item) => [
          item.ruleId,
          item.where.kind === 'master' ? t('limits.masters') : item.ruleName,
        ]),
      ),
    [items, t],
  );
  const places = useMemo<Choice[]>(() => {
    const found = new Set(items.map(placeOf));
    const lists = new Map(
      items.flatMap(({ where }) =>
        where.kind === 'cue' ? [[where.cuelistId, where.cuelistName] as const] : [],
      ),
    );
    return [
      ...PLACE_KINDS.filter((kind) => found.has(kind)).map((kind) => ({
        id: kind,
        name: t(`compliance.place.${kind}`),
      })),
      ...[...lists].map(([id, name]) => ({ id, name: t('compliance.place.cuelist', { name }) })),
    ];
  }, [items, t]);
  const lights = useMemo<Choice[]>(() => {
    const found = new Set(items.flatMap((item) => item.fixtureIds));
    return (fixtures ?? [])
      .filter((f) => found.has(f.id))
      .sort((a, b) => a.number - b.number)
      .map((f) => ({ id: f.id, name: `${f.number} ${f.name}` }));
  }, [items, fixtures]);
  const chosen = [rule, place, fixture].filter((choice) => choice !== null);
  const shown = items.filter(
    (item) =>
      (!rule || item.ruleId === rule.id) &&
      (!place || placeOf(item) === place.id) &&
      (!fixture || item.fixtureIds.includes(fixture.id)),
  );
  const listed = shown.filter((item) => !item.accepted);
  const accepted = shown.filter((item) => item.accepted);
  // These are presets, and no limit or light.
  const lost =
    !rule && !fixture && (!place || place.id === 'preset') ? (list.data?.approvalsLost ?? []) : [];
  const byRule = [...rules].filter(([id]) => listed.some((item) => item.ruleId === id));
  const fixable = listed.filter((item) => item.fixable);

  const download = () => {
    const names = (ids: readonly string[]) => namesOf(t, fixtures, ids, Infinity);
    const url = URL.createObjectURL(
      new Blob([complianceCsv(t, shown, names)], { type: 'text/csv;charset=utf-8' }),
    );
    const link = document.createElement('a');
    link.href = url;
    link.download = 'compliance.csv';
    link.click();
    URL.revokeObjectURL(url);
  };
  const fixOne = (item: ComplianceItem) => {
    const { where } = item;
    fix.mutate({
      ruleId: item.ruleId,
      cueIds: where.kind === 'cue' ? [where.cueId] : [],
      presetIds: where.kind === 'preset' ? [where.presetId] : [],
    });
  };

  if (!list.data) {
    return (
      <p role={list.isError ? 'alert' : undefined}>
        {list.isError ? t('limits.needsShow') : t('common.loading')}
      </p>
    );
  }
  return (
    <>
      <div className={panel.toolbar}>
        <FilterSelect
          label={t('compliance.filter')}
          all={t('compliance.allLimits')}
          options={[...rules].map(([id, name]) => ({ id, name }))}
          value={rule}
          onChange={setRule}
        />
        <FilterSelect
          label={t('compliance.filterPlace')}
          all={t('compliance.allPlaces')}
          options={places}
          value={place}
          onChange={setPlace}
        />
        <FilterSelect
          label={t('compliance.filterFixture')}
          all={t('compliance.allFixtures')}
          options={lights}
          value={fixture}
          onChange={setFixture}
        />
        {chosen.length > 0 ? (
          <Button
            onClick={() => {
              setRule(null);
              setPlace(null);
              setFixture(null);
            }}
          >
            {t('admin.audit.clearFilters')}
          </Button>
        ) : null}
        <Button
          disabled={fixable.length === 0 || fix.isPending}
          onClick={() => setConfirmAll(true)}
        >
          {t('compliance.fixAll')}
        </Button>
        <Button disabled={shown.length === 0} onClick={download}>
          {t('compliance.export')}
        </Button>
        <Button onClick={() => setPrinting(true)}>{t('compliance.print')}</Button>
      </div>
      {shown.length === 0 && lost.length === 0 ? (
        <div className={panel.empty} data-testid="compliance-empty">
          <p>{t(chosen.length > 0 ? 'compliance.noMatch' : 'compliance.empty')}</p>
        </div>
      ) : null}
      {byRule.map(([id, name]) => {
        const own = listed.filter((item) => item.ruleId === id);
        return (
          <section key={id} className={styles.group} aria-label={name}>
            <h3 className={styles.heading}>
              {name} ({own.length})
            </h3>
            <ul className={styles.list}>
              {own.map((item) => (
                <li key={item.id} className={styles.item}>
                  <div className={styles.text}>
                    <span className={styles.where}>{whereText(t, item)}</span>
                    <span>{valueText(t, item)}</span>
                    {item.fixtureIds.length > 0 ? (
                      <span className={styles.detail}>{namesOf(t, fixtures, item.fixtureIds)}</span>
                    ) : null}
                  </div>
                  <div className={styles.actions}>
                    <Button
                      aria-label={t('compliance.openNamed', { where: whereText(t, item) })}
                      onClick={() => open(item)}
                    >
                      {t('compliance.open')}
                    </Button>
                    {item.fixable ? (
                      <Button
                        disabled={fix.isPending}
                        aria-label={t('compliance.fixNamed', { where: whereText(t, item) })}
                        onClick={() => fixOne(item)}
                      >
                        {t('compliance.fix')}
                      </Button>
                    ) : null}
                    {item.approvable ? (
                      <Button
                        disabled={approve.isPending}
                        aria-label={t('compliance.approveNamed', { where: whereText(t, item) })}
                        onClick={() => approve.mutate({ presetId: item.approvable ?? '' })}
                      >
                        {t('compliance.approve')}
                      </Button>
                    ) : null}
                    {item.where.kind === 'cue' || item.where.kind === 'preset' ? (
                      <Button
                        aria-label={t('compliance.acceptNamed', { where: whereText(t, item) })}
                        onClick={() => {
                          setNote('');
                          setAccepting(item);
                        }}
                      >
                        {t('compliance.accept')}
                      </Button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {lost.length > 0 ? (
        <section className={styles.group} aria-label={t('compliance.approvalsLost')}>
          <h3 className={styles.heading}>
            {t('compliance.approvalsLost')} ({lost.length})
          </h3>
          <ul className={styles.list}>
            {lost.map(({ presetId, name, by, at }) => (
              <li key={presetId} className={styles.item}>
                <div className={styles.text}>
                  <span className={styles.where}>{t('compliance.where.preset', { name })}</span>
                  <span className={styles.detail}>
                    {t('compliance.approvalLost', { by, when: new Date(at).toLocaleString() })}
                  </span>
                </div>
                <div className={styles.actions}>
                  <Button
                    disabled={approve.isPending}
                    aria-label={t('compliance.approveAgainNamed', { name })}
                    onClick={() => approve.mutate({ presetId })}
                  >
                    {t('compliance.approveAgain')}
                  </Button>
                  <Button
                    disabled={unapprove.isPending}
                    aria-label={t('compliance.dismissNamed', { name })}
                    onClick={() => unapprove.mutate({ presetId })}
                  >
                    {t('compliance.dismiss')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {accepted.length > 0 ? (
        <section className={styles.group} aria-label={t('compliance.accepted')}>
          <h3 className={styles.heading}>
            {t('compliance.accepted')} ({accepted.length})
          </h3>
          <ul className={styles.list}>
            {accepted.map((item) => (
              <li key={item.id} className={styles.item}>
                <div className={styles.text}>
                  <span className={styles.where}>{whereText(t, item)}</span>
                  <span>
                    {item.ruleName}: {valueText(t, item)}
                  </span>
                  <span className={styles.detail}>
                    {t(item.accepted?.note ? 'compliance.acceptedNote' : 'compliance.acceptedBy', {
                      by: item.accepted?.by,
                      note: item.accepted?.note,
                    })}
                  </span>
                </div>
                <div className={styles.actions}>
                  <Button
                    disabled={unaccept.isPending}
                    aria-label={t('compliance.unacceptNamed', { where: whereText(t, item) })}
                    onClick={() => unaccept.mutate({ itemId: item.id })}
                  >
                    {t('compliance.unaccept')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {printing ? (
        <CompliancePrint
          filters={chosen.map(({ name }) => name).join(', ')}
          items={shown}
          approvalsLost={lost}
          fixtures={fixtures}
          onDone={() => setPrinting(false)}
        />
      ) : null}
      <Modal
        open={accepting !== null}
        onOpenChange={(open) => !open && setAccepting(null)}
        title={t('compliance.acceptTitle')}
        description={t('compliance.acceptMessage')}
        footer={
          <>
            <Button size="touch" onClick={() => setAccepting(null)}>
              {t('common.cancel')}
            </Button>
            <Button
              size="touch"
              variant="primary"
              disabled={accept.isPending}
              onClick={() =>
                accepting && accept.mutate({ itemId: accepting.id, note: note.trim() })
              }
            >
              {t('compliance.accept')}
            </Button>
          </>
        }
      >
        <Field label={t('compliance.acceptNote')}>
          <input
            className={controls.input}
            value={note}
            maxLength={1000}
            onChange={(event) => setNote(event.target.value)}
          />
        </Field>
      </Modal>
      <ConfirmDialog
        open={confirmAll}
        onOpenChange={setConfirmAll}
        title={t('compliance.fixAllTitle')}
        message={[
          t('compliance.fixAllMessage', { count: fixable.length }),
          ...(fixture ? [t('compliance.fixAllOthers')] : []),
        ].join(' ')}
        confirmLabel={t('compliance.fixAll')}
        busy={fix.isPending}
        onConfirm={() => fix.mutate({ itemIds: fixable.map((item) => item.id) })}
      />
    </>
  );
}

export const compliancePanel = definePanel({
  id: 'compliance',
  titleKey: 'compliance.title',
  descriptionKey: 'compliance.description',
  icon: LockIcon,
  component: CompliancePanel,
  permission: 'limits.manage',
  singleton: true,
});
