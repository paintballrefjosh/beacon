import { outputSetChannelTest } from '@beacon/core';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCommand } from '../api/use-command.js';
import { Button } from '../ui/button.js';
import { Field } from '../ui/field.js';
import controls from '../ui/controls.module.css';
import { FaderIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { definePanel } from './panel-definition.js';
import styles from './channel-test.module.css';

interface Forced {
  universe: number;
  channel: number;
  value: number;
}

const key = (universe: number, channel: number) => `${universe}:${channel}`;
const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, Number.isFinite(value) ? Math.trunc(value) : min));

/** Force a raw DMX slot to a value (output.setChannelTest): handy for wiring and hardware tests. */
function ChannelTestPanel() {
  const { t } = useTranslation();
  const [universe, setUniverse] = useState(1);
  const [channel, setChannel] = useState(1);
  const [value, setValue] = useState(0);
  const [forced, setForced] = useState<Map<string, Forced>>(new Map());
  const send = useCommand(outputSetChannelTest);
  const sendRef = useRef(send.mutate);
  sendRef.current = send.mutate;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef({ universe, channel });
  latest.current = { universe, channel };

  useEffect(() => () => clearTimeout(timer.current), []);

  const record = (target: Forced | null, release?: { universe: number; channel: number }) => {
    setForced((current) => {
      const next = new Map(current);
      if (target) next.set(key(target.universe, target.channel), target);
      if (release) next.delete(key(release.universe, release.channel));
      return next;
    });
  };

  /** Send now (a fader move is throttled: only the last value within 50 ms goes out). */
  const apply = (nextValue: number, immediate = false) => {
    setValue(nextValue);
    const target = { ...latest.current, value: nextValue };
    record(target);
    clearTimeout(timer.current);
    const run = () =>
      sendRef.current({ universe: target.universe, channel: target.channel, value: nextValue });
    if (immediate) run();
    else timer.current = setTimeout(run, 50);
  };

  const release = (target: { universe: number; channel: number }) => {
    clearTimeout(timer.current);
    sendRef.current({ universe: target.universe, channel: target.channel, value: null });
    record(null, target);
  };

  const releaseAll = () => {
    for (const entry of forced.values()) release(entry);
  };

  const currentForced = forced.get(key(universe, channel));

  return (
    <div className={panel.root}>
      <div className={panel.toolbar}>
        <Field label={t('channelTest.universe')}>
          <input
            className={controls.input}
            type="number"
            min={1}
            max={63999}
            value={universe}
            onChange={(event) => setUniverse(clamp(Number(event.target.value), 1, 63999))}
          />
        </Field>
        <Field label={t('channelTest.channel')}>
          <input
            className={controls.input}
            type="number"
            min={1}
            max={512}
            value={channel}
            onChange={(event) => setChannel(clamp(Number(event.target.value), 1, 512))}
          />
        </Field>
      </div>

      <div className={styles.faderBlock}>
        <label className={controls.label} htmlFor="channel-test-fader">
          {t('channelTest.level')}
        </label>
        <div className={styles.faderRow}>
          <input
            id="channel-test-fader"
            className={styles.fader}
            type="range"
            min={0}
            max={255}
            step={1}
            value={value}
            aria-valuetext={t('channelTest.valueText', {
              value,
              percent: Math.round((value / 255) * 100),
            })}
            onChange={(event) => apply(Number(event.target.value))}
          />
          <input
            className={`${controls.input} ${styles.number}`}
            type="number"
            min={0}
            max={255}
            aria-label={t('channelTest.level')}
            value={value}
            onChange={(event) => apply(clamp(Number(event.target.value), 0, 255), true)}
          />
        </div>
        <div className={panel.toolbar}>
          <Button size="touch" onClick={() => apply(0, true)}>
            0
          </Button>
          <Button size="touch" onClick={() => apply(128, true)}>
            50%
          </Button>
          <Button size="touch" onClick={() => apply(255, true)}>
            {t('channelTest.full')}
          </Button>
          <span className={panel.spacer} />
          <Button
            size="touch"
            variant="primary"
            disabled={!currentForced}
            onClick={() => release({ universe, channel })}
          >
            {t('channelTest.release')}
          </Button>
        </div>
      </div>

      <section className={panel.section} aria-labelledby="forced-title">
        <h2 id="forced-title" className={panel.sectionTitle}>
          {t('channelTest.forced')}
        </h2>
        {forced.size === 0 ? (
          <p className={panel.muted}>{t('channelTest.noneForced')}</p>
        ) : (
          <>
            <ul className={styles.chips}>
              {[...forced.values()].map((entry) => (
                <li key={key(entry.universe, entry.channel)} className={styles.chip}>
                  <span className={panel.mono}>
                    {t('channelTest.chip', {
                      universe: entry.universe,
                      channel: entry.channel,
                      value: entry.value,
                    })}
                  </span>
                  <Button
                    size="touch"
                    variant="ghost"
                    onClick={() => release(entry)}
                    aria-label={t('channelTest.releaseOne', {
                      universe: entry.universe,
                      channel: entry.channel,
                    })}
                  >
                    {t('channelTest.release')}
                  </Button>
                </li>
              ))}
            </ul>
            <div>
              <Button size="touch" variant="danger" onClick={releaseAll}>
                {t('channelTest.releaseAll')}
              </Button>
            </div>
          </>
        )}
        <p className={panel.muted}>{t('channelTest.warning')}</p>
      </section>
    </div>
  );
}

export const channelTestPanel = definePanel({
  id: 'channelTest',
  titleKey: 'panels.channelTest.title',
  descriptionKey: 'panels.channelTest.description',
  icon: FaderIcon,
  component: ChannelTestPanel,
  permission: 'output.configure',
  singleton: true,
});
