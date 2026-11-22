import { DIMMER_CURVES, fixtureMove, fixtureUpdate } from '@beacon/core';
import type { CommandRawInput, Fixture } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { profileMap, useFixtures, useProfiles } from '../api/rig-queries.js';
import { useCan, useClient } from '../api/session.js';
import {
  commandFor,
  commonValue,
  editFor,
  formatNumber,
  parseField,
  patchSummary,
  sameTags,
} from '../lib/inspector.js';
import type { Common, FieldKey } from '../lib/inspector.js';
import { errorMessage } from '../lib/errors.js';
import { applyMovesToFixtures, rigKeys } from '../lib/rig-cache.js';
import { useFixtureSelection } from '../state/selection.js';
import controls from '../ui/controls.module.css';
import { useToast } from '../ui/toast.js';
import panel from '../ui/panel.module.css';
import { EditTargetBanner } from './edit-target-banner.js';
import { InspectorValues } from './inspector-values.js';
import { InspectorIcon } from './plan/icons.js';
import { definePanel } from './panel-definition.js';
import styles from './fixture-inspector.module.css';

const MIXED = '—';

interface CommitFieldProps {
  label: string;
  /** What the field shows now: the common value, or nothing when mixed. */
  value: string;
  mixed: boolean;
  disabled: boolean;
  type?: 'text' | 'number' | 'textarea';
  unit?: string;
  /** Validate and apply `text`; return an error message to keep the field open, or `null`. */
  onCommit: (text: string) => string | null | Promise<string | null>;
}

/** A text field that applies its value when focus leaves it or Enter is pressed. */
function CommitField({
  label,
  value,
  mixed,
  disabled,
  type = 'text',
  unit,
  onCommit,
}: CommitFieldProps) {
  const id = useId();
  const [text, setText] = useState(value);
  const [error, setError] = useState<string | null>(null);
  const focused = useRef(false);

  // Follow the data while the user is not typing.
  useEffect(() => {
    if (!focused.current) {
      setText(value);
      setError(null);
    }
  }, [value]);

  const commit = () => {
    focused.current = false;
    if (text === value) {
      setError(null);
      return;
    }
    if (mixed && text === '') return;
    const result = onCommit(text);
    if (typeof result === 'string' || result === null) setError(result);
    else void result.then(setError);
  };

  const common = {
    id,
    className: type === 'textarea' ? `${controls.input} ${styles.textarea}` : controls.input,
    value: text,
    disabled,
    placeholder: mixed ? MIXED : undefined,
    'aria-invalid': error ? true : undefined,
    'aria-describedby': error ? `${id}-error` : undefined,
    onFocus: () => {
      focused.current = true;
    },
    onBlur: commit,
  };

  return (
    <div className={controls.field}>
      <label className={controls.label} htmlFor={id}>
        {label}
        {unit ? <span className={styles.unit}> ({unit})</span> : null}
      </label>
      {type === 'textarea' ? (
        <textarea {...common} rows={3} onChange={(event) => setText(event.target.value)} />
      ) : (
        <input
          {...common}
          type="text"
          inputMode={type === 'number' ? 'decimal' : undefined}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur();
            if (event.key === 'Escape') {
              setText(value);
              setError(null);
              event.currentTarget.blur();
            }
          }}
        />
      )}
      {error ? (
        <span id={`${id}-error`} className={controls.error} role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}

function CheckField(props: {
  label: string;
  state: Common<boolean>;
  disabled: boolean;
  onChange: (value: boolean) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = props.state.mixed;
  }, [props.state.mixed]);
  return (
    <label className={controls.checkbox}>
      <input
        ref={ref}
        type="checkbox"
        checked={!props.state.mixed && props.state.value}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.target.checked)}
      />
      {props.label}
    </label>
  );
}

const sameNumber = (a: number, b: number) => Math.abs(a - b) < 1e-9;

/** Shows and edits the selected fixtures (single: every field; several: the common values). */
function FixtureInspectorPanel() {
  const { t } = useTranslation();
  const client = useClient();
  const queryClient = useQueryClient();
  const toast = useToast();
  const can = useCan();
  const canEdit = can('patch.edit');
  const fixtures = useFixtures();
  const profiles = useProfiles();
  const selection = useFixtureSelection();

  const all = fixtures.data;
  const profilesById = useMemo(() => profileMap(profiles.data), [profiles.data]);
  const selected = useMemo<Fixture[]>(() => {
    const byId = new Map<string, Fixture>((all ?? []).map((f) => [f.id, f]));
    return selection.flatMap((id) => {
      const f = byId.get(id);
      return f ? [f] : [];
    });
  }, [all, selection]);

  if (fixtures.isError) {
    return (
      <div className={panel.root}>
        <p className={panel.empty} role="alert">
          {errorMessage(t, fixtures.error)}
        </p>
      </div>
    );
  }
  if (!all) {
    return (
      <div className={panel.root}>
        <p className={panel.muted}>{t('common.loading')}</p>
      </div>
    );
  }
  if (selected.length === 0) {
    return (
      <div className={panel.root}>
        <EditTargetBanner />
        <p className={panel.empty}>{t('inspector.empty')}</p>
      </div>
    );
  }

  const ids = selected.map((f) => f.id);
  const multi = selected.length > 1;
  const disabled = !canEdit;

  /** Apply an edit to every selected fixture. Resolves to an error text to show in the field. */
  const apply = async (edit: ReturnType<typeof editFor>): Promise<string | null> => {
    const call = commandFor(edit, ids);
    try {
      if (call.name === 'fixture.update') {
        const out = await client.command(
          fixtureUpdate,
          call.input as CommandRawInput<typeof fixtureUpdate>,
        );
        queryClient.setQueryData(rigKeys.fixtures, (current: Fixture[] | undefined) => {
          if (!current) return current;
          const changed = new Map(out.fixtures.map((f) => [f.id, f]));
          return current.map((f) => changed.get(f.id) ?? f).sort((a, b) => a.number - b.number);
        });
        for (const warning of out.warnings) toast.push({ kind: 'warning', message: warning });
      } else {
        await client.command(fixtureMove, call.input as CommandRawInput<typeof fixtureMove>);
        // The show.changes echo updates the cache; patch it now so the field settles at once.
        const moves = (
          call.input as { moves: { id: string; position?: object; rotation?: object }[] }
        ).moves;
        queryClient.setQueryData(rigKeys.fixtures, (current: Fixture[] | undefined) =>
          current ? applyMovesToFixtures(current, moves) : current,
        );
      }
      return null;
    } catch (error) {
      return errorMessage(t, error);
    }
  };

  /** For controls without an inline error line: failures become a toast. */
  const applyWithToast = (edit: ReturnType<typeof editFor>) => {
    void apply(edit).then((message) => {
      if (message) toast.push({ kind: 'error', message });
    });
  };

  const parseContext = { all, selected };
  /** A text field bound to a parsed value. */
  const commitText =
    (key: FieldKey) =>
    (text: string): string | Promise<string | null> => {
      const parsed = parseField(key, text, parseContext);
      if (!parsed.ok) return t(parsed.error.key, parsed.error.params ?? {});
      return apply(editFor(key, parsed.value));
    };

  const text = <T,>(common: Common<T>, format: (value: T) => string): string =>
    common.mixed ? '' : format(common.value);

  const name = commonValue(selected, (f) => f.name);
  const number = commonValue(selected, (f) => f.number);
  const vec = (group: 'position' | 'rotation', axis: 'x' | 'y' | 'z') =>
    commonValue(selected, (f) => f[group][axis], sameNumber);
  const panOffset = commonValue(selected, (f) => f.panOffsetDeg, sameNumber);
  const tiltOffset = commonValue(selected, (f) => f.tiltOffsetDeg, sameNumber);
  const curve = commonValue(selected, (f) => f.dimmerCurve);
  const notes = commonValue(selected, (f) => f.notes ?? '');
  const tags = commonValue(selected, (f) => f.tags, sameTags);
  const profile = commonValue(selected, (f) => f.profileId);
  const mode = commonValue(selected, (f) => f.modeId);

  const first = selected[0] as Fixture;
  const profileDef = profilesById.get(first.profileId);
  const modeDef = profileDef?.modes.find((m) => m.id === first.modeId);
  const patch = multi ? null : patchSummary(first, profileDef);

  const axisLabels = { x: 'X', y: 'Y', z: 'Z' } as const;

  return (
    <div className={panel.root}>
      <EditTargetBanner />
      <header className={styles.header}>
        <h2 className={styles.title}>
          {multi
            ? t('inspector.multiTitle', { count: selected.length })
            : t('inspector.singleTitle', { number: first.number, name: first.name })}
        </h2>
        {disabled ? <span className={styles.readonly}>{t('inspector.readOnly')}</span> : null}
      </header>

      <InspectorValues selection={ids} />

      <section className={panel.section} aria-label={t('inspector.summary')}>
        <h3 className={panel.sectionTitle}>{t('inspector.summary')}</h3>
        <dl className={styles.summary}>
          <dt>{t('inspector.profile')}</dt>
          <dd>
            {profile.mixed
              ? MIXED
              : profileDef
                ? `${profileDef.manufacturer} ${profileDef.model}`
                : t('inspector.unknownProfile')}
          </dd>
          <dt>{t('inspector.mode')}</dt>
          <dd>{mode.mixed ? MIXED : (modeDef?.name ?? t('inspector.unknownProfile'))}</dd>
          <dt>{t('inspector.patch')}</dt>
          <dd>
            {multi
              ? MIXED
              : patch
                ? t('inspector.patchSummary', {
                    universe: patch.universe,
                    address: patch.address,
                    end: patch.end ?? '?',
                    footprint: patch.footprint ?? '?',
                  })
                : t('inspector.unpatched')}
          </dd>
        </dl>
      </section>

      <section className={panel.section}>
        <h3 className={panel.sectionTitle}>{t('inspector.identity')}</h3>
        <div className={styles.grid2}>
          <CommitField
            label={t('inspector.name')}
            value={text(name, String)}
            mixed={name.mixed}
            disabled={disabled}
            onCommit={commitText('name')}
          />
          {multi ? (
            <CommitField
              label={t('inspector.number')}
              value=""
              mixed
              disabled
              onCommit={() => null}
            />
          ) : (
            <CommitField
              label={t('inspector.number')}
              value={text(number, String)}
              mixed={number.mixed}
              disabled={disabled}
              type="number"
              onCommit={commitText('number')}
            />
          )}
        </div>
      </section>

      <section className={panel.section}>
        <h3 className={panel.sectionTitle}>{t('inspector.position')}</h3>
        <div className={styles.grid3}>
          {(['x', 'y', 'z'] as const).map((axis) => (
            <CommitField
              key={axis}
              label={axisLabels[axis]}
              unit="m"
              value={text(vec('position', axis), formatNumber)}
              mixed={vec('position', axis).mixed}
              disabled={disabled}
              type="number"
              onCommit={commitText(`position.${axis}`)}
            />
          ))}
        </div>
        <p className={styles.hint}>{t('inspector.positionHint')}</p>
      </section>

      <section className={panel.section}>
        <h3 className={panel.sectionTitle}>{t('inspector.rotation')}</h3>
        <div className={styles.grid3}>
          {(['x', 'y', 'z'] as const).map((axis) => (
            <CommitField
              key={axis}
              label={axisLabels[axis]}
              unit="°"
              value={text(vec('rotation', axis), formatNumber)}
              mixed={vec('rotation', axis).mixed}
              disabled={disabled}
              type="number"
              onCommit={commitText(`rotation.${axis}`)}
            />
          ))}
        </div>
        <p className={styles.hint}>{t('inspector.rotationHint')}</p>
      </section>

      <section className={panel.section}>
        <h3 className={panel.sectionTitle}>{t('inspector.movement')}</h3>
        <div className={styles.checks}>
          <CheckField
            label={t('inspector.invertPan')}
            state={commonValue(selected, (f) => f.invertPan)}
            disabled={disabled}
            onChange={(value) => applyWithToast(editFor('invertPan', value))}
          />
          <CheckField
            label={t('inspector.invertTilt')}
            state={commonValue(selected, (f) => f.invertTilt)}
            disabled={disabled}
            onChange={(value) => applyWithToast(editFor('invertTilt', value))}
          />
          <CheckField
            label={t('inspector.swapPanTilt')}
            state={commonValue(selected, (f) => f.swapPanTilt)}
            disabled={disabled}
            onChange={(value) => applyWithToast(editFor('swapPanTilt', value))}
          />
        </div>
        <div className={styles.grid2}>
          <CommitField
            label={t('inspector.panOffset')}
            unit="°"
            value={text(panOffset, formatNumber)}
            mixed={panOffset.mixed}
            disabled={disabled}
            type="number"
            onCommit={commitText('panOffsetDeg')}
          />
          <CommitField
            label={t('inspector.tiltOffset')}
            unit="°"
            value={text(tiltOffset, formatNumber)}
            mixed={tiltOffset.mixed}
            disabled={disabled}
            type="number"
            onCommit={commitText('tiltOffsetDeg')}
          />
        </div>
      </section>

      <section className={panel.section}>
        <h3 className={panel.sectionTitle}>{t('inspector.output')}</h3>
        <div className={controls.field}>
          <label className={controls.label} htmlFor="inspector-curve">
            {t('inspector.dimmerCurve')}
          </label>
          <select
            id="inspector-curve"
            className={controls.select}
            disabled={disabled}
            value={curve.mixed ? '' : curve.value}
            onChange={(event) => {
              if (event.target.value) applyWithToast(editFor('dimmerCurve', event.target.value));
            }}
          >
            {curve.mixed ? <option value="">{MIXED}</option> : null}
            {DIMMER_CURVES.map((option) => (
              <option key={option} value={option}>
                {t(`inspector.curve.${option}`)}
              </option>
            ))}
          </select>
        </div>
      </section>

      <section className={panel.section}>
        <h3 className={panel.sectionTitle}>{t('inspector.notesAndTags')}</h3>
        <CommitField
          label={t('inspector.tags')}
          value={text(tags, (value) => (value ?? []).join(', '))}
          mixed={tags.mixed}
          disabled={disabled}
          onCommit={commitText('tags')}
        />
        <p className={styles.hint}>{t('inspector.tagsHint')}</p>
        <CommitField
          label={t('inspector.notes')}
          value={text(notes, String)}
          mixed={notes.mixed}
          disabled={disabled}
          type="textarea"
          onCommit={commitText('notes')}
        />
      </section>
    </div>
  );
}

export const fixtureInspectorPanel = definePanel({
  id: 'fixtureInspector',
  titleKey: 'panels.fixtureInspector.title',
  descriptionKey: 'panels.fixtureInspector.description',
  icon: InspectorIcon,
  component: FixtureInspectorPanel,
  permission: 'show.view',
  singleton: true,
});
