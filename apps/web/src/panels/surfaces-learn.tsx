import type { BindingBehavior, LearnTarget } from '@beacon/core';
import { BINDING_BEHAVIORS, getCommandDefinition } from '@beacon/core';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCuelists } from '../api/program.js';
import { Field } from '../ui/field.js';
import controls from '../ui/controls.module.css';
import {
  FRIENDLY_TARGETS,
  argFields,
  bindableCommands,
  buildFriendlyTarget,
  composeArgs,
  friendlyFromTarget,
  valuesFromArgs,
} from '../lib/surfaces.js';
import type { ArgField, FriendlyValues } from '../lib/surfaces.js';
import styles from './surfaces.module.css';

const ADVANCED = '__advanced';

function FieldInput(props: {
  field: ArgField;
  value: string;
  onChange: (value: string) => void;
  label: string;
}) {
  const { field, value, onChange, label } = props;
  const { t } = useTranslation();
  if (field.kind === 'boolean') {
    return (
      <Field label={label}>
        <select
          className={controls.select}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">{t('surfaces.picker.unset')}</option>
          <option value="true">{t('common.yes')}</option>
          <option value="false">{t('common.no')}</option>
        </select>
      </Field>
    );
  }
  if (field.kind === 'enum') {
    return (
      <Field label={label}>
        <select
          className={controls.select}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">{t('surfaces.picker.unset')}</option>
          {field.options?.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      </Field>
    );
  }
  const numeric = field.kind === 'number' || field.kind === 'integer';
  return (
    <Field label={label}>
      <input
        className={controls.input}
        type={numeric ? 'number' : 'text'}
        value={value}
        {...(numeric && field.min !== undefined ? { min: field.min } : {})}
        {...(numeric && field.max !== undefined ? { max: field.max } : {})}
        {...(field.kind === 'number' ? { step: 'any' } : {})}
        autoComplete="off"
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}

export interface TargetPickerProps {
  /** Start from an existing binding's command (edit) instead of "GO". */
  initial?: Pick<LearnTarget, 'command' | 'args' | 'behavior'>;
  /** The chosen target, or `null` while the choice is incomplete. Called when it changes. */
  onChange: (target: LearnTarget | null) => void;
  /**
   * Offer only things that need no level (no faders) and hide the "control behavior" choice:
   * for callers that fire an action from an event instead of a physical control (ProPresenter
   * triggers). The target's behavior is always `trigger`.
   */
  triggerOnly?: boolean;
}

/**
 * "What should this control do?": a friendly list (GO, Back, Release, Master, ...) with the
 * cuelist number to fill in, and "Other command" for any registry command with a form for its
 * arguments.
 */
export function TargetPicker({ initial, onChange, triggerOnly = false }: TargetPickerProps) {
  const { t } = useTranslation();
  const cuelists = useCuelists();
  const friendlyTargets = useMemo(
    () => FRIENDLY_TARGETS.filter((entry) => !triggerOnly || entry.behavior === 'trigger'),
    [triggerOnly],
  );
  const startFriendly = initial ? friendlyFromTarget(initial) : null;
  const startAdvanced = initial && !startFriendly;

  const [choice, setChoice] = useState<string>(
    startAdvanced ? ADVANCED : (startFriendly?.target.id ?? 'go'),
  );
  const [friendly, setFriendly] = useState<FriendlyValues>(
    startFriendly?.values ?? { cuelistNumber: '1', cueNumber: '1' },
  );
  const [command, setCommand] = useState(initial?.command ?? 'cuelist.go');
  const [behavior, setBehavior] = useState<BindingBehavior>(
    triggerOnly ? 'trigger' : (initial?.behavior ?? 'trigger'),
  );
  const definition = getCommandDefinition(command);
  const form = useMemo(
    () => (definition ? argFields(definition, behavior) : { fields: [], hasExtra: false }),
    [definition, behavior],
  );
  const start = useMemo(
    () => valuesFromArgs(form.fields, initial?.args ?? {}),
    [form.fields, initial],
  );
  const [values, setValues] = useState<Record<string, string>>(startAdvanced ? start.values : {});
  const [extra, setExtra] = useState(startAdvanced ? start.extra : '');
  const [problem, setProblem] = useState<string | null>(null);

  const commands = useMemo(() => {
    const list = bindableCommands();
    // An existing binding may use a command this list leaves out; keep it selectable.
    if (definition && !list.some((def) => def.name === definition.name)) list.push(definition);
    return list;
  }, [definition]);

  const target = useMemo((): LearnTarget | null => {
    if (choice !== ADVANCED) {
      const entry = friendlyTargets.find((candidate) => candidate.id === choice);
      return entry ? buildFriendlyTarget(entry, friendly) : null;
    }
    if (!definition) return null;
    const composed = composeArgs(definition, behavior, form.fields, values, extra);
    return composed.ok ? { command, args: composed.args, behavior } : null;
  }, [
    choice,
    friendly,
    friendlyTargets,
    definition,
    behavior,
    form.fields,
    values,
    extra,
    command,
  ]);

  useEffect(() => {
    if (choice !== ADVANCED || !definition) {
      setProblem(null);
      return;
    }
    const composed = composeArgs(definition, behavior, form.fields, values, extra);
    setProblem(composed.ok ? null : composed.error);
  }, [choice, definition, behavior, form.fields, values, extra]);

  const emitted = useRef<string | null>('init');
  useEffect(() => {
    const key = JSON.stringify(target);
    if (emitted.current === key) return;
    emitted.current = key;
    onChange(target);
  }, [target, onChange]);

  const current = friendlyTargets.find((candidate) => candidate.id === choice);

  return (
    <div className={styles.picker}>
      <Field label={t('surfaces.picker.action')}>
        <select
          className={controls.select}
          value={choice}
          onChange={(event) => setChoice(event.target.value)}
        >
          {friendlyTargets.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {t(`surfaces.targets.${entry.id}`)}
            </option>
          ))}
          <option value={ADVANCED}>{t('surfaces.targets.advanced')}</option>
        </select>
      </Field>

      {current?.params.includes('cuelistNumber') ? (
        <Field label={t('surfaces.picker.cuelist')} hint={t('surfaces.picker.cuelistHint')}>
          <input
            className={controls.input}
            type="number"
            min={1}
            list="surface-cuelists"
            value={friendly.cuelistNumber}
            onChange={(event) => setFriendly({ ...friendly, cuelistNumber: event.target.value })}
          />
        </Field>
      ) : null}
      {current?.params.includes('cueNumber') ? (
        <Field label={t('surfaces.picker.cue')}>
          <input
            className={controls.input}
            value={friendly.cueNumber}
            maxLength={20}
            onChange={(event) => setFriendly({ ...friendly, cueNumber: event.target.value })}
          />
        </Field>
      ) : null}
      <datalist id="surface-cuelists">
        {(cuelists.data ?? []).map((list) => (
          <option key={list.id} value={list.number}>
            {list.name}
          </option>
        ))}
      </datalist>

      {choice === ADVANCED ? (
        <div className={styles.advanced}>
          <Field label={t('surfaces.picker.command')}>
            <select
              className={controls.select}
              value={command}
              onChange={(event) => {
                setCommand(event.target.value);
                setValues({});
                setExtra('');
              }}
            >
              {commands.map((def) => (
                <option key={def.name} value={def.name}>
                  {def.title} ({def.name})
                </option>
              ))}
            </select>
          </Field>
          {triggerOnly ? null : (
            <Field
              label={t('surfaces.picker.behavior')}
              hint={t(`surfaces.behaviorHint.${behavior}`)}
            >
              <select
                className={controls.select}
                value={behavior}
                onChange={(event) => setBehavior(event.target.value as BindingBehavior)}
              >
                {BINDING_BEHAVIORS.map((candidate) => (
                  <option key={candidate} value={candidate}>
                    {t(`surfaces.behavior.${candidate}`)}
                  </option>
                ))}
              </select>
            </Field>
          )}
          {definition ? <p className={styles.note}>{definition.description}</p> : null}
          <div className={styles.argGrid}>
            {form.fields.map((field) => (
              <FieldInput
                key={field.name}
                field={field}
                label={field.required ? `${field.name} *` : field.name}
                value={values[field.name] ?? ''}
                onChange={(value) => setValues({ ...values, [field.name]: value })}
              />
            ))}
          </div>
          {form.hasExtra ? (
            <Field label={t('surfaces.picker.extra')} hint={t('surfaces.picker.extraHint')}>
              <textarea
                className={`${controls.input} ${styles.json}`}
                rows={3}
                spellCheck={false}
                value={extra}
                onChange={(event) => setExtra(event.target.value)}
              />
            </Field>
          ) : null}
          {problem ? (
            <p className={styles.problem} role="alert">
              {problem === 'extra' ? t('surfaces.picker.extraInvalid') : problem}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
