import {
  COLOR_TOLERANCES,
  attributeFamily,
  complianceFix,
  limitCreate,
  limitDelete,
  limitUpdate,
  masterLimitSet,
} from '@beacon/core';
import type {
  CapabilityKind,
  ColorTolerance,
  LimitColor,
  LimitFamily,
  LimitFunction,
  LimitKind,
  LimitMode,
  LimitRule,
  LimitRuleDraft,
  MasterLimit,
} from '@beacon/core';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';
import { useLimits } from '../api/limits.js';
import { useCuelists, useGroups, usePresetCategories } from '../api/program.js';
import { useFixtures, useProfiles } from '../api/rig-queries.js';
import { useClient } from '../api/session.js';
import { useCommand } from '../api/use-command.js';
import type { T } from '../i18n/index.js';
import { queryKeys } from '../lib/changes.js';
import { COLOR_SWATCHES } from '../lib/color-math.js';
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
const KINDS: readonly LimitKind[] = ['range', 'colors', 'notColors', 'capabilities', 'presetsOnly'];
/** What a rule of a kind can cover as a whole; a single one is not asked for. */
const FAMILIES: Readonly<Record<LimitKind, readonly LimitFamily[]>> = {
  range: ['Intensity', 'Position', 'Beam'],
  colors: ['Color'],
  notColors: ['Color'],
  capabilities: ['All'],
  presetsOnly: ['Intensity', 'Color', 'Position', 'Beam', 'All'],
};
/** Kinds of function to forbid as a whole. */
const FUNCTION_KINDS = ['strobe', 'effect', 'macro', 'rotation', 'reset'] as const;
type FunctionKind = (typeof FUNCTION_KINDS)[number];
const isFunctionKind = (kind: CapabilityKind): kind is FunctionKind =>
  (FUNCTION_KINDS as readonly string[]).includes(kind);

/** A function as an id for a checkbox, and back. */
const functionId = (f: LimitFunction): string =>
  JSON.stringify('kind' in f ? [f.kind] : [f.attribute, f.name]);
const functionOf = (id: string): LimitFunction => {
  const [first = '', name] = JSON.parse(id) as string[];
  return name === undefined ? { kind: first as CapabilityKind } : { attribute: first, name };
};
const functionName = (t: T, f: LimitFunction): string =>
  'kind' in f
    ? isFunctionKind(f.kind)
      ? t(`limits.functions.kind.${f.kind}`)
      : f.kind
    : `${f.name} (${f.attribute})`;

/** What a rule allows, in words. */
function ruleText(t: T, rule: LimitRule): string {
  const { constraint } = rule;
  switch (constraint.kind) {
    case 'range':
      return rangeText(t, constraint.min, constraint.max);
    case 'colors':
      return t('limits.summary.colors', {
        colors: constraint.allowed.map((c) => c.name).join(', '),
      });
    case 'notColors':
      return t('limits.summary.notColors', {
        colors: constraint.forbidden.map((c) => c.name).join(', '),
      });
    case 'capabilities':
      return t('limits.summary.capabilities', {
        functions: constraint.forbidden.map((f) => functionName(t, f)).join(', '),
      });
    case 'presetsOnly':
      return t('limits.summary.presetsOnly');
  }
}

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
  kind: LimitKind;
  colors: readonly LimitColor[];
  tolerance: ColorTolerance;
  /** Ids of {@link functionId}. */
  functions: ReadonlySet<string>;
  categories: ReadonlySet<string>;
  approved: boolean;
}

function formOf(rule: LimitRule | null): Form {
  const constraint = rule?.constraint;
  const range = constraint?.kind === 'range' ? constraint : undefined;
  const colors =
    constraint?.kind === 'colors'
      ? constraint.allowed
      : constraint?.kind === 'notColors'
        ? constraint.forbidden
        : [];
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
    kind: constraint?.kind ?? 'range',
    colors,
    tolerance: constraint && 'tolerance' in constraint ? constraint.tolerance : 'close',
    functions: new Set(
      constraint?.kind === 'capabilities' ? constraint.forbidden.map(functionId) : [],
    ),
    categories: new Set(constraint?.kind === 'presetsOnly' ? constraint.categories : []),
    approved: rule?.approvedPresetsMayExceed ?? false,
  };
}

type Problem = 'name' | 'covers' | 'names' | 'range' | 'order' | 'colors' | 'functions';

/** What the rule says, or what is still missing. */
function constraintOf(form: Form): LimitRuleDraft['constraint'] | Problem {
  switch (form.kind) {
    case 'colors':
    case 'notColors': {
      if (form.colors.length === 0 || form.colors.some((c) => c.name.trim() === '')) {
        return 'colors';
      }
      const list = form.colors.map((c) => ({ ...c, name: c.name.trim() }));
      const { tolerance } = form;
      return form.kind === 'colors'
        ? { kind: 'colors', allowed: list, tolerance }
        : { kind: 'notColors', forbidden: list, tolerance };
    }
    case 'capabilities':
      return form.functions.size === 0
        ? 'functions'
        : { kind: 'capabilities', forbidden: [...form.functions].map(functionOf) };
    case 'presetsOnly':
      return {
        kind: 'presetsOnly',
        ...(form.categories.size > 0 ? { categories: [...form.categories] } : {}),
      };
    case 'range': {
      const read = (text: string): number | null | undefined =>
        text.trim() === '' ? undefined : parsePercent(text);
      const min = read(form.min);
      const max = read(form.max);
      if (min === null || max === null || (min === undefined && max === undefined)) return 'range';
      if ((min ?? 0) > (max ?? 1)) return 'order';
      return {
        kind: 'range',
        ...(min === undefined ? {} : { min }),
        ...(max === undefined ? {} : { max }),
      };
    }
  }
}

/** The rule a form describes, or what is still wrong with it. Exported for tests. */
export function draftOf(form: Form): { draft: LimitRuleDraft } | { problem: Problem } {
  const tags = form.tags
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);
  if (form.name.trim() === '') return { problem: 'name' };
  if (form.fixtureIds.size + form.groupIds.size + tags.length === 0) return { problem: 'covers' };
  if (form.attributes === 'named' && form.names.size === 0) return { problem: 'names' };
  const constraint = constraintOf(form);
  if (typeof constraint === 'string') return { problem: constraint };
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
      constraint,
      approvedPresetsMayExceed: form.approved && form.kind !== 'presetsOnly',
      highlightObeys: form.highlightObeys,
      ...(form.notes.trim() ? { notes: form.notes.trim() } : {}),
    },
  };
}

const previewSchema = z.object({
  stored: z.number(),
  live: z.number(),
  unchecked: z.number(),
  fixable: z.number(),
});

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

/** The colors a rule is about: a color and a name each. */
function ColorList(props: {
  title: string;
  colors: readonly LimitColor[];
  error: string | undefined;
  onChange: (next: readonly LimitColor[]) => void;
}) {
  const { title, colors, error, onChange } = props;
  const { t } = useTranslation();
  const change = (index: number, patch: Partial<LimitColor>) =>
    onChange(colors.map((c, i) => (i === index ? { ...c, ...patch } : c)));
  return (
    <fieldset className={styles.covers}>
      <legend className={controls.label}>{title}</legend>
      {colors.map((color, index) => (
        <div key={index} className={styles.colorRow}>
          <input
            type="color"
            className={styles.colorPick}
            aria-label={`${t('limits.colors.pick')} ${index + 1}`}
            value={color.hex}
            onChange={(event) => change(index, { hex: event.target.value })}
          />
          <input
            className={controls.input}
            aria-label={`${t('limits.colors.name')} ${index + 1}`}
            value={color.name}
            maxLength={200}
            onChange={(event) => change(index, { name: event.target.value })}
          />
          <Button
            aria-label={t('limits.colors.remove', { name: color.name })}
            onClick={() => onChange(colors.filter((_, i) => i !== index))}
          >
            {t('limits.colors.removeShort')}
          </Button>
        </div>
      ))}
      <div className={styles.quickColors}>
        {COLOR_SWATCHES.filter((s) => !colors.some((c) => c.hex === s.hex)).map((swatch) => {
          const name = t(`programmer.swatch.${swatch.key}`);
          return (
            <button
              key={swatch.key}
              type="button"
              className={styles.quickColor}
              style={{ background: swatch.hex }}
              aria-label={t('limits.colors.quick', { name })}
              title={t('limits.colors.quick', { name })}
              onClick={() => onChange([...colors, { name, hex: swatch.hex }])}
            />
          );
        })}
        <Button
          onClick={() =>
            onChange([
              ...colors,
              { name: t('limits.colors.new', { n: colors.length + 1 }), hex: '#ffd9a0' },
            ])
          }
        >
          {t('limits.colors.add')}
        </Button>
      </div>
      {error ? (
        <p className={controls.error} role="alert">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}

function RuleDialog(props: {
  rule: LimitRule | null;
  onClose: () => void;
  onSaved: (rule: LimitRule, past: { stored: number; fixable: number }) => void;
}) {
  const { rule, onClose, onSaved } = props;
  const { t } = useTranslation();
  const [form, setForm] = useState<Form>(() => formOf(rule));
  const [search, setSearch] = useState('');
  const [findFunction, setFindFunction] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const fixtures = useFixtures().data;
  const groups = useGroups().data;
  const profiles = useProfiles().data;
  const categories = usePresetCategories().data;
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

  const functionItems = useMemo(() => {
    const found = new Map<string, string>();
    const add = (f: LimitFunction) => found.set(functionId(f), functionName(t, f));
    for (const kind of FUNCTION_KINDS) add({ kind });
    for (const id of form.functions) add(functionOf(id));
    const named = new Map<string, LimitFunction>();
    for (const profile of profiles ?? []) {
      for (const mode of profile.modes) {
        for (const { attribute, capabilities } of mode.channels) {
          for (const { name, kind } of capabilities ?? []) {
            if (kind === 'open' || kind === 'closed') continue;
            const f = { attribute: attribute.split('.')[0] ?? attribute, name };
            named.set(functionId(f), f);
          }
        }
      }
    }
    for (const f of [...named.values()].sort((a, b) =>
      functionName(t, a).localeCompare(functionName(t, b)),
    )) {
      add(f);
    }
    return [...found].map(([id, name]) => ({ id, name }));
    // The chosen ones only matter when the dialog opens.
  }, [profiles, t]);
  const shownFunctions = functionItems.filter(({ name }) =>
    name.toLowerCase().includes(findFunction.trim().toLowerCase()),
  );

  const done = (saved: LimitRule) => {
    const { stored = 0, fixable = 0 } = (saved.enabled && preview.data) || {};
    onSaved(saved, { stored, fixable });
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

        <Field label={t('limits.kind.label')} hint={t(`limits.kindHint.${form.kind}`)}>
          <select
            className={controls.select}
            value={form.kind}
            onChange={(event) => {
              const kind = event.target.value as LimitKind;
              const fits =
                form.attributes === 'named'
                  ? kind === 'range' || kind === 'presetsOnly'
                  : FAMILIES[kind].includes(form.attributes);
              const [first = 'Intensity'] = FAMILIES[kind];
              set({ kind, ...(fits ? {} : { attributes: first }) });
            }}
          >
            {KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {t(`limits.kind.${kind}`)}
              </option>
            ))}
          </select>
        </Field>
        {form.kind === 'colors' || form.kind === 'notColors' ? (
          <ColorList
            title={t(form.kind === 'colors' ? 'limits.colors.title' : 'limits.functions.title')}
            colors={form.colors}
            error={errorFor('colors')}
            onChange={(colors) => set({ colors })}
          />
        ) : null}
        {form.kind === 'capabilities' ? (
          <fieldset className={styles.covers}>
            <legend className={controls.label}>{t('limits.functions.title')}</legend>
            <input
              className={controls.input}
              type="search"
              aria-label={t('limits.functions.find')}
              placeholder={t('limits.functions.find')}
              value={findFunction}
              onChange={(event) => setFindFunction(event.target.value)}
            />
            <Picks
              label={t('limits.functions.title')}
              items={shownFunctions}
              chosen={form.functions}
              onChange={(functions) => set({ functions })}
            />
            {errorFor('functions') ? (
              <p className={controls.error} role="alert">
                {errorFor('functions')}
              </p>
            ) : null}
          </fieldset>
        ) : null}
        <div className={styles.two}>
          {FAMILIES[form.kind].length > 1 ? (
            <Field label={t('limits.what')} error={errorFor('names')}>
              <select
                className={controls.select}
                value={form.attributes}
                onChange={(event) => set({ attributes: event.target.value as Form['attributes'] })}
              >
                {FAMILIES[form.kind].map((family) => (
                  <option key={family} value={family}>
                    {t(`limits.family.${family}`)}
                  </option>
                ))}
                <option value="named">{t('limits.family.named')}</option>
              </select>
            </Field>
          ) : null}
          {form.kind === 'colors' || form.kind === 'notColors' ? (
            <Field label={t('limits.tolerance.label')}>
              <select
                className={controls.select}
                value={form.tolerance}
                onChange={(event) => set({ tolerance: event.target.value as ColorTolerance })}
              >
                {COLOR_TOLERANCES.map((tolerance) => (
                  <option key={tolerance} value={tolerance}>
                    {t(`limits.tolerance.${tolerance}`)}
                  </option>
                ))}
              </select>
            </Field>
          ) : null}
          {form.kind === 'range' ? (
            <>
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
            </>
          ) : null}
          <Field
            label={t('limits.mode')}
            hint={
              form.mode === 'restrict' && form.kind !== 'range'
                ? t('limits.modeHintKeep')
                : t(`limits.modeHint.${form.mode}`)
            }
          >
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
        {form.kind === 'presetsOnly' ? (
          <fieldset className={styles.covers}>
            <legend className={controls.label}>{t('limits.categories')}</legend>
            <Picks
              label={t('limits.categories')}
              items={categories ?? []}
              chosen={form.categories}
              onChange={(next) => set({ categories: next })}
            />
          </fieldset>
        ) : (
          <label className={controls.checkbox}>
            <input
              type="checkbox"
              checked={form.approved}
              onChange={(event) => set({ approved: event.target.checked })}
            />
            {t('limits.approved')}
          </label>
        )}
        {form.kind !== 'capabilities' && form.kind !== 'presetsOnly' ? (
          <label className={controls.checkbox}>
            <input
              type="checkbox"
              checked={form.highlightObeys}
              onChange={(event) => set({ highlightObeys: event.target.checked })}
            />
            {t('limits.highlight')}
          </label>
        ) : null}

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
  const [past, setPast] = useState<{ rule: LimitRule; count: number; fixable: number } | null>(
    null,
  );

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
                {what(rule)}: {ruleText(t, rule)} · {covers(rule)} ·{' '}
                {t(`limits.modes.${rule.mode}`)}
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
          onSaved={(rule, { stored, fixable }) => {
            setEditing(null);
            if (rule.mode === 'restrict' && stored > 0) setPast({ rule, count: stored, fixable });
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
              disabled={fix.isPending || past?.fixable === 0}
              title={past?.fixable === 0 ? t('limits.past.cannotFix') : undefined}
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
