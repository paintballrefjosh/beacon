import { complianceFix } from '@beacon/core';
import type { ComplianceItem, Fixture } from '@beacon/core';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCompliance } from '../api/limits.js';
import { useFixtures } from '../api/rig-queries.js';
import { useCommand } from '../api/use-command.js';
import type { T } from '../i18n/index.js';
import { queryKeys } from '../lib/changes.js';
import { levelText } from '../lib/limit-note.js';
import { requestCuelistTab } from '../state/closed-cuelists.js';
import { cueFocus } from '../state/cue-focus.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { ConfirmDialog } from '../ui/dialog.js';
import { LockIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { useToast } from '../ui/toast.js';
import { pageRequests } from '../workspace/page-request.js';
import styles from './compliance.module.css';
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

/** "at 100%, allowed 80%", or that an effect cannot be checked. */
export function valueText(t: T, item: ComplianceItem): string {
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
        ? ''
        : item.low === item.high
          ? levelText(item.high)
          : `${levelText(item.low)}–${levelText(item.high)}`,
      item.allowed === undefined ? '' : levelText(item.allowed),
      item.ruleName || t('limits.masters'),
      t(`limits.modes.${item.mode}`),
      t(item.unchecked ? 'compliance.csv.notChecked' : 'compliance.csv.past'),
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

/** Compliance (docs/design/limits.md §7): everything in the open show that is past a limit. */
function CompliancePanel() {
  const { t } = useTranslation();
  const toast = useToast();
  const list = useCompliance();
  const fixtures = useFixtures().data;
  const [ruleId, setRuleId] = useState('');
  const [confirmAll, setConfirmAll] = useState(false);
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
  const shown = rules.has(ruleId) ? items.filter((item) => item.ruleId === ruleId) : items;
  const byRule = [...rules].filter(([id]) => shown.some((item) => item.ruleId === id));
  const fixable = shown.filter((item) => item.fixable);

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
      <div className={panel.root}>
        <p role={list.isError ? 'alert' : undefined}>
          {list.isError ? t('limits.needsShow') : t('common.loading')}
        </p>
      </div>
    );
  }
  return (
    <div className={panel.root} data-testid="compliance">
      <div className={panel.toolbar}>
        <select
          className={`${controls.select} ${styles.filter}`}
          aria-label={t('compliance.filter')}
          value={rules.has(ruleId) ? ruleId : ''}
          onChange={(event) => setRuleId(event.target.value)}
        >
          <option value="">{t('compliance.allLimits')}</option>
          {[...rules].map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
        <Button
          disabled={fixable.length === 0 || fix.isPending}
          onClick={() => setConfirmAll(true)}
        >
          {t('compliance.fixAll')}
        </Button>
        <Button disabled={shown.length === 0} onClick={download}>
          {t('compliance.export')}
        </Button>
      </div>
      {items.length === 0 ? (
        <div className={panel.empty} data-testid="compliance-empty">
          <p>{t('compliance.empty')}</p>
        </div>
      ) : null}
      {byRule.map(([id, name]) => {
        const own = shown.filter((item) => item.ruleId === id);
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
                  </div>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      <ConfirmDialog
        open={confirmAll}
        onOpenChange={setConfirmAll}
        title={t('compliance.fixAllTitle')}
        message={t('compliance.fixAllMessage', { count: fixable.length })}
        confirmLabel={t('compliance.fixAll')}
        busy={fix.isPending}
        onConfirm={() => {
          const ids = <K extends 'cue' | 'preset'>(kind: K) => [
            ...new Set(
              fixable.flatMap(({ where }) =>
                where.kind !== kind ? [] : [where.kind === 'cue' ? where.cueId : where.presetId],
              ),
            ),
          ];
          fix.mutate({
            ...(rules.has(ruleId) ? { ruleId: ruleId } : {}),
            cueIds: ids('cue'),
            presetIds: ids('preset'),
          });
        }}
      />
    </div>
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
