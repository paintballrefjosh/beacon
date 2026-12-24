import {
  ACTOR_VIA,
  ALL_COMMAND_DEFINITIONS,
  AUDIT_LIMIT_FILTERS,
  LIMIT_AUDIT_COMMAND,
  readLimitAudit,
} from '@beacon/core';
import type { AuditEntry, AuditLimitFilter, LimitAudit } from '@beacon/core';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuditLog } from '../api/admin.js';
import type { AuditFilters } from '../api/admin.js';
import { useFixtures } from '../api/rig-queries.js';
import { formatDateTime } from '../i18n/format.js';
import { auditHitText, auditLightsText, commandTitle } from '../lib/limit-audit-text.js';
import { useDebounced } from '../lib/use-debounced.js';
import { Button } from '../ui/button.js';
import { Field } from '../ui/field.js';
import controls from '../ui/controls.module.css';
import { CloseIcon, ListIcon, RefreshIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import admin from './admin.module.css';
import { defineSection } from '../settings/section-definition.js';

/**
 * Command categories to filter by, plus `auth` (logins are logged without a command) and
 * `limit` (what limits held, refused or let an admin do).
 */
export const AUDIT_CATEGORIES: readonly string[] = [
  ...new Set([...ALL_COMMAND_DEFINITIONS.map((def) => def.category), 'auth', 'limit']),
].sort();

/** The filter form's raw values (what the inputs hold). */
export interface AuditFormState {
  since: string;
  until: string;
  actor: string;
  category: string;
  via: string;
  ok: '' | 'true' | 'false';
  limits: '' | AuditLimitFilter;
}

export const EMPTY_AUDIT_FORM: AuditFormState = {
  since: '',
  until: '',
  actor: '',
  category: '',
  via: '',
  ok: '',
  limits: '',
};

/** `datetime-local` text (local time) as an ISO timestamp, or `undefined` when empty/invalid. */
function localToIso(value: string): string | undefined {
  if (!value) return undefined;
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? undefined : time.toISOString();
}

/** The server query for the form's values. Exported for tests. */
export function auditFiltersFrom(form: AuditFormState): AuditFilters {
  const since = localToIso(form.since);
  const until = localToIso(form.until);
  const actor = form.actor.trim();
  return {
    ...(since ? { since } : {}),
    ...(until ? { until } : {}),
    ...(actor ? { actor } : {}),
    ...(form.category ? { category: form.category } : {}),
    ...(form.via ? { via: form.via as (typeof ACTOR_VIA)[number] } : {}),
    ...(form.ok ? { ok: form.ok === 'true' } : {}),
    ...(form.limits ? { limits: form.limits } : {}),
  };
}

const limitAuditOf = (entry: AuditEntry): LimitAudit | null =>
  entry.command === LIMIT_AUDIT_COMMAND ? readLimitAudit(entry.input) : null;

/** What a limit did, in words, above the entry as it was recorded. */
function LimitDetail({ audit }: { audit: LimitAudit }) {
  const { t } = useTranslation();
  const fixtures = useFixtures().data;
  return (
    <section data-testid="audit-limits">
      <h3 className={panel.sectionTitle}>{commandTitle(audit.command)}</h3>
      <ul className={admin.limitHits}>
        {audit.hits.map((hit, index) => (
          <li key={index}>
            <strong>
              {hit.ruleName}: {t(`admin.audit.outcome.${hit.outcome}`)}
            </strong>
            <span>{auditHitText(t, hit)}</span>
            <span className={admin.mutedCell}>{auditLightsText(t, fixtures, hit)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Detail({ entry, onClose }: { entry: AuditEntry; onClose: () => void }) {
  const { t } = useTranslation();
  const limits = limitAuditOf(entry);
  return (
    <aside className={admin.drawer} aria-label={t('admin.audit.detail')} data-testid="audit-detail">
      <div className={admin.drawerHead}>
        <h2 className={admin.drawerTitle}>{entry.command}</h2>
        <Button variant="ghost" aria-label={t('admin.audit.closeDetail')} onClick={onClose}>
          <CloseIcon size={16} />
        </Button>
      </div>
      <dl className={admin.details}>
        <dt>{t('admin.audit.time')}</dt>
        <dd>{formatDateTime(entry.at)}</dd>
        <dt>{t('admin.audit.actor')}</dt>
        <dd>
          {entry.actor.displayName} ({entry.actor.kind})
        </dd>
        <dt>{t('admin.audit.via')}</dt>
        <dd>{entry.actor.via}</dd>
        <dt>{t('admin.audit.result')}</dt>
        <dd className={entry.ok ? admin.statusOk : admin.statusBad}>
          {entry.ok ? t('admin.audit.ok') : (entry.errorCode ?? t('admin.audit.failed'))}
        </dd>
        {entry.showId ? (
          <>
            <dt>{t('admin.audit.show')}</dt>
            <dd>{entry.showId}</dd>
          </>
        ) : null}
        {entry.durationMs !== undefined ? (
          <>
            <dt>{t('admin.audit.duration')}</dt>
            <dd>{t('admin.audit.ms', { ms: Math.round(entry.durationMs) })}</dd>
          </>
        ) : null}
        <dt>{t('admin.audit.id')}</dt>
        <dd>{entry.id}</dd>
      </dl>
      {limits ? <LimitDetail audit={limits} /> : null}
      <h3 className={panel.sectionTitle}>{t('admin.audit.input')}</h3>
      {entry.input === undefined ? (
        <p className={panel.muted}>{t('admin.audit.noInput')}</p>
      ) : (
        <pre className={admin.json} data-testid="audit-input">
          {JSON.stringify(entry.input, null, 2)}
        </pre>
      )}
      <p className={admin.note}>{t('admin.audit.redacted')}</p>
    </aside>
  );
}

/** The limits an entry is about, and what they did, next to its command. */
function LimitSummary({ entry }: { entry: AuditEntry }) {
  const { t } = useTranslation();
  const hits = limitAuditOf(entry)?.hits ?? [];
  const texts = hits.map((hit) => `${hit.ruleName}: ${t(`admin.audit.outcome.${hit.outcome}`)}`);
  if (texts.length === 0) return null;
  return <span className={admin.mutedCell}> {[...new Set(texts)].join(', ')}</span>;
}

function AuditPanel() {
  const { t } = useTranslation();
  const [form, setForm] = useState<AuditFormState>(EMPTY_AUDIT_FORM);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Typing an actor name must not query on every key.
  const actor = useDebounced(form.actor, 300);
  const { since, until, category, via, ok, limits } = form;
  const filters = useMemo(
    () => auditFiltersFrom({ since, until, category, via, ok, limits, actor }),
    [since, until, category, via, ok, limits, actor],
  );
  const log = useAuditLog(filters);
  const entries = useMemo(() => log.data?.pages.flatMap((page) => page.entries) ?? [], [log.data]);
  const selected = entries.find((entry) => entry.id === selectedId) ?? null;

  // Infinite scroll: load the next (older) page when the end of the list scrolls into view.
  const listRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = log;
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !hasNextPage || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (hits) => {
        if (hits.some((hit) => hit.isIntersecting) && !isFetchingNextPage) void fetchNextPage();
      },
      { root: listRef.current, rootMargin: '200px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, entries.length]);

  const set = <K extends keyof AuditFormState>(key: K, value: AuditFormState[K]) =>
    setForm((current) => ({ ...current, [key]: value }));
  const filtered = JSON.stringify(form) !== JSON.stringify(EMPTY_AUDIT_FORM);

  return (
    <div className={panel.root}>
      <form className={admin.filters} onSubmit={(event) => event.preventDefault()}>
        <Field label={t('admin.audit.since')}>
          <input
            className={controls.input}
            type="datetime-local"
            value={form.since}
            onChange={(event) => set('since', event.target.value)}
          />
        </Field>
        <Field label={t('admin.audit.until')}>
          <input
            className={controls.input}
            type="datetime-local"
            value={form.until}
            onChange={(event) => set('until', event.target.value)}
          />
        </Field>
        <Field label={t('admin.audit.actor')}>
          <input
            className={controls.input}
            value={form.actor}
            placeholder={t('admin.audit.actorPlaceholder')}
            autoComplete="off"
            onChange={(event) => set('actor', event.target.value)}
          />
        </Field>
        <Field label={t('admin.audit.category')}>
          <select
            className={controls.select}
            value={form.category}
            onChange={(event) => set('category', event.target.value)}
          >
            <option value="">{t('admin.audit.any')}</option>
            {AUDIT_CATEGORIES.map((category) => (
              <option key={category} value={category}>
                {category}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('admin.audit.via')}>
          <select
            className={controls.select}
            value={form.via}
            onChange={(event) => set('via', event.target.value)}
          >
            <option value="">{t('admin.audit.any')}</option>
            {ACTOR_VIA.map((via) => (
              <option key={via} value={via}>
                {via}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('admin.audit.result')}>
          <select
            className={controls.select}
            value={form.ok}
            onChange={(event) => set('ok', event.target.value as AuditFormState['ok'])}
          >
            <option value="">{t('admin.audit.any')}</option>
            <option value="true">{t('admin.audit.ok')}</option>
            <option value="false">{t('admin.audit.failed')}</option>
          </select>
        </Field>
        <Field label={t('admin.audit.limits')}>
          <select
            className={controls.select}
            value={form.limits}
            onChange={(event) => set('limits', event.target.value as AuditFormState['limits'])}
          >
            <option value="">{t('admin.audit.limitsOff')}</option>
            {AUDIT_LIMIT_FILTERS.map((filter) => (
              <option key={filter} value={filter}>
                {t(`admin.audit.limitsFilter.${filter}`)}
              </option>
            ))}
          </select>
        </Field>
        <div className={admin.row}>
          <Button disabled={!filtered} onClick={() => setForm(EMPTY_AUDIT_FORM)}>
            {t('admin.audit.clearFilters')}
          </Button>
          <Button aria-label={t('admin.audit.refresh')} onClick={() => void log.refetch()}>
            <RefreshIcon size={16} />
          </Button>
        </div>
      </form>

      <div className={admin.auditLayout}>
        <div className={admin.auditList} ref={listRef} data-testid="audit-list">
          {log.isPending ? <p className={panel.muted}>{t('common.loading')}</p> : null}
          {log.isError ? <p role="alert">{t('errors.loadFailed')}</p> : null}
          {log.data && entries.length === 0 ? (
            <div className={panel.empty}>{t('admin.audit.empty')}</div>
          ) : null}
          {entries.length > 0 ? (
            <table className={panel.table} aria-label={t('admin.audit.title')}>
              <thead>
                <tr>
                  <th scope="col">{t('admin.audit.time')}</th>
                  <th scope="col">{t('admin.audit.actor')}</th>
                  <th scope="col">{t('admin.audit.via')}</th>
                  <th scope="col">{t('admin.audit.command')}</th>
                  <th scope="col">{t('admin.audit.result')}</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => (
                  <tr
                    key={entry.id}
                    className={admin.auditRow}
                    tabIndex={0}
                    aria-selected={entry.id === selectedId}
                    data-testid="audit-row"
                    onClick={() => setSelectedId(entry.id)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        setSelectedId(entry.id);
                      }
                    }}
                  >
                    <td className={admin.nowrap}>{formatDateTime(entry.at)}</td>
                    <td>{entry.actor.displayName}</td>
                    <td className={admin.mutedCell}>{entry.actor.via}</td>
                    <td>
                      <span className={panel.mono}>{entry.command}</span>
                      <LimitSummary entry={entry} />
                    </td>
                    <td className={entry.ok ? admin.statusOk : admin.statusBad}>
                      {entry.ok
                        ? t('admin.audit.ok')
                        : (entry.errorCode ?? t('admin.audit.failed'))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
          {hasNextPage ? (
            <div ref={sentinelRef} className={admin.sentinel}>
              <Button disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>
                {isFetchingNextPage ? t('common.loading') : t('admin.audit.loadMore')}
              </Button>
            </div>
          ) : entries.length > 0 ? (
            <div className={admin.sentinel}>{t('admin.audit.end')}</div>
          ) : null}
        </div>
        {selected ? <Detail entry={selected} onClose={() => setSelectedId(null)} /> : null}
      </div>
    </div>
  );
}

export const adminAuditSection = defineSection({
  group: 'admin',
  id: 'adminAudit',
  titleKey: 'admin.audit.panelTitle',
  descriptionKey: 'admin.audit.panelDescription',
  icon: ListIcon,
  component: AuditPanel,
  permission: 'users.manage',
});
