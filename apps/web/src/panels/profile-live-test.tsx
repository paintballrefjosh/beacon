import { outputSetChannelTest } from '@beacon/core';
import type { Fixture, FixtureMode } from '@beacon/core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useClient } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { formatAddress } from '../lib/patch-rows.js';
import {
  capabilityAt,
  channelBytes,
  percent,
  toNative,
  toNormalized,
} from '../lib/profile-edit.js';
import { Button } from '../ui/button.js';
import { Field } from '../ui/field.js';
import controls from '../ui/controls.module.css';
import { useToast } from '../ui/toast.js';
import { NumberField } from './number-field.js';
import styles from './profile-live-test.module.css';

export interface ProfileLiveTestProps {
  mode: FixtureMode;
  /** Fixtures of the open venue that use this profile (the quick way to pick where to test). */
  fixtures: readonly Fixture[];
  /** Can the user force DMX channels (`output.configure`)? */
  allowed: boolean;
}

const SEND_DELAY_MS = 50;

type SlotKey = `${number}:${number}`;
const slotKey = (universe: number, channel: number): SlotKey => `${universe}:${channel}`;

/**
 * Drive a real fixture through the profile being edited: one fader per channel, forced onto the
 * DMX address the fixture is patched at. Every forced slot is released when the test is switched
 * off, the target changes, or the editor closes, so a test can never leave a light stuck on.
 */
export function ProfileLiveTest({ mode, fixtures, allowed }: ProfileLiveTestProps) {
  const { t } = useTranslation();
  const client = useClient();
  const toast = useToast();
  const patched = useMemo(() => fixtures.filter((f) => f.patch !== null), [fixtures]);
  const [active, setActive] = useState(false);
  const [target, setTarget] = useState<{ universe: number; address: number }>({
    universe: 1,
    address: 1,
  });
  const [fixtureId, setFixtureId] = useState('');
  const [levels, setLevels] = useState<Record<number, number>>({});

  // Slots currently forced on the console, and timers of throttled sends.
  const forced = useRef(new Map<SlotKey, { universe: number; channel: number }>());
  const timers = useRef(new Map<SlotKey, ReturnType<typeof setTimeout>>());
  const failedOnce = useRef(false);

  const send = useCallback(
    (universe: number, channel: number, value: number | null) => {
      if (channel < 1 || channel > 512) return;
      void client
        .command(outputSetChannelTest, { universe, channel, value })
        .catch((error: unknown) => {
          if (failedOnce.current) return;
          failedOnce.current = true;
          toast.push({ kind: 'error', message: errorMessage(t, error) });
        });
    },
    [client, toast, t],
  );

  const releaseAll = useCallback(() => {
    for (const timer of timers.current.values()) clearTimeout(timer);
    timers.current.clear();
    for (const slot of forced.current.values()) send(slot.universe, slot.channel, null);
    forced.current.clear();
    setLevels({});
  }, [send]);

  // Never leave channels forced behind when the editor goes away.
  const releaseRef = useRef(releaseAll);
  releaseRef.current = releaseAll;
  useEffect(() => () => releaseRef.current(), []);

  const pickFixture = (id: string) => {
    releaseAll();
    setFixtureId(id);
    const fixture = patched.find((f) => f.id === id);
    if (fixture?.patch)
      setTarget({ universe: fixture.patch.universe, address: fixture.patch.address });
  };

  const setLevel = (channelIndex: number, normalized: number, immediate: boolean) => {
    const channel = mode.channels[channelIndex];
    if (!channel) return;
    setLevels((current) => ({ ...current, [channelIndex]: normalized }));
    const bytes = channelBytes(normalized, channel.resolution);
    bytes.forEach((byte, b) => {
      const dmx = target.address + channel.offset + b;
      if (dmx > 512) return;
      const key = slotKey(target.universe, dmx);
      forced.current.set(key, { universe: target.universe, channel: dmx });
      const existing = timers.current.get(key);
      if (existing) clearTimeout(existing);
      const go = () => {
        timers.current.delete(key);
        send(target.universe, dmx, byte);
      };
      if (immediate) go();
      else timers.current.set(key, setTimeout(go, SEND_DELAY_MS));
    });
  };

  const releaseChannel = (channelIndex: number) => {
    const channel = mode.channels[channelIndex];
    if (!channel) return;
    for (let b = 0; b < channel.resolution / 8; b++) {
      const dmx = target.address + channel.offset + b;
      const key = slotKey(target.universe, dmx);
      const timer = timers.current.get(key);
      if (timer) clearTimeout(timer);
      timers.current.delete(key);
      if (forced.current.delete(key)) send(target.universe, dmx, null);
    }
    setLevels((current) => {
      const { [channelIndex]: _gone, ...rest } = current;
      return rest;
    });
  };

  const defaults = () => {
    mode.channels.forEach((channel, i) => setLevel(i, channel.default, true));
  };

  if (!allowed) {
    return <p className={styles.note}>{t('profileEditor.live.notAllowed')}</p>;
  }

  const overflow = target.address + mode.footprint - 1 > 512;

  return (
    <div className={styles.root}>
      <p className={styles.note}>{t('profileEditor.live.intro')}</p>
      <div className={styles.target}>
        <Field label={t('profileEditor.live.fixture')}>
          <select
            className={controls.select}
            value={fixtureId}
            disabled={active}
            onChange={(event) => pickFixture(event.target.value)}
          >
            <option value="">{t('profileEditor.live.manual')}</option>
            {patched.map((fixture) => (
              <option key={fixture.id} value={fixture.id}>
                {fixture.number} {fixture.name} (
                {fixture.patch ? formatAddress(fixture.patch.universe, fixture.patch.address) : ''})
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('patch.universe')}>
          <NumberField
            aria-label={t('patch.universe')}
            min={1}
            max={63999}
            step={1}
            disabled={active || fixtureId !== ''}
            value={target.universe}
            onCommit={(value) =>
              setTarget((c) => ({
                ...c,
                universe: Math.min(63999, Math.max(1, Math.trunc(value))),
              }))
            }
          />
        </Field>
        <Field label={t('patch.startAddress')}>
          <NumberField
            aria-label={t('patch.startAddress')}
            min={1}
            max={512}
            step={1}
            disabled={active || fixtureId !== ''}
            value={target.address}
            onCommit={(value) =>
              setTarget((c) => ({ ...c, address: Math.min(512, Math.max(1, Math.trunc(value))) }))
            }
          />
        </Field>
        <div className={styles.toggle}>
          {active ? (
            <Button
              size="touch"
              variant="danger"
              onClick={() => {
                releaseAll();
                setActive(false);
              }}
            >
              {t('profileEditor.live.stop')}
            </Button>
          ) : (
            <Button
              size="touch"
              variant="primary"
              disabled={overflow}
              onClick={() => setActive(true)}
            >
              {t('profileEditor.live.start')}
            </Button>
          )}
        </div>
      </div>
      {overflow ? (
        <p role="alert" className={styles.warn}>
          {t('profileEditor.live.overflow', { footprint: mode.footprint, address: target.address })}
        </p>
      ) : null}

      {active ? (
        <>
          <div className={styles.actions}>
            <Button onClick={defaults}>{t('profileEditor.live.defaults')}</Button>
            <Button onClick={releaseAll}>{t('profileEditor.live.releaseAll')}</Button>
            <span className={styles.note}>
              {t('profileEditor.live.forcing', {
                universe: target.universe,
                from: target.address,
                to: Math.min(512, target.address + mode.footprint - 1),
              })}
            </span>
          </div>
          <ul className={styles.faders} aria-label={t('profileEditor.live.faders')}>
            {mode.channels
              .map((channel, index) => ({ channel, index }))
              .sort((a, b) => a.channel.offset - b.channel.offset)
              .map(({ channel, index }) => {
                const level = levels[index];
                const touched = level !== undefined;
                const normalized = level ?? channel.default;
                const native = toNative(normalized, channel.resolution);
                const cap = capabilityAt(channel, native);
                const label = channel.name
                  ? `${channel.attribute} · ${channel.name}`
                  : channel.attribute;
                return (
                  <li
                    key={index}
                    className={styles.fader}
                    data-forced={touched ? 'true' : undefined}
                  >
                    <div className={styles.faderHead}>
                      <span className={styles.slot}>
                        {t('profileEditor.live.slot', { n: target.address + channel.offset })}
                      </span>
                      <span className={styles.faderName} title={label}>
                        {label}
                      </span>
                    </div>
                    <input
                      type="range"
                      className={styles.range}
                      min={0}
                      max={1000}
                      step={1}
                      value={Math.round(normalized * 1000)}
                      aria-label={t('profileEditor.live.level', { channel: label })}
                      aria-valuetext={t('profileEditor.live.valueText', {
                        native,
                        percent: percent(toNormalized(native, channel.resolution)),
                      })}
                      onChange={(event) =>
                        setLevel(index, Number(event.target.value) / 1000, false)
                      }
                    />
                    <div className={styles.faderFoot}>
                      <span className={styles.value}>
                        {native} · {percent(normalized)}
                      </span>
                      {cap ? <span className={styles.cap}>{cap.name}</span> : null}
                      <Button
                        variant="ghost"
                        disabled={!touched}
                        aria-label={t('profileEditor.live.releaseOne', { channel: label })}
                        onClick={() => releaseChannel(index)}
                      >
                        {t('profileEditor.live.release')}
                      </Button>
                    </div>
                  </li>
                );
              })}
          </ul>
        </>
      ) : null}
    </div>
  );
}
