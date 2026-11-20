import type { Fixture, Group } from '@beacon/core';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Keypad } from '../screens/keypad.js';
import { Button } from '../ui/button.js';
import { ChevronLeftIcon, ChevronRightIcon, HashIcon } from './remote-icons.js';
import { MAX_FIXTURE_DIGITS, findByNumber, parseFixtureNumber } from './remote-model.js';
import type { SelectionLabel } from './remote-model.js';
import styles from './remote.module.css';

export interface FixturePickerProps {
  fixtures: readonly Fixture[];
  groups: readonly Group[];
  label: SelectionLabel;
  /** The group Next and Previous step through (`null`: every fixture). */
  groupId: string | null;
  disabled: boolean;
  onSelect: (fixtureId: string) => void;
  onStep: (direction: 'next' | 'prev') => void;
  onGroup: (groupId: string | null) => void;
  onSelectGroup: (groupId: string) => void;
}

/**
 * Picking a fixture: a big label with the number and name, Previous and Next, a number keypad
 * ("12" then the check) and a chip per group that narrows what Next and Previous step through.
 */
export function FixturePicker(props: FixturePickerProps) {
  const { t } = useTranslation();
  const { fixtures, groups, label, groupId, disabled } = props;
  // Open on its own while nothing is selected; once toggled, the user's choice stands.
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const keypadOpen = manualOpen ?? label.kind === 'none';
  const [digits, setDigits] = useState('');
  const [missing, setMissing] = useState<number | null>(null);

  const submit = () => {
    const number = parseFixtureNumber(digits);
    if (number === null) return;
    const fixture = findByNumber(fixtures, number);
    if (!fixture) {
      setMissing(number);
      setDigits('');
      return;
    }
    setMissing(null);
    setDigits('');
    setManualOpen(false);
    props.onSelect(fixture.id);
  };

  const activeGroup = groupId === null ? undefined : groups.find((group) => group.id === groupId);

  return (
    <section className={styles.card} aria-label={t('remote.picker.title')}>
      <div className={styles.pickerRow}>
        <Button
          className={styles.stepButton}
          disabled={disabled}
          aria-label={t('remote.picker.prev')}
          onClick={() => props.onStep('prev')}
        >
          <ChevronLeftIcon size={32} />
        </Button>
        <div className={styles.fixtureLabel} data-testid="remote-fixture" aria-live="polite">
          {label.kind === 'one' ? (
            <>
              <span className={styles.fixtureNumber}>
                {t('remote.picker.fixtureNumber', { number: label.fixture.number })}
              </span>
              <span className={styles.fixtureName}>{label.fixture.name}</span>
            </>
          ) : label.kind === 'many' ? (
            <>
              <span className={styles.fixtureNumber}>
                {t('remote.picker.manySelected', { count: label.count })}
              </span>
              {label.group ? <span className={styles.fixtureName}>{label.group.name}</span> : null}
            </>
          ) : (
            <span className={styles.fixtureName}>{t('remote.picker.none')}</span>
          )}
        </div>
        <Button
          className={styles.stepButton}
          disabled={disabled}
          aria-label={t('remote.picker.next')}
          onClick={() => props.onStep('next')}
        >
          <ChevronRightIcon size={32} />
        </Button>
      </div>

      <div className={styles.chips} role="group" aria-label={t('remote.picker.groups')}>
        <button
          type="button"
          className={styles.chip}
          aria-pressed={groupId === null}
          disabled={disabled}
          onClick={() => props.onGroup(null)}
        >
          {t('remote.picker.allFixtures')}
        </button>
        {groups.map((group) => (
          <button
            key={group.id}
            type="button"
            className={styles.chip}
            aria-pressed={groupId === group.id}
            disabled={disabled}
            onClick={() => props.onGroup(group.id)}
          >
            {group.color ? (
              <span
                className={styles.chipDot}
                style={{ background: group.color }}
                aria-hidden="true"
              />
            ) : null}
            {group.name}
          </button>
        ))}
      </div>

      <div className={styles.buttonRow}>
        <Button
          className={styles.big}
          disabled={disabled}
          aria-expanded={keypadOpen}
          onClick={() => setManualOpen(!keypadOpen)}
        >
          <HashIcon size={22} />
          {t('remote.picker.byNumber')}
        </Button>
        {activeGroup ? (
          <Button
            className={styles.big}
            disabled={disabled}
            onClick={() => props.onSelectGroup(activeGroup.id)}
          >
            {t('remote.picker.wholeGroup', { name: activeGroup.name })}
          </Button>
        ) : null}
      </div>

      {keypadOpen ? (
        <div className={styles.keypad}>
          <output className={styles.digits} aria-label={t('remote.picker.typed')}>
            {digits === '' ? '—' : digits}
          </output>
          {missing !== null ? (
            <p className={styles.error} role="alert">
              {t('remote.picker.noSuchFixture', { number: missing })}
            </p>
          ) : null}
          <Keypad
            value={digits}
            onChange={(next) => {
              setMissing(null);
              setDigits(next);
            }}
            onSubmit={submit}
            maxLength={MAX_FIXTURE_DIGITS}
            disabled={disabled}
            submitLabel={t('remote.picker.select')}
          />
        </div>
      ) : null}
    </section>
  );
}
