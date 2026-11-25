import { attributeCategory, channelByteWidth } from '@beacon/core';
import type { ChannelDef, FixtureMode, FixtureProfile } from '@beacon/core';
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { percent } from '../lib/profile-edit.js';
import controls from '../ui/controls.module.css';
import styles from './profile-details.module.css';

const SOURCE_KEY = {
  beacon: 'profileDetails.source.beacon',
  ofl: 'profileDetails.source.ofl',
  gdtf: 'profileDetails.source.gdtf',
  qlcplus: 'profileDetails.source.qlcplus',
  user: 'profileDetails.source.user',
} as const;

/** `1` or `1–2` (a 16-bit channel uses two DMX addresses). */
export function channelRange(channel: Pick<ChannelDef, 'offset' | 'resolution'>): string {
  const width = channelByteWidth(channel);
  return width === 1
    ? String(channel.offset + 1)
    : `${channel.offset + 1}–${channel.offset + width}`;
}

function ChannelRows({ mode, profile }: { mode: FixtureMode; profile: FixtureProfile }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState<number | null>(null);
  const cellName = (index: number | undefined) =>
    index === undefined ? '' : (mode.cells?.find((c) => c.index === index)?.name ?? `#${index}`);
  const sorted = [...mode.channels].sort((a, b) => a.offset - b.offset);
  return (
    <table className={styles.table}>
      <thead>
        <tr>
          <th scope="col">{t('profileDetails.channel')}</th>
          <th scope="col">{t('profileDetails.attribute')}</th>
          <th scope="col">{t('profileDetails.channelName')}</th>
          <th scope="col">{t('profileDetails.bits')}</th>
          <th scope="col">{t('profileDetails.default')}</th>
          {mode.cells && mode.cells.length > 0 ? (
            <th scope="col">{t('profileDetails.cell')}</th>
          ) : null}
          <th scope="col">{t('profileDetails.ranges')}</th>
        </tr>
      </thead>
      <tbody>
        {sorted.map((channel) => {
          const caps = channel.capabilities ?? [];
          const expanded = open === channel.offset;
          return (
            <tr key={channel.offset} data-category={attributeCategory(channel.attribute)}>
              <td className={styles.mono}>{channelRange(channel)}</td>
              <td>
                <span className={styles.attribute}>{channel.attribute}</span>
              </td>
              <td>{channel.name ?? ''}</td>
              <td className={styles.mono}>{channel.resolution}</td>
              <td className={styles.mono}>{percent(channel.default)}</td>
              {mode.cells && mode.cells.length > 0 ? <td>{cellName(channel.cell)}</td> : null}
              <td>
                {caps.length > 0 ? (
                  <>
                    <button
                      type="button"
                      className={styles.linkButton}
                      aria-expanded={expanded}
                      onClick={() => setOpen(expanded ? null : channel.offset)}
                    >
                      {t('profileDetails.rangeCount', { count: caps.length })}
                    </button>
                    {expanded ? (
                      <ul className={styles.caps}>
                        {caps.map((cap) => (
                          <li key={cap.id}>
                            <span className={styles.mono}>
                              {cap.dmxFrom}–{cap.dmxTo}
                            </span>{' '}
                            {cap.name}
                            {cap.wheelId && cap.slotIndex !== undefined ? (
                              <SlotSwatch
                                profile={profile}
                                wheelId={cap.wheelId}
                                slot={cap.slotIndex}
                              />
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </>
                ) : null}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function SlotSwatch({
  profile,
  wheelId,
  slot,
}: {
  profile: FixtureProfile;
  wheelId: string;
  slot: number;
}) {
  const color = profile.wheels?.find((w) => w.id === wheelId)?.slots[slot]?.color;
  return color ? (
    <span className={styles.swatch} style={{ background: color }} aria-hidden="true" />
  ) : null;
}

/** Everything about a fixture type: identity, source and licence, modes with channels, wheels. */
export function ProfileDetails({
  profile,
  license,
  heading,
  modeIndex: controlledIndex,
  onModeIndexChange,
}: {
  profile: FixtureProfile;
  license?: { name: string; attribution: string; url: string } | undefined;
  heading?: 'h2' | 'h3';
  /** The mode shown, when the parent keeps track of it (the Library's "Use in patch"). */
  modeIndex?: number;
  onModeIndexChange?: (index: number) => void;
}) {
  const { t } = useTranslation();
  const modeSelectId = useId();
  const [ownIndex, setOwnIndex] = useState(0);
  const modeIndex = controlledIndex ?? ownIndex;
  const setModeIndex = (index: number) => {
    setOwnIndex(index);
    onModeIndexChange?.(index);
  };
  const mode = profile.modes[Math.min(modeIndex, profile.modes.length - 1)] as FixtureMode;
  const Heading = heading ?? 'h2';
  const physical = profile.physical;
  const facts: [string, string][] = [];
  if (profile.rdm) {
    facts.push([
      t('profileDetails.rdm'),
      `0x${profile.rdm.manufacturerId.toString(16).toUpperCase().padStart(4, '0')} / 0x${profile.rdm.modelId.toString(16).toUpperCase().padStart(4, '0')}`,
    ]);
  }
  if (physical?.panRangeDeg) facts.push([t('profileDetails.pan'), `${physical.panRangeDeg}°`]);
  if (physical?.tiltRangeDeg) facts.push([t('profileDetails.tilt'), `${physical.tiltRangeDeg}°`]);
  if (physical?.beamAngleDeg) {
    const [a, b] = physical.beamAngleDeg;
    facts.push([t('profileDetails.beam'), a === b ? `${a}°` : `${a}–${b}°`]);
  }
  if (physical?.powerW) facts.push([t('profileDetails.power'), `${physical.powerW} W`]);
  if (physical?.weightKg) facts.push([t('profileDetails.weight'), `${physical.weightKg} kg`]);

  return (
    <div className={styles.root}>
      <header className={styles.header}>
        <Heading className={styles.title}>
          {profile.manufacturer} {profile.model}
        </Heading>
        <div className={styles.badges}>
          <span className={styles.badge}>{t(SOURCE_KEY[profile.source])}</span>
          <span className={styles.muted}>
            {t('profileDetails.shortName', { name: profile.shortName })}
          </span>
          <span className={styles.muted}>
            {t('profileDetails.revision', { revision: profile.revision })}
          </span>
        </div>
      </header>

      {license ? (
        <p className={styles.license}>
          {t('profileDetails.license', {
            name: license.name,
            attribution: license.attribution,
          })}{' '}
          <a href={license.url} target="_blank" rel="noreferrer">
            {t('profileDetails.licenseLink')}
          </a>
        </p>
      ) : null}

      {facts.length > 0 ? (
        <dl className={styles.facts}>
          {facts.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      <div className={styles.modePicker}>
        <label htmlFor={modeSelectId} className={styles.modeLabel}>
          {t('profileDetails.mode')}
        </label>
        <select
          id={modeSelectId}
          className={controls.select}
          value={profile.modes.indexOf(mode)}
          onChange={(event) => setModeIndex(Number(event.target.value))}
        >
          {profile.modes.map((m, i) => (
            <option key={m.id} value={i}>
              {t('profileDetails.modeOption', { name: m.name, count: m.footprint })}
            </option>
          ))}
        </select>
        <p className={styles.modeSummary} data-testid="mode-channel-count">
          {t('profileDetails.modeChannels', { count: mode.footprint })}
        </p>
      </div>
      <div className={styles.tabPanel}>
        <ChannelRows mode={mode} profile={profile} />
        {mode.cells && mode.cells.length > 0 ? (
          <p className={styles.muted}>{t('profileDetails.cells', { count: mode.cells.length })}</p>
        ) : null}
      </div>

      {profile.emitters && profile.emitters.length > 0 ? (
        <section>
          <h4 className={styles.sub}>{t('profileDetails.emitters')}</h4>
          <ul className={styles.chips}>
            {profile.emitters.map((e) => (
              <li key={e.name} className={styles.chip}>
                {e.color ? (
                  <span
                    className={styles.swatch}
                    style={{ background: e.color }}
                    aria-hidden="true"
                  />
                ) : null}
                {e.name}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {profile.wheels && profile.wheels.length > 0 ? (
        <section>
          <h4 className={styles.sub}>{t('profileDetails.wheels')}</h4>
          {profile.wheels.map((wheel) => (
            <div key={wheel.id} className={styles.wheel}>
              <strong>{wheel.name}</strong>
              <span className={styles.muted}> · {t(`profileDetails.wheelKind.${wheel.kind}`)}</span>
              <ul className={styles.chips}>
                {wheel.slots.map((slot, i) => (
                  <li key={i} className={styles.chip}>
                    {slot.color ? (
                      <span
                        className={styles.swatch}
                        style={{ background: slot.color }}
                        aria-hidden="true"
                      />
                    ) : null}
                    {slot.name}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </section>
      ) : null}
    </div>
  );
}
