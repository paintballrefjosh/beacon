import { programmerSetAttribute } from '@beacon/core';
import type { AttributeValue, Capability } from '@beacon/core';
import { useTranslation } from 'react-i18next';
import { useAllowedBand, useForbiddenFunctions, usePresetsOnly } from '../../api/limits.js';
import type { AttributeControl } from '../../lib/programmer-model.js';
import { percent, programmedValues, summarizeRaw } from '../../lib/programmer-model.js';
import { useOptimisticValue, useThrottledSender } from '../../lib/use-live-value.js';
import { useEditTargetState } from '../../state/edit-target.js';
import { Button } from '../../ui/button.js';
import { CloseIcon } from '../../ui/icons.js';
import { Fader } from '../../ui/fader.js';
import { LimitText } from '../../ui/limit-mark.js';
import styles from '../programmer.module.css';
import type { SectionProps } from './section.js';

/** A capability that spans a range of DMX values (strobe speed, rotation) can be positioned. */
const isRange = (capability: Capability): boolean => capability.dmxTo > capability.dmxFrom;

function AttributeRow({
  control,
  values,
  canEdit,
  run,
  release,
}: SectionProps & { control: AttributeControl }) {
  const { t } = useTranslation();
  const inCue = useEditTargetState().kind === 'cue';
  const { attribute, fixtureIds } = control;
  const held = programmedValues(values, fixtureIds, [attribute]);
  const active = held.length > 0;
  const raw = summarizeRaw(held);
  const capabilityValue = held.find(
    (v): v is Extract<AttributeValue, { kind: 'capability' }> => v.kind === 'capability',
  );
  const activeCapability = control.capabilities.find((c) => c.id === capabilityValue?.id);
  const [level, setLevel] = useOptimisticValue(raw.kind === 'value' ? raw.value : 0);
  const [position, setPosition] = useOptimisticValue(capabilityValue?.value ?? 0);
  const presetsOnly = usePresetsOnly(fixtureIds, attribute);
  const disabled = !canEdit || presetsOnly?.holds === true;

  const sendRaw = useThrottledSender((value: number) => {
    void run(programmerSetAttribute, { fixtureIds, attribute, value: { kind: 'raw', value } });
  });
  const sendPosition = useThrottledSender((value: number) => {
    if (!activeCapability) return;
    void run(programmerSetAttribute, {
      fixtureIds,
      attribute,
      value: { kind: 'capability', id: activeCapability.id, value },
    });
  });

  const allowed = useAllowedBand(fixtureIds, attribute);
  const forbidden = useForbiddenFunctions(fixtureIds, attribute);

  const label = control.label === attribute ? attribute : `${control.label} (${attribute})`;
  return (
    <div
      className={styles.attribute}
      data-attribute={attribute}
      data-active={active ? 'true' : undefined}
    >
      <div className={styles.attributeHead}>
        <span className={styles.attributeName}>{label}</span>
        <span className={styles.attributeValue}>
          {raw.kind === 'value'
            ? `${percent(level)}%`
            : activeCapability
              ? activeCapability.name
              : held.length > 0
                ? t('programmer.preset')
                : ''}
        </span>
        {active ? (
          <Button
            aria-label={
              inCue
                ? t('editTarget.releaseAttribute', { attribute })
                : t('programmer.releaseAttribute', { attribute })
            }
            title={
              inCue
                ? t('editTarget.releaseAttribute', { attribute })
                : t('programmer.releaseAttribute', { attribute })
            }
            onClick={() => release([attribute], fixtureIds)}
          >
            <CloseIcon size={14} />
          </Button>
        ) : null}
      </div>
      <Fader
        label={t('programmer.attributeFader', { attribute })}
        value={level}
        active={raw.kind === 'value'}
        allowed={allowed}
        disabled={disabled}
        onChange={(value) => {
          setLevel(value);
          sendRaw.push(value);
        }}
        onCommit={() => sendRaw.flush()}
      />
      {presetsOnly ? (
        <LimitText>{t('limits.mark.presetsOnly', { rules: presetsOnly.names })}</LimitText>
      ) : null}
      {control.capabilities.length > 0 ? (
        <div
          className={styles.capabilities}
          role="group"
          aria-label={t('programmer.capabilities', { attribute })}
        >
          {control.capabilities.map((capability) => (
            <Button
              key={capability.id}
              size="touch"
              disabled={disabled}
              aria-pressed={activeCapability?.id === capability.id}
              className={`${activeCapability?.id === capability.id ? styles.capabilityOn : ''} ${
                forbidden(capability) ? styles.notAllowed : ''
              }`}
              title={
                forbidden(capability)
                  ? t('limits.mark.function', { rules: forbidden(capability) })
                  : undefined
              }
              onClick={() => {
                setPosition(0);
                sendRaw.cancel();
                void run(programmerSetAttribute, {
                  fixtureIds,
                  attribute,
                  value: { kind: 'capability', id: capability.id },
                });
              }}
            >
              {capability.name}
            </Button>
          ))}
        </div>
      ) : null}
      {activeCapability && isRange(activeCapability) ? (
        <div className={styles.rangeRow}>
          <span className={styles.rangeLabel}>
            {activeCapability.physicalUnit
              ? t('programmer.rangeUnit', { unit: activeCapability.physicalUnit })
              : t('programmer.range')}
          </span>
          <Fader
            label={t('programmer.capabilityPosition', { name: activeCapability.name })}
            value={position}
            active
            disabled={disabled}
            onChange={(value) => {
              setPosition(value);
              sendPosition.push(value);
            }}
            onCommit={() => sendPosition.flush()}
          />
        </div>
      ) : null}
    </div>
  );
}

/** Generic attribute rows: a raw fader and capability buttons per attribute. */
export function AttributeRows(props: SectionProps & { controls: readonly AttributeControl[] }) {
  const { controls, ...rest } = props;
  return (
    <div className={styles.attributes}>
      {controls.map((control) => (
        <AttributeRow key={control.attribute} control={control} {...rest} />
      ))}
    </div>
  );
}
