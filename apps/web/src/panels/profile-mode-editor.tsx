import { CAPABILITY_KINDS, KNOWN_ATTRIBUTES, channelByteWidth } from '@beacon/core';
import type { Capability, ChannelDef, FixtureMode } from '@beacon/core';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  capabilityProblems,
  fitFootprint,
  neededFootprint,
  nextCapability,
  withChannel,
  withNewChannel,
  withoutChannel,
} from '../lib/profile-edit.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { TrashIcon } from '../ui/rig-icons.js';
import { NumberField } from './number-field.js';
import { channelRange } from './profile-details.js';
import styles from './profile-mode-editor.module.css';

export interface ProfileModeEditorProps {
  mode: FixtureMode;
  onChange: (mode: FixtureMode) => void;
  /** Channel indexes (in `mode.channels`) that the validator flagged. */
  invalidChannels: ReadonlySet<number>;
  disabled?: boolean;
}

const DATALIST_ID = 'profile-editor-attributes';

/** Footprint, the channel table and, per channel, the table of DMX ranges. */
export function ProfileModeEditor({
  mode,
  onChange,
  invalidChannels,
  disabled,
}: ProfileModeEditorProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState<number | null>(null);
  const needed = neededFootprint(mode);
  const hasCells = (mode.cells?.length ?? 0) > 0;

  const setCapabilities = (index: number, capabilities: Capability[]) => {
    const channel = mode.channels[index];
    if (!channel) return;
    const { capabilities: _drop, ...rest } = channel;
    onChange({
      ...mode,
      channels: mode.channels.map((c, i) =>
        i === index ? (capabilities.length > 0 ? { ...rest, capabilities } : rest) : c,
      ),
    });
  };

  return (
    <div className={styles.root}>
      <datalist id={DATALIST_ID}>
        {KNOWN_ATTRIBUTES.map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>

      <div className={styles.footprint}>
        <label className={controls.label} htmlFor="profile-editor-footprint">
          {t('profileEditor.footprint')}
        </label>
        <NumberField
          id="profile-editor-footprint"
          aria-label={t('profileEditor.footprint')}
          className={styles.small}
          min={1}
          max={512}
          step={1}
          disabled={disabled}
          value={mode.footprint}
          onCommit={(value) => onChange({ ...mode, footprint: Math.trunc(value) })}
        />
        <span className={styles.muted}>
          {mode.footprint === needed
            ? t('profileEditor.footprintMatches', { count: needed })
            : t('profileEditor.footprintNeeds', { count: needed })}
        </span>
        {mode.footprint !== needed ? (
          <Button disabled={disabled} onClick={() => onChange(fitFootprint(mode))}>
            {t('profileEditor.fitFootprint')}
          </Button>
        ) : null}
      </div>

      <div className={styles.scroll}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">{t('profileEditor.col.channel')}</th>
              <th scope="col">{t('profileEditor.col.attribute')}</th>
              <th scope="col">{t('profileEditor.col.name')}</th>
              <th scope="col">{t('profileEditor.col.bits')}</th>
              <th scope="col">{t('profileEditor.col.default')}</th>
              <th scope="col">{t('profileEditor.col.mix')}</th>
              {hasCells ? <th scope="col">{t('profileEditor.col.cell')}</th> : null}
              <th scope="col">{t('profileEditor.col.ranges')}</th>
              <th scope="col">
                <span className="sr-only">{t('profileEditor.col.actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {mode.channels.map((channel, index) => {
              const caps = channel.capabilities ?? [];
              const expanded = open === index;
              const label = t('profileEditor.channelN', { n: channel.offset + 1 });
              return (
                <ChannelRows
                  key={index}
                  channel={channel}
                  index={index}
                  label={label}
                  hasCells={hasCells}
                  cells={mode.cells}
                  invalid={invalidChannels.has(index)}
                  expanded={expanded}
                  disabled={disabled}
                  colSpan={hasCells ? 9 : 8}
                  capabilityCount={caps.length}
                  onReplace={(next) => onChange(withChannel(mode, index, next))}
                  onToggle={() => setOpen(expanded ? null : index)}
                  onRemove={() => {
                    onChange(withoutChannel(mode, index));
                    setOpen(null);
                  }}
                  onCapabilities={(next) => setCapabilities(index, next)}
                />
              );
            })}
          </tbody>
        </table>
      </div>
      {mode.channels.length === 0 ? (
        <p className={styles.muted}>{t('profileEditor.noChannels')}</p>
      ) : null}
      <div>
        <Button
          disabled={disabled || (mode.footprint >= 512 && needed >= 512)}
          onClick={() => {
            onChange(withNewChannel(mode));
            setOpen(null);
          }}
        >
          {t('profileEditor.addChannel')}
        </Button>
      </div>
    </div>
  );
}

interface ChannelRowsProps {
  channel: ChannelDef;
  index: number;
  label: string;
  hasCells: boolean;
  cells: FixtureMode['cells'];
  invalid: boolean;
  expanded: boolean;
  disabled: boolean | undefined;
  colSpan: number;
  capabilityCount: number;
  onReplace: (next: ChannelDef) => void;
  onToggle: () => void;
  onRemove: () => void;
  onCapabilities: (next: Capability[]) => void;
}

function ChannelRows(props: ChannelRowsProps) {
  const { channel, label, hasCells, cells, invalid, expanded, disabled, colSpan } = props;
  const { t } = useTranslation();
  const width = channelByteWidth(channel);
  const change = (patch: Partial<ChannelDef>) => props.onReplace({ ...channel, ...patch });
  const drop = (key: 'name' | 'precedence' | 'cell') => {
    const { [key]: _removed, ...rest } = channel;
    props.onReplace(rest);
  };
  return (
    <>
      <tr data-invalid={invalid ? 'true' : undefined} data-testid={`channel-row-${props.index}`}>
        <td className={styles.channelCell}>
          <NumberField
            aria-label={t('profileEditor.channelNumber', { n: channel.offset + 1 })}
            className={styles.small}
            min={1}
            max={512}
            step={1}
            disabled={disabled}
            value={channel.offset + 1}
            onCommit={(value) => change({ offset: Math.max(0, Math.trunc(value) - 1) })}
          />
          {width > 1 ? <span className={styles.muted}>{channelRange(channel)}</span> : null}
        </td>
        <td>
          <input
            className={controls.input}
            list={DATALIST_ID}
            aria-label={t('profileEditor.attributeOf', { channel: label })}
            value={channel.attribute}
            disabled={disabled}
            maxLength={64}
            spellCheck={false}
            onChange={(event) => change({ attribute: event.target.value })}
          />
        </td>
        <td>
          <input
            className={controls.input}
            aria-label={t('profileEditor.nameOf', { channel: label })}
            value={channel.name ?? ''}
            disabled={disabled}
            maxLength={200}
            onChange={(event) => {
              const name = event.target.value;
              if (name === '') drop('name');
              else change({ name });
            }}
          />
        </td>
        <td>
          <select
            className={controls.select}
            aria-label={t('profileEditor.bitsOf', { channel: label })}
            value={channel.resolution}
            disabled={disabled}
            onChange={(event) => change({ resolution: Number(event.target.value) as 8 | 16 | 24 })}
          >
            <option value={8}>8</option>
            <option value={16}>16</option>
            <option value={24}>24</option>
          </select>
        </td>
        <td>
          <NumberField
            aria-label={t('profileEditor.defaultOf', { channel: label })}
            className={styles.small}
            min={0}
            max={100}
            step={0.1}
            disabled={disabled}
            value={Math.round(channel.default * 1000) / 10}
            onCommit={(value) => change({ default: Math.min(1, Math.max(0, value / 100)) })}
          />
        </td>
        <td>
          <select
            className={controls.select}
            aria-label={t('profileEditor.mixOf', { channel: label })}
            value={channel.precedence ?? ''}
            disabled={disabled}
            onChange={(event) => {
              const value = event.target.value;
              if (value === 'HTP' || value === 'LTP') change({ precedence: value });
              else drop('precedence');
            }}
          >
            <option value="">{t('profileEditor.mixAuto')}</option>
            <option value="HTP">{t('profileEditor.mixHtp')}</option>
            <option value="LTP">{t('profileEditor.mixLtp')}</option>
          </select>
        </td>
        {hasCells ? (
          <td>
            <select
              className={controls.select}
              aria-label={t('profileEditor.cellOf', { channel: label })}
              value={channel.cell ?? ''}
              disabled={disabled}
              onChange={(event) => {
                const value = event.target.value;
                if (value === '') drop('cell');
                else change({ cell: Number(value) });
              }}
            >
              <option value="">{t('profileEditor.cellWhole')}</option>
              {(cells ?? []).map((cell) => (
                <option key={cell.index} value={cell.index}>
                  {cell.name}
                </option>
              ))}
            </select>
          </td>
        ) : null}
        <td>
          <Button
            variant="ghost"
            aria-expanded={expanded}
            aria-label={t('profileEditor.rangesOf', {
              channel: label,
              count: props.capabilityCount,
            })}
            onClick={props.onToggle}
          >
            {props.capabilityCount === 0
              ? t('profileEditor.addRanges')
              : t('profileEditor.rangeCount', { count: props.capabilityCount })}
          </Button>
        </td>
        <td>
          <Button
            variant="ghost"
            disabled={disabled}
            aria-label={t('profileEditor.removeChannel', { channel: label })}
            onClick={props.onRemove}
          >
            <TrashIcon size={16} />
          </Button>
        </td>
      </tr>
      {expanded ? (
        <tr className={styles.capRow}>
          <td colSpan={colSpan}>
            <CapabilityEditor
              channel={channel}
              label={label}
              disabled={disabled}
              onChange={props.onCapabilities}
            />
          </td>
        </tr>
      ) : null}
    </>
  );
}

function CapabilityEditor({
  channel,
  label,
  disabled,
  onChange,
}: {
  channel: ChannelDef;
  label: string;
  disabled: boolean | undefined;
  onChange: (next: Capability[]) => void;
}) {
  const { t } = useTranslation();
  const caps = channel.capabilities ?? [];
  const max = 2 ** channel.resolution - 1;
  const problems = capabilityProblems(channel);
  const patch = (index: number, change: Partial<Capability>) =>
    onChange(caps.map((c, i) => (i === index ? { ...c, ...change } : c)));
  return (
    <div
      className={styles.caps}
      role="group"
      aria-label={t('profileEditor.rangesHeading', { channel: label })}
    >
      <p className={styles.muted}>{t('profileEditor.rangesHint', { max })}</p>
      {caps.length > 0 ? (
        <table className={styles.capTable}>
          <thead>
            <tr>
              <th scope="col">{t('profileEditor.cap.name')}</th>
              <th scope="col">{t('profileEditor.cap.kind')}</th>
              <th scope="col">{t('profileEditor.cap.from')}</th>
              <th scope="col">{t('profileEditor.cap.to')}</th>
              <th scope="col">
                <span className="sr-only">{t('profileEditor.col.actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {caps.map((cap, i) => (
              <tr key={cap.id}>
                <td>
                  <input
                    className={controls.input}
                    aria-label={t('profileEditor.cap.nameOf', { n: i + 1 })}
                    value={cap.name}
                    disabled={disabled}
                    maxLength={200}
                    onChange={(event) => patch(i, { name: event.target.value })}
                  />
                </td>
                <td>
                  <select
                    className={controls.select}
                    aria-label={t('profileEditor.cap.kindOf', { n: i + 1 })}
                    value={cap.kind}
                    disabled={disabled}
                    onChange={(event) =>
                      patch(i, { kind: event.target.value as Capability['kind'] })
                    }
                  >
                    {CAPABILITY_KINDS.map((kind) => (
                      <option key={kind} value={kind}>
                        {t(`profileEditor.capKind.${kind}`)}
                      </option>
                    ))}
                  </select>
                </td>
                <td>
                  <NumberField
                    aria-label={t('profileEditor.cap.fromOf', { n: i + 1 })}
                    className={styles.small}
                    min={0}
                    max={max}
                    step={1}
                    disabled={disabled}
                    value={cap.dmxFrom}
                    onCommit={(value) => patch(i, { dmxFrom: Math.max(0, Math.trunc(value)) })}
                  />
                </td>
                <td>
                  <NumberField
                    aria-label={t('profileEditor.cap.toOf', { n: i + 1 })}
                    className={styles.small}
                    min={0}
                    max={max}
                    step={1}
                    disabled={disabled}
                    value={cap.dmxTo}
                    onCommit={(value) => patch(i, { dmxTo: Math.max(0, Math.trunc(value)) })}
                  />
                </td>
                <td>
                  <Button
                    variant="ghost"
                    disabled={disabled}
                    aria-label={t('profileEditor.cap.remove', { n: i + 1 })}
                    onClick={() => onChange(caps.filter((_, j) => j !== i))}
                  >
                    <TrashIcon size={16} />
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {problems.length > 0 ? (
        <ul className={styles.problems}>
          {problems.slice(0, 4).map((p) => (
            <li key={`${p.kind}-${p.from}-${p.to}`}>
              {t(`profileEditor.problem.${p.kind}`, { from: p.from, to: p.to })}
            </li>
          ))}
        </ul>
      ) : null}
      <div>
        <Button
          disabled={disabled}
          onClick={() =>
            onChange([...caps, nextCapability(channel, t('profileEditor.cap.newName'))])
          }
        >
          {t('profileEditor.cap.add')}
        </Button>
      </div>
    </div>
  );
}
