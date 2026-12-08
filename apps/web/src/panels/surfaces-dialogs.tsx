import { BINDING_INPUT_KINDS } from '@beacon/core';
import type { Binding, BindingInput, BindingInputKind, LearnTarget } from '@beacon/core';
import { expandTemplatePreset } from '@beacon/surfaces';
import type { SurfaceTemplate } from '@beacon/surfaces';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  bindingApplyTemplate,
  bindingUpdate,
  surfaceCreate,
  surfaceUpdate,
} from '../api/surfaces-contract.js';
import type { Surface, SurfacePorts, SurfaceView } from '../api/surfaces-contract.js';
import { surfaceKeys } from '../api/surfaces.js';
import { timecodeKeys } from '../api/timecode.js';
import { useCommand } from '../api/use-command.js';
import { controlKey, describeGroup, groupPreview } from '../lib/surfaces.js';
import { Button } from '../ui/button.js';
import { Modal } from '../ui/dialog.js';
import { Field } from '../ui/field.js';
import controls from '../ui/controls.module.css';
import { TargetPicker } from './surfaces-learn.js';
import styles from './surfaces.module.css';

/** The template whose `portMatch` appears in a MIDI port name (case-insensitive). */
export function detectIn(
  templates: readonly SurfaceTemplate[],
  portName: string,
): SurfaceTemplate | undefined {
  const name = portName.toLowerCase();
  return templates.find((template) =>
    template.portMatch.some((match) => name.includes(match.toLowerCase())),
  );
}

/** The output port that belongs with an input: the same name, else one the template names. */
export function pairedOutput(
  outputs: readonly string[],
  input: string,
  template: SurfaceTemplate | undefined,
): string {
  if (outputs.includes(input)) return input;
  const match = template?.portMatch.map((m) => m.toLowerCase()) ?? [];
  return outputs.find((name) => match.some((m) => name.toLowerCase().includes(m))) ?? '';
}

type Kind = 'midi' | 'osc';

/** What the add-surface dialog starts with when it is opened for a particular device. */
export interface SurfacePrefill {
  name: string;
  inputName?: string | undefined;
  outputName?: string | undefined;
  templateId?: string | undefined;
}

export interface SurfaceDialogProps {
  open: boolean;
  onClose: () => void;
  ports: SurfacePorts | undefined;
  templates: readonly SurfaceTemplate[];
  /** Edit this surface instead of adding one. */
  surface?: SurfaceView | undefined;
  /** Start a new surface with these (a plugged-in device waiting to be set up). */
  prefill?: SurfacePrefill | undefined;
  onSaved: (surface: Surface, created: boolean) => void;
}

function optionalPort(text: string): number | undefined {
  return text.trim() === '' ? undefined : Number(text);
}

const validPort = (value: number | undefined): boolean =>
  value === undefined || (Number.isInteger(value) && value >= 1 && value <= 65535);

/** Add a MIDI device or OSC endpoint (or change one). */
export function SurfaceDialog(props: SurfaceDialogProps) {
  const { open, onClose, ports, templates, surface, prefill, onSaved } = props;
  const { t } = useTranslation();
  const midiUsable = ports?.midi.available ?? false;
  const editing = surface !== undefined;

  const [kind, setKind] = useState<Kind>(
    surface?.kind ?? (prefill ? 'midi' : midiUsable ? 'midi' : 'osc'),
  );
  const [name, setName] = useState(surface?.name ?? prefill?.name ?? '');
  const [nameTouched, setNameTouched] = useState(editing || prefill !== undefined);
  const [input, setInput] = useState(surface?.midi?.inputName ?? prefill?.inputName ?? '');
  const [output, setOutput] = useState(surface?.midi?.outputName ?? prefill?.outputName ?? '');
  const [templateId, setTemplateId] = useState(surface?.templateId ?? prefill?.templateId ?? '');
  const [listenPort, setListenPort] = useState(String(surface?.osc?.listenPort ?? 8000));
  const [feedbackHost, setFeedbackHost] = useState(surface?.osc?.feedbackHost ?? '');
  const [feedbackPort, setFeedbackPort] = useState(
    surface?.osc?.feedbackPort !== undefined ? String(surface.osc.feedbackPort) : '',
  );
  const [mtcIn, setMtcIn] = useState(surface?.mtcIn ?? false);
  const [submitted, setSubmitted] = useState(false);

  // Fall back to OSC when the ports arrive and MIDI turns out to be unusable.
  useEffect(() => {
    if (!editing && ports && !ports.midi.available) setKind('osc');
  }, [editing, ports]);

  const done = (saved: Surface) => {
    onSaved(saved, !editing);
    onClose();
  };
  // A surface that starts or stops sending MTC adds or removes a timecode source.
  const invalidate = [surfaceKeys.list, timecodeKeys.sources];
  const create = useCommand(surfaceCreate, { invalidate, onSuccess: done });
  const update = useCommand(surfaceUpdate, { invalidate, onSuccess: done });

  const pickInput = (portName: string) => {
    setInput(portName);
    const detected = detectIn(templates, portName);
    if (!editing) {
      setTemplateId(detected?.id ?? '');
      if (!nameTouched) setName(detected?.name ?? portName);
      setOutput(pairedOutput(ports?.midi.outputs ?? [], portName, detected));
    }
  };

  const template = templates.find((candidate) => candidate.id === templateId);
  const detected = input ? detectIn(templates, input) : undefined;
  const listen = Number(listenPort);
  const feedbackNumber = optionalPort(feedbackPort);
  const problems = {
    name: name.trim() === '',
    input: kind === 'midi' && input === '',
    listen: kind === 'osc' && !(Number.isInteger(listen) && listen >= 1 && listen <= 65535),
    feedbackPort: kind === 'osc' && !validPort(feedbackNumber),
    feedbackHost: kind === 'osc' && feedbackNumber !== undefined && feedbackHost.trim() === '',
  };
  const invalid = Object.values(problems).some(Boolean);
  const busy = create.isPending || update.isPending;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (invalid) return;
    const midi =
      kind === 'midi' ? { inputName: input, ...(output ? { outputName: output } : {}) } : undefined;
    const osc =
      kind === 'osc'
        ? {
            listenPort: listen,
            ...(feedbackHost.trim() ? { feedbackHost: feedbackHost.trim() } : {}),
            ...(feedbackNumber !== undefined ? { feedbackPort: feedbackNumber } : {}),
          }
        : undefined;
    if (surface) {
      update.mutate({
        surfaceId: surface.id,
        name: name.trim(),
        templateId: templateId === '' ? null : templateId,
        ...(midi ? { midi, mtcIn } : {}),
        ...(osc ? { osc } : {}),
      });
    } else {
      create.mutate({
        name: name.trim(),
        kind,
        ...(templateId ? { templateId } : {}),
        ...(midi ? { midi, ...(mtcIn ? { mtcIn: true } : {}) } : {}),
        ...(osc ? { osc } : {}),
        enabled: true,
      });
    }
  };

  const knownInput = input === '' || (ports?.midi.inputs.includes(input) ?? false);
  const knownOutput = output === '' || (ports?.midi.outputs.includes(output) ?? false);

  return (
    <Modal
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={editing ? t('surfaces.dialog.editTitle') : t('surfaces.dialog.addTitle')}
      wide
    >
      <form onSubmit={submit} noValidate className={styles.form}>
        <div role="radiogroup" aria-label={t('surfaces.dialog.kind')} className={styles.row}>
          <label className={controls.checkbox}>
            <input
              type="radio"
              name="surface-kind"
              checked={kind === 'midi'}
              disabled={editing || !midiUsable}
              onChange={() => setKind('midi')}
            />
            {t('surfaces.kind.midi')}
          </label>
          <label className={controls.checkbox}>
            <input
              type="radio"
              name="surface-kind"
              checked={kind === 'osc'}
              disabled={editing}
              onChange={() => setKind('osc')}
            />
            {t('surfaces.kind.osc')}
          </label>
        </div>

        {kind === 'midi' ? (
          <>
            {!midiUsable ? (
              <p className={styles.warning} role="status">
                {t('surfaces.dialog.midiOff')}
              </p>
            ) : null}
            <Field
              label={t('surfaces.dialog.input')}
              error={submitted && problems.input ? t('surfaces.dialog.inputRequired') : undefined}
            >
              <select
                className={controls.select}
                value={input}
                disabled={!midiUsable && !editing}
                onChange={(event) => pickInput(event.target.value)}
              >
                <option value="">{t('surfaces.dialog.choosePort')}</option>
                {ports?.midi.inputs.map((port) => (
                  <option key={port} value={port}>
                    {port}
                  </option>
                ))}
                {!knownInput ? <option value={input}>{input}</option> : null}
              </select>
            </Field>
            {detected && !editing ? (
              <p className={styles.note} role="status">
                {t('surfaces.dialog.detected', { name: detected.name })}
              </p>
            ) : null}
            <div>
              <label className={controls.checkbox}>
                <input
                  type="checkbox"
                  checked={mtcIn}
                  onChange={(event) => setMtcIn(event.target.checked)}
                />
                {t('surfaces.dialog.mtcIn')}
              </label>
              <p className={styles.note}>{t('surfaces.dialog.mtcInHint')}</p>
            </div>
            <Field label={t('surfaces.dialog.output')} hint={t('surfaces.dialog.outputHint')}>
              <select
                className={controls.select}
                value={output}
                disabled={!midiUsable && !editing}
                onChange={(event) => setOutput(event.target.value)}
              >
                <option value="">{t('surfaces.dialog.noOutput')}</option>
                {ports?.midi.outputs.map((port) => (
                  <option key={port} value={port}>
                    {port}
                  </option>
                ))}
                {!knownOutput ? <option value={output}>{output}</option> : null}
              </select>
            </Field>
          </>
        ) : (
          <div className={styles.formGrid}>
            <Field
              label={t('surfaces.dialog.listenPort')}
              hint={t('surfaces.dialog.listenHint')}
              error={submitted && problems.listen ? t('surfaces.dialog.portInvalid') : undefined}
            >
              <input
                className={controls.input}
                type="number"
                min={1}
                max={65535}
                value={listenPort}
                onChange={(event) => setListenPort(event.target.value)}
              />
            </Field>
            <Field
              label={t('surfaces.dialog.feedbackHost')}
              hint={t('surfaces.dialog.feedbackHint')}
              error={
                submitted && problems.feedbackHost ? t('surfaces.dialog.hostRequired') : undefined
              }
            >
              <input
                className={controls.input}
                value={feedbackHost}
                placeholder="192.168.1.60"
                spellCheck={false}
                onChange={(event) => setFeedbackHost(event.target.value)}
              />
            </Field>
            <Field
              label={t('surfaces.dialog.feedbackPort')}
              error={
                submitted && problems.feedbackPort ? t('surfaces.dialog.portInvalid') : undefined
              }
            >
              <input
                className={controls.input}
                type="number"
                min={1}
                max={65535}
                value={feedbackPort}
                onChange={(event) => setFeedbackPort(event.target.value)}
              />
            </Field>
          </div>
        )}

        <Field label={t('surfaces.dialog.template')} hint={t('surfaces.dialog.templateHint')}>
          <select
            className={controls.select}
            value={templateId}
            onChange={(event) => setTemplateId(event.target.value)}
          >
            <option value="">{t('surfaces.dialog.noTemplate')}</option>
            {templates.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.name}
              </option>
            ))}
          </select>
        </Field>
        {template && !template.verified ? (
          <p className={styles.note}>{t('surfaces.dialog.unverified')}</p>
        ) : null}

        <Field
          label={t('surfaces.dialog.name')}
          error={submitted && problems.name ? t('surfaces.dialog.nameRequired') : undefined}
        >
          <input
            className={controls.input}
            value={name}
            maxLength={200}
            autoComplete="off"
            onChange={(event) => {
              setNameTouched(true);
              setName(event.target.value);
            }}
          />
        </Field>

        <div className={styles.row}>
          <span className={styles.grow} />
          <Button size="touch" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button size="touch" variant="primary" type="submit" disabled={busy}>
            {editing ? t('common.save') : t('surfaces.dialog.add')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

// ---- apply a template preset ---------------------------------------------------------------

export interface PresetDialogProps {
  open: boolean;
  onClose: () => void;
  surface: SurfaceView;
  templates: readonly SurfaceTemplate[];
  onApplied: (bindings: Binding[]) => void;
}

/** Choose a preset of a template, see what it would create, add it or replace the bindings. */
export function PresetDialog(props: PresetDialogProps) {
  const { open, onClose, surface, templates, onApplied } = props;
  const { t } = useTranslation();
  const [templateId, setTemplateId] = useState(surface.templateId ?? templates[0]?.id ?? '');
  const template = templates.find((candidate) => candidate.id === templateId);
  const [presetId, setPresetId] = useState('');
  const preset =
    template?.presets.find((candidate) => candidate.id === presetId) ?? template?.presets[0];
  const [optionValues, setOptionValues] = useState<Record<string, string>>({});
  const [replace, setReplace] = useState(false);

  const apply = useCommand(bindingApplyTemplate, {
    invalidate: [surfaceKeys.list],
    onSuccess: (result) => {
      onApplied(result.bindings);
      onClose();
    },
  });

  const numbers = useMemo(() => {
    const out: Record<string, number> = {};
    for (const [key, spec] of Object.entries(preset?.options ?? {})) {
      const text = optionValues[key];
      out[key] = text === undefined || text === '' ? spec.default : Number(text);
    }
    return out;
  }, [preset, optionValues]);
  const optionsValid = Object.values(numbers).every(
    (n) => Number.isFinite(n) && Number.isInteger(n),
  );

  const preview = useMemo(() => {
    if (!template || !preset || !optionsValid) return null;
    try {
      const drafts = expandTemplatePreset(template, {
        presetId: preset.id,
        options: numbers,
        surfaceId: surface.id,
      });
      return { drafts, groups: groupPreview(drafts), error: null };
    } catch (error) {
      return {
        drafts: [],
        groups: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }, [template, preset, numbers, optionsValid, surface.id]);

  const taken = new Set(surface.bindings.map((binding) => controlKey(binding.input)));
  const overlap = preview ? preview.drafts.filter((d) => taken.has(controlKey(d.input))).length : 0;

  const submit = () => {
    if (!template || !preset || !preview || preview.error) return;
    apply.mutate({
      surfaceId: surface.id,
      templateId: template.id,
      presetId: preset.id,
      ...(Object.keys(numbers).length > 0 ? { options: numbers } : {}),
      replace,
    });
  };

  return (
    <Modal
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={t('surfaces.preset.title', { name: surface.name })}
      description={t('surfaces.preset.intro')}
      wide
      footer={
        <>
          <Button size="touch" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            size="touch"
            variant="primary"
            disabled={
              apply.isPending || !preview || preview.error !== null || preview.drafts.length === 0
            }
            onClick={submit}
          >
            {replace ? t('surfaces.preset.replace') : t('surfaces.preset.add')}
          </Button>
        </>
      }
    >
      <div className={styles.form}>
        <Field label={t('surfaces.preset.template')}>
          <select
            className={controls.select}
            value={templateId}
            onChange={(event) => {
              setTemplateId(event.target.value);
              setPresetId('');
              setOptionValues({});
            }}
          >
            {templates.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.name}
              </option>
            ))}
          </select>
        </Field>
        {template ? (
          <Field label={t('surfaces.preset.preset')} hint={preset?.description}>
            <select
              className={controls.select}
              value={preset?.id ?? ''}
              onChange={(event) => {
                setPresetId(event.target.value);
                setOptionValues({});
              }}
            >
              {template.presets.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.name}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        {template && !template.verified ? (
          <p className={styles.note}>{t('surfaces.dialog.unverified')}</p>
        ) : null}
        {Object.entries(preset?.options ?? {}).map(([key, spec]) => (
          <Field
            key={key}
            label={t('surfaces.preset.option', { name: key })}
            {...(spec.description ? { hint: spec.description } : {})}
          >
            <input
              className={controls.input}
              type="number"
              step={1}
              value={optionValues[key] ?? String(spec.default)}
              onChange={(event) => setOptionValues({ ...optionValues, [key]: event.target.value })}
            />
          </Field>
        ))}

        <fieldset className={styles.fieldset}>
          <legend className={controls.label}>{t('surfaces.preset.mode')}</legend>
          <label className={controls.checkbox}>
            <input
              type="radio"
              name="preset-mode"
              checked={!replace}
              onChange={() => setReplace(false)}
            />
            {t('surfaces.preset.modeAdd')}
          </label>
          <label className={controls.checkbox}>
            <input
              type="radio"
              name="preset-mode"
              checked={replace}
              onChange={() => setReplace(true)}
            />
            {t('surfaces.preset.modeReplace', { count: surface.bindings.length })}
          </label>
        </fieldset>

        <section aria-label={t('surfaces.preset.previewTitle')} className={styles.preview}>
          <h3 className={styles.subtitle}>{t('surfaces.preset.previewTitle')}</h3>
          {preview?.error ? (
            <p className={styles.problem} role="alert">
              {preview.error}
            </p>
          ) : preview ? (
            <>
              <p className={styles.note} data-testid="preset-summary">
                {t('surfaces.preset.previewCount', { count: preview.drafts.length })}
              </p>
              <ul className={styles.previewList}>
                {preview.groups.map((group) => (
                  <li key={group.key}>
                    <span>{describeGroup(t, group)}</span>
                    <span className={styles.muted}>
                      {t('surfaces.preset.controls', { count: group.count })} ·{' '}
                      {t(`surfaces.behavior.${group.behavior}`)}
                    </span>
                  </li>
                ))}
              </ul>
              {!replace && overlap > 0 ? (
                <p className={styles.warning} role="status">
                  {t('surfaces.preset.overlap', { count: overlap })}
                </p>
              ) : null}
              {replace && surface.bindings.length > 0 ? (
                <p className={styles.warning} role="status">
                  {t('surfaces.preset.replaceWarning', { count: surface.bindings.length })}
                </p>
              ) : null}
            </>
          ) : null}
        </section>
      </div>
    </Modal>
  );
}

// ---- edit a binding ------------------------------------------------------------------------

export interface BindingDialogProps {
  binding: Binding | null;
  onClose: () => void;
}

function numberOrUndefined(text: string): number | undefined {
  return text.trim() === '' ? undefined : Number(text);
}

/** Change what a binding listens to and what it does. */
export function BindingDialog({ binding, onClose }: BindingDialogProps) {
  const { t } = useTranslation();
  return (
    <Modal
      open={binding !== null}
      onOpenChange={(next) => !next && onClose()}
      title={t('surfaces.binding.editTitle')}
      wide
    >
      {binding ? <BindingForm key={binding.id} binding={binding} onClose={onClose} /> : null}
    </Modal>
  );
}

function BindingForm({ binding, onClose }: { binding: Binding; onClose: () => void }) {
  const { t } = useTranslation();
  const [kind, setKind] = useState<BindingInputKind>(binding.input.kind);
  const [channel, setChannel] = useState(binding.input.channel?.toString() ?? '');
  const [number, setNumber] = useState(binding.input.number?.toString() ?? '');
  const [address, setAddress] = useState(binding.input.address ?? '');
  const [target, setTarget] = useState<LearnTarget | null>(null);
  const onTarget = useCallback((next: LearnTarget | null) => setTarget(next), []);
  const update = useCommand(bindingUpdate, { invalidate: [surfaceKeys.list], onSuccess: onClose });

  const midi = kind.startsWith('midi');
  const needsNumber =
    kind === 'midi-note' ||
    kind === 'midi-note-off' ||
    kind === 'midi-cc' ||
    kind === 'midi-program';
  const channelValue = numberOrUndefined(channel);
  const numberValue = numberOrUndefined(number);
  const inputError =
    (midi &&
      channelValue !== undefined &&
      !(Number.isInteger(channelValue) && channelValue >= 1 && channelValue <= 16)) ||
    (needsNumber &&
      !(
        numberValue !== undefined &&
        Number.isInteger(numberValue) &&
        numberValue >= 0 &&
        numberValue <= 127
      )) ||
    (!midi && address.trim() === '');

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!target || inputError) return;
    const input: BindingInput = {
      kind,
      ...(midi && channelValue !== undefined ? { channel: channelValue } : {}),
      ...(needsNumber && numberValue !== undefined ? { number: numberValue } : {}),
      ...(!midi ? { address: address.trim() } : {}),
    };
    update.mutate({
      bindingId: binding.id,
      input,
      command: target.command,
      args: target.args,
      behavior: target.behavior,
    });
  };

  return (
    <form onSubmit={save} noValidate className={styles.form}>
      <div className={styles.formGrid}>
        <Field label={t('surfaces.binding.kind')}>
          <select
            className={controls.select}
            value={kind}
            onChange={(event) => setKind(event.target.value as BindingInputKind)}
          >
            {BINDING_INPUT_KINDS.map((candidate) => (
              <option key={candidate} value={candidate}>
                {t(`surfaces.binding.kinds.${candidate}`)}
              </option>
            ))}
          </select>
        </Field>
        {midi ? (
          <Field label={t('surfaces.binding.channel')} hint={t('surfaces.binding.channelHint')}>
            <input
              className={controls.input}
              type="number"
              min={1}
              max={16}
              value={channel}
              onChange={(event) => setChannel(event.target.value)}
            />
          </Field>
        ) : null}
        {needsNumber ? (
          <Field label={t('surfaces.binding.number')}>
            <input
              className={controls.input}
              type="number"
              min={0}
              max={127}
              value={number}
              onChange={(event) => setNumber(event.target.value)}
            />
          </Field>
        ) : null}
        {!midi ? (
          <Field label={t('surfaces.binding.address')}>
            <input
              className={controls.input}
              value={address}
              spellCheck={false}
              onChange={(event) => setAddress(event.target.value)}
            />
          </Field>
        ) : null}
      </div>
      <TargetPicker
        initial={{ command: binding.command, args: binding.args, behavior: binding.behavior }}
        onChange={onTarget}
      />
      <div className={styles.row}>
        <span className={styles.grow} />
        <Button size="touch" onClick={onClose}>
          {t('common.cancel')}
        </Button>
        <Button
          size="touch"
          variant="primary"
          type="submit"
          disabled={update.isPending || !target || inputError}
        >
          {t('common.save')}
        </Button>
      </div>
    </form>
  );
}
