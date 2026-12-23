import {
  attributeFamily,
  complianceFix,
  limitCreate,
  limitDelete,
  limitUpdate,
  masterLimitSet,
} from '@beacon/core';
import type { LimitFamily, LimitMode, LimitRule, LimitRuleDraft, MasterLimit } from '@beacon/core';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';
import { useLimits } from '../api/limits.js';
import { useCuelists, useGroups } from '../api/program.js';
import { useFixtures, useProfiles } from '../api/rig-queries.js';
import { useClient } from '../api/session.js';
import { useCommand } from '../api/use-command.js';
import type { T } from '../i18n/index.js';
import { queryKeys } from '../lib/changes.js';
import { formatPercent, parsePercent } from '../lib/cue-format.js';
import { levelText } from '../lib/limit-note.js';
import { defineSection } from '../settings/section-definition.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { ConfirmDialog, Modal } from '../ui/dialog.js';
import { Field } from '../ui/field.js';
import { LockIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { useToast } from '../ui/toast.js';
import admin from './admin.module.css';
import styles from './limits.module.css';

const REFRESH = [queryKeys.limits, queryKeys.compliance, queryKeys.history];
const FAMILIES: readonly LimitFamily[] = ['Intensity', 'Position', 'Beam'];

/** A range in words: "20% to 80%", "at most 80%". */
export function rangeText(t: T, min: number | undefined, max: number | undefined): string {
  if (min !== undefined && max !== undefined) {
    return t('limits.range.both', { min: levelText(min), max: levelText(max) });
  }
  if (max !== undefined) return t('limits.range.max', { max: levelText(max) });
  if (min !== undefined) return t('limits.range.min', { min: levelText(min) });
  return t('limits.range.none');
}

interface Form {
  name: string;
  notes: string;
  mode: LimitMode;
  fixtureIds: ReadonlySet<string>;
  groupIds: ReadonlySet<string>;
  tags: string;
  /** A family, or `named` for `names`. */
  attributes: LimitFamily | 'named';
  names: ReadonlySet<string>;
  min: string;
  max: string;
  highlightObeys: boolean;
  enabled: boolean;
}

function formOf(rule: LimitRule | null): Form {
  const range = rule?.constraint;
  return {
    name: rule?.name ?? '',
    notes: rule?.notes ?? '',
    mode: rule?.mode ?? 'restrict',
    fixtureIds: new Set(rule?.applyTo.fixtureIds),
    groupIds: new Set(rule?.applyTo.groupIds),
    tags: rule?.applyTo.tags.join(', ') ?? '',
    attributes: typeof rule?.attributes === 'object' ? 'named' : (rule?.attributes ?? 'Intensity'),
    names: new Set(typeof rule?.attributes === 'object' ? rule.attributes : []),
    min: range?.min === undefined ? '' : formatPercent(range.min),
    max: range?.max === undefined ? '' : formatPercent(range.max),
    highlightObeys: rule?.highlightObeys ?? true,
    enabled: rule?.enabled ?? true,
  };
}

type Problem = 'name' | 'covers' | 'names' | 'range' | 'order';

/** The rule a form describes, or what is still wrong with it. Exported for tests. */
export function draftOf(form: Form): { draft: LimitRuleDraft } | { problem: Problem } {
  const tags = form.tags
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);
  const read = (text: string): number | null | undefined =>
    text.trim() === '' ? undefined : parsePercent(text);
  const min = read(form.min);
  const max = read(form.max);
  if (form.name.trim() === '') return { problem: 'name' };
  if (form.fixtureIds.size + form.groupIds.size + tags.length === 0) return { problem: 'covers' };
  if (form.attributes === 'named' && form.names.size === 0) return { problem: 'names' };
  if (min === null || max === null || (min === undefined && max === undefined)) {
    return { problem: 'range' };
  }
  if ((min ?? 0) > (max ?? 1)) return { problem: 'order' };
  return {
    draft: {
      name: form.name.trim(),
      enabled: form.enabled,
      mode: form.mode,
      applyTo: {
        fixtureIds: [...form.fixtureIds],
        groupIds: [...form.groupIds],
        tags,
      } as LimitRuleDraft['applyTo'],
      attributes: form.attributes === 'named' ? [...form.names] : form.attributes,
      constraint: {
        kind: 'range',
        ...(min === undefined ? {} : { min }),
        ...(max === undefined ? {} : { max }),
      },
      highlightObeys: form.highlightObeys,
      ...(form.notes.trim() ? { notes: form.notes.trim() } : {}),
    },
  };
}

const previewSchema = z.object({ stored: z.number(), live: z.number(), unchecked: z.number() });

/** How many values a rule would find now, asked while it is being written. */
function usePreview(draft: LimitRuleDraft | null, ruleId: string | undefined) {
  const client = useClient();
  return useQuery({
    queryKey: [...queryKeys.compliance, 'preview', ruleId ?? null, draft],
    enabled: draft !== null,
    queryFn: () =>
      client.request('POST', '/limits/preview', {
        body: { rule: draft, ...(ruleId ? { ruleId } : {}) },
        schema: previewSchema,
      }),
    placeholderData: (previous) => previous,
  });
}

function Picks(props: {
  label: string;
  items: readonly { id: string; name: string }[];
  chosen: ReadonlySet<string>;
  onChange: (next: ReadonlySet<string>) => void;
}) {
  const { label, items, chosen, onChange } = props;
  if (items.length === 0) return null;
  return (
    <div role="group" aria-label={label} className={styles.picks}>
      {items.map((item) => (
        <label key={item.id} className={controls.checkbox}>
          <input
            type="checkbox"
            checked={chosen.has(item.id)}
            onChange={(event) => {
              const next = new Set(chosen);
              if (event.target.checked) next.add(item.id);
              else next.delete(item.id);
              onChange(next);
            }}
          />
          <span>{item.name}</span>
        </label>
      ))}
    </div>
  );
}

function RuleDialog(props: {
  rule: LimitRule | null;
  onClose: () => void;
  onSaved: (rule: LimitRule, stored: number) => void;
}) {
  const { rule, onClose, onSaved } = props;
  const { t } = useTranslation();
  const [form, setForm] = useState<Form>(() => formOf(rule));
  const [search, setSearch] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const fixtures = useFixtures().data;
  const groups = useGroups().data;
  const profiles = useProfiles().data;
  const set = (patch: Partial<Form>) => setForm((current) => ({ ...current, ...patch }));

  const result = draftOf(form);
  const draft = 'draft' in result ? result.draft : null;
  const problem = 'problem' in result && submitted ? result.problem : null;
  const preview = usePreview(draft, rule?.id);

  const fixtureItems = useMemo(() => {
    const wanted = search.trim().toLowerCase();
    return (fixtures ?? [])
      .map((f) => ({ id: f.id, name: `${f.number} ${f.name}` }))
      .filter((f) => wanted === '' || f.name.toLowerCase().includes(wanted));
  }, [fixtures, search]);
  const attributeItems = useMemo(() => {
    const names = new Set<string>(form.names);
    for (const profile of profiles ?? []) {
      for (const mode of profile.modes) {
        for (const { attribute } of mode.channels) {
          const name = attribute.split('.')[0] ?? attribute;
          if (attributeFamily(name) !== 'Color') names.add(name);
        }
      }
    }
    return [...names].sort().map((name) => ({ id: name, name }));
    // The chosen names only matter when the dialog opens.
  }, [profiles]);

  const done = (saved: LimitRule) => {
    onSaved(saved, saved.enabled ? (preview.data?.stored ?? 0) : 0);
  };
  const create = useCommand(limitCreate, { invalidate: REFRESH, onSuccess: done });
  const update = useCommand(limitUpdate, { invalidate: REFRESH, onSuccess: done });
  const busy = create.isPending || update.isPending;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (!draft) return;
    if (rule) update.mutate({ ruleId: rule.id, rule: draft });
    else create.mutate({ rule: draft });
  };
  const errorFor = (...kinds: Problem[]) =>
    problem && kinds.includes(problem) ? t(`limits.problem.${problem}`) : undefined;

  return (
    <Modal
      open
      onOpenChange={(open) => !open && onClose()}
      title={rule ? t('limits.edit') : t('limits.add')}
      wide
    >
      <form className={admin.stack} onSubmit={submit} noValidate>
        <Field label={t('limits.name')} hint={t('limits.nameHint')} error={errorFor('name')}>
          <input
            className={controls.input}
            value={form.name}
            autoFocus
            maxLength={200}
            onChange={(event) => set({ name: event.target.value })}
          />
        </Field>
        <Field label={t('limits.notes')} hint={t('limits.notesHint')}>
          <input
            className={controls.input}
            value={form.notes}
            maxLength={1000}
            onChange={(event) => set({ notes: event.target.value })}
          />
        </Field>

        <fieldset className={styles.covers}>
          <legend className={controls.label}>{t('limits.covers')}</legend>
          <Picks
            label={t('limits.groups')}
            items={(groups ?? []).map((g) => ({ id: g.id, name: g.name }))}
            chosen={form.groupIds}
            onChange={(groupIds) => set({ groupIds })}
          />
          <input
            className={controls.input}
            type="search"
            aria-label={t('limits.findFixture')}
            placeholder={t('limits.findFixture')}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <Picks
            label={t('limits.fixtures')}
            items={fixtureItems}
            chosen={form.fixtureIds}
            onChange={(fixtureIds) => set({ fixtureIds })}
          />
          <Field label={t('limits.tags')} hint={t('limits.tagsHint')} error={errorFor('covers')}>
            <input
              className={controls.input}
              value={form.tags}
              onChange={(event) => set({ tags: event.target.value })}
            />
          </Field>
        </fieldset>

        <div className={styles.two}>
          <Field label={t('limits.what')} error={errorFor('names')}>
            <select
              className={controls.select}
              value={form.attributes}
              onChange={(event) => set({ attributes: event.target.value as Form['attributes'] })}
            >
              {FAMILIES.map((family) => (
                <option key={family} value={family}>
                  {t(`limits.family.${family}`)}
                </option>
              ))}
              <option value="named">{t('limits.family.named')}</option>
            </select>
          </Field>
          <Field label={t('limits.min')}>
            <input
              className={controls.input}
              inputMode="decimal"
              value={form.min}
              onChange={(event) => set({ min: event.target.value })}
            />
          </Field>
          <Field label={t('limits.max')} error={errorFor('range', 'order')}>
            <input
              className={controls.input}
              inputMode="decimal"
              value={form.max}
              onChange={(event) => set({ max: event.target.value })}
            />
          </Field>
          <Field label={t('limits.mode')} hint={t(`limits.modeHint.${form.mode}`)}>
            <select
              className={controls.select}
              value={form.mode}
              onChange={(event) => set({ mode: event.target.value as LimitMode })}
            >
              <option value="restrict">{t('limits.modes.restrict')}</option>
              <option value="report">{t('limits.modes.report')}</option>
            </select>
          </Field>
        </div>
        {form.attributes === 'named' ? (
          <Picks
            label={t('limits.family.named')}
            items={attributeItems}
            chosen={form.names}
            onChange={(names) => set({ names })}
          />
        ) : null}
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={form.highlightObeys}
            onChange={(event) => set({ highlightObeys: event.target.checked })}
          />
          {t('limits.highlight')}
        </label>

        <p className={admin.note} role="status" data-testid="limit-preview">
          {draft && preview.data
            ? [
                t('limits.preview.stored', { count: preview.data.stored }),
                ...(preview.data.live > 0
                  ? [t('limits.preview.live', { count: preview.data.live })]
                  : []),
                ...(preview.data.unchecked > 0
                  ? [t('limits.preview.unchecked', { count: preview.data.unchecked })]
                  : []),
              ].join(' ')
            : t('limits.preview.incomplete')}
        </p>
        <div className={admin.row}>
          <span className={admin.grow} />
          <Button size="touch" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button size="touch" variant="primary" type="submit" disabled={busy}>
            {t('common.save')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** The limit of one master: a mode, a range and (grand master) whether Blackout is allowed. */
function MasterRow(props: { id: string; name: string; limit: MasterLimit | undefined }) {
  const { id, name, limit } = props;
  const { t } = useTranslation();
  const [min, setMin] = useState(limit?.min === undefined ? '' : formatPercent(limit.min));
  const [max, setMax] = useState(limit?.max === undefined ? '' : formatPercent(limit.max));
  const save = useCommand(masterLimitSet, { invalidate: REFRESH });
  const send = (patch: { mode?: LimitMode | 'off'; blackout?: 'allow' | 'deny' }) => {
    const mode = patch.mode ?? limit?.mode ?? 'off';
    const low = min.trim() === '' ? undefined : parsePercent(min);
    const high = max.trim() === '' ? undefined : parsePercent(max);
    if (low === null || high === null) return;
    save.mutate({
      master: id,
      limit:
        mode === 'off'
          ? null
          : {
              mode,
              ...(low === undefined ? {} : { min: low }),
              ...(high === undefined ? {} : { max: high }),
              blackout: patch.blackout ?? limit?.blackout ?? 'allow',
            },
    });
  };
  const range = (label: string, value: string, change: (text: string) => void) => (
    <Field label={label}>
      <input
        className={controls.input}
        inputMode="decimal"
        aria-label={`${name}: ${label}`}
        value={value}
        disabled={!limit}
        onChange={(event) => change(event.target.value)}
        onBlur={() => send({})}
        onKeyDown={(event) => event.key === 'Enter' && event.currentTarget.blur()}
      />
    </Field>
  );
  return (
    <li className={styles.master} data-master={id}>
      <span className={styles.ruleName}>{name}</span>
      <Field label={t('limits.mode')}>
        <select
          className={controls.select}
          aria-label={`${name}: ${t('limits.mode')}`}
          value={limit?.mode ?? 'off'}
          disabled={save.isPending}
          onChange={(event) => send({ mode: event.target.value as LimitMode | 'off' })}
        >
          <option value="off">{t('limits.modes.off')}</option>
          <option value="restrict">{t('limits.modes.restrict')}</option>
          <option value="report">{t('limits.modes.report')}</option>
        </select>
      </Field>
      {range(t('limits.min'), min, setMin)}
      {range(t('limits.max'), max, setMax)}
      {id === 'grand' ? (
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={limit?.blackout !== 'deny'}
            disabled={!limit || save.isPending}
            onChange={(event) => send({ blackout: event.target.checked ? 'allow' : 'deny' })}
          />
          {t('limits.blackout')}
        </label>
      ) : (
        <span />
      )}
    </li>
  );
}

/** Settings → Limits (docs/design/limits.md §9): what may be set on some fixtures and masters. */
function LimitsScreen() {
  const { t } = useTranslation();
  const toast = useToast();
  const limits = useLimits();
  const cuelists = useCuelists().data;
  const [editing, setEditing] = useState<LimitRule | 'new' | null>(null);
  const [deleting, setDeleting] = useState<LimitRule | null>(null);
  const [past, setPast] = useState<{ rule: LimitRule; count: number } | null>(null);

  const update = useCommand(limitUpdate, { invalidate: REFRESH });
  const remove = useCommand(limitDelete, {
    invalidate: REFRESH,
    onSuccess: () => setDeleting(null),
  });
  const fix = useCommand(complianceFix, {
    invalidate: [...REFRESH, queryKeys.presets, queryKeys.cuelists],
    onSuccess: (result) => {
      setPast(null);
      toast.push({ kind: 'success', message: t('limits.fixed', { count: result.values }) });
    },
  });

  if (limits.isPending || !limits.data) {
    return (
      <div className={panel.root}>
        <p
          className={limits.isError ? undefined : panel.muted}
          role={limits.isError ? 'alert' : undefined}
        >
          {limits.isError ? t('limits.needsShow') : t('common.loading')}
        </p>
      </div>
    );
  }
  const { rules, masters } = limits.data;
  const covers = (rule: LimitRule) =>
    [
      rule.applyTo.groupIds.length > 0 &&
        t('limits.count.groups', { count: rule.applyTo.groupIds.length }),
      rule.applyTo.fixtureIds.length > 0 &&
        t('limits.count.fixtures', { count: rule.applyTo.fixtureIds.length }),
      rule.applyTo.tags.length > 0 &&
        t('limits.count.tags', { tags: rule.applyTo.tags.join(', ') }),
    ]
      .filter(Boolean)
      .join(', ');
  const what = (rule: LimitRule) =>
    typeof rule.attributes === 'string'
      ? t(`limits.family.${rule.attributes}`)
      : rule.attributes.join(', ');

  return (
    <div className={panel.root} data-testid="limits-screen">
      <p className={admin.note}>{t('limits.intro')}</p>
      <div className={panel.toolbar}>
        <Button variant="primary" onClick={() => setEditing('new')}>
          {t('limits.add')}
        </Button>
      </div>
      {rules.length === 0 ? <p className={panel.muted}>{t('limits.none')}</p> : null}
      <ul className={styles.rules} aria-label={t('limits.title')}>
        {rules.map((rule) => (
          <li key={rule.id} className={`${styles.rule} ${rule.enabled ? '' : styles.off}`}>
            <input
              type="checkbox"
              aria-label={t('limits.enabled', { name: rule.name })}
              checked={rule.enabled}
              disabled={update.isPending}
              onChange={(event) => {
                const { id, order: _order, ...draft } = rule;
                update.mutate({
                  ruleId: id,
                  rule: { ...draft, enabled: event.target.checked },
                });
              }}
            />
            <div className={styles.ruleText}>
              <span className={styles.ruleName}>{rule.name}</span>
              <span className={styles.muted}>
                {what(rule)}: {rangeText(t, rule.constraint.min, rule.constraint.max)} ·{' '}
                {covers(rule)} · {t(`limits.modes.${rule.mode}`)}
              </span>
              {rule.notes ? <span className={styles.muted}>{rule.notes}</span> : null}
            </div>
            <Button
              aria-label={t('limits.editNamed', { name: rule.name })}
              onClick={() => setEditing(rule)}
            >
              {t('limits.editShort')}
            </Button>
            <Button
              aria-label={t('limits.deleteNamed', { name: rule.name })}
              onClick={() => setDeleting(rule)}
            >
              {t('common.delete')}
            </Button>
          </li>
        ))}
      </ul>

      <section className={admin.stack} aria-labelledby="limits-masters">
        <h3 id="limits-masters" className={admin.groupTitle}>
          {t('limits.masters')}
        </h3>
        <p className={admin.note}>{t('limits.mastersHint')}</p>
        <ul className={styles.rules}>
          {[
            { id: 'grand', name: t('limits.grand') },
            ...(cuelists ?? []).map((list) => ({ id: list.id, name: list.name })),
          ].map(({ id, name }) => {
            const limit = masters.find((m) => m.id === id);
            return (
              <MasterRow
                key={`${id}:${limit?.min ?? ''}:${limit?.max ?? ''}`}
                id={id}
                name={name}
                limit={limit}
              />
            );
          })}
        </ul>
      </section>

      {editing ? (
        <RuleDialog
          rule={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(rule, stored) => {
            setEditing(null);
            if (rule.mode === 'restrict' && stored > 0) setPast({ rule, count: stored });
          }}
        />
      ) : null}
      <Modal
        open={past !== null}
        onOpenChange={(open) => !open && setPast(null)}
        title={t('limits.past.title')}
        description={t('limits.past.message', { count: past?.count ?? 0, name: past?.rule.name })}
        footer={
          <>
            <Button size="touch" onClick={() => setPast(null)}>
              {t('limits.past.later')}
            </Button>
            <Button
              size="touch"
              variant="primary"
              disabled={fix.isPending}
              onClick={() => past && fix.mutate({ ruleId: past.rule.id })}
            >
              {t('limits.past.fix')}
            </Button>
          </>
        }
      />
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={t('limits.deleteTitle')}
        message={t('limits.deleteMessage', { name: deleting?.name })}
        confirmLabel={t('common.delete')}
        danger
        busy={remove.isPending}
        onConfirm={() => deleting && remove.mutate({ ruleId: deleting.id })}
      />
    </div>
  );
}

export const adminLimitsSection = defineSection({
  group: 'admin',
  id: 'adminLimits',
  titleKey: 'limits.title',
  descriptionKey: 'limits.description',
  icon: LockIcon,
  component: LimitsScreen,
  permission: 'limits.manage',
});
