import * as Menu from '@radix-ui/react-dropdown-menu';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LiveSync } from '../api/live-sync.js';
import { useAuth, useCan, useConnectionState, useMe } from '../api/session.js';
import { THEMES } from '../workspace/theme.js';
import { useTheme } from '../workspace/theme.js';
import { Button } from '../ui/button.js';
import { PaletteIcon, UserIcon } from '../ui/icons.js';
import menu from '../workspace/menu.module.css';
import { FocusTab } from './focus-tab.js';
import { PlaybackTab } from './playback-tab.js';
import { PresetsTab } from './presets-tab.js';
import { RemoteBoundary } from './remote-boundary.js';
import { syncThemeColor } from './remote-meta.js';
import { remoteAccess } from './remote-model.js';
import { useWakeLock } from './use-wake-lock.js';
import styles from './remote.module.css';

const NO_DOCUMENTS = (): Document[] => [];

const TABS = ['focus', 'presets', 'playback'] as const;
type Tab = (typeof TABS)[number];

/** The "ask an admin" screen for someone without programmer permissions. */
export function NoProgrammerAccess() {
  const { t } = useTranslation();
  return (
    <div className={styles.notice} role="status" data-testid="remote-no-access">
      <h2>{t('remote.noAccess.title')}</h2>
      <p>{t('remote.noAccess.body')}</p>
    </div>
  );
}

function ConnectionBanner() {
  const { t } = useTranslation();
  const connection = useConnectionState();
  if (connection === 'open') return null;
  return (
    <div className={styles.banner} data-tone="error" role="alert" data-testid="remote-offline">
      <div>
        <strong>{t('remote.offline.title')}</strong>
        <span>
          {connection === 'closed' ? t('remote.offline.closed') : t('remote.offline.reconnecting')}
        </span>
      </div>
    </div>
  );
}

function UserMenu({ wakeLock }: { wakeLock: ReturnType<typeof useWakeLock> }) {
  const { t } = useTranslation();
  const auth = useAuth();
  const me = useMe();
  const [theme, setTheme] = useTheme(() => NO_DOCUMENTS());
  useEffect(() => syncThemeColor(), [theme]);
  return (
    <Menu.Root>
      <Menu.Trigger asChild>
        <Button className={styles.iconButton} aria-label={t('remote.menu')}>
          <UserIcon size={22} />
        </Button>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content className={menu.content} align="end" sideOffset={6}>
          <Menu.Label className={menu.label}>{me.actor.displayName}</Menu.Label>
          <Menu.Label className={menu.label}>
            <PaletteIcon size={14} /> {t('topBar.theme')}
          </Menu.Label>
          <Menu.RadioGroup value={theme} onValueChange={(value) => setTheme(value as typeof theme)}>
            {THEMES.map((name) => (
              <Menu.RadioItem key={name} value={name} className={menu.item}>
                <span className={menu.check}>
                  <Menu.ItemIndicator>✓</Menu.ItemIndicator>
                </span>
                {t(`theme.${name}`)}
              </Menu.RadioItem>
            ))}
          </Menu.RadioGroup>
          <Menu.Separator className={menu.separator} />
          <Menu.Label className={menu.label}>
            {wakeLock === 'active' ? t('remote.wake.active') : t('remote.wake.off')}
          </Menu.Label>
          <Menu.Item className={menu.item} onSelect={() => window.location.assign('/')}>
            {t('remote.fullApp')}
          </Menu.Item>
          <Menu.Item className={menu.item} onSelect={() => void auth.logout()}>
            {t('topBar.logout')}
          </Menu.Item>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** The signed-in remote: header, connection banner, the active tab and the tab bar. */
export function RemoteShell() {
  const { t } = useTranslation();
  const can = useCan();
  const connection = useConnectionState();
  const access = remoteAccess(can);
  const canPlay = can('playback.run');
  const [tab, setTab] = useState<Tab>(access === 'none' && canPlay ? 'playback' : 'focus');
  const [presetCategory, setPresetCategory] = useState<string | null>(null);
  const wakeLock = useWakeLock(true);
  const connected = connection === 'open';

  return (
    <div className={styles.app}>
      <LiveSync />
      <header className={styles.header}>
        <span className={styles.brand}>{t('remote.title')}</span>
        <span className={styles.spacer} />
        <UserMenu wakeLock={wakeLock} />
      </header>
      <ConnectionBanner />
      <main className={styles.main}>
        <RemoteBoundary key={tab} message={t('remote.crashed')} retry={t('common.retry')}>
          {tab === 'playback' ? (
            <PlaybackTab connected={connected} />
          ) : access === 'none' ? (
            <NoProgrammerAccess />
          ) : tab === 'presets' ? (
            <PresetsTab
              connected={connected}
              category={presetCategory}
              onCategory={setPresetCategory}
            />
          ) : (
            <FocusTab connected={connected} />
          )}
        </RemoteBoundary>
      </main>
      <nav className={styles.tabs} role="tablist" aria-label={t('remote.tabs')}>
        {TABS.map((name) => (
          <button
            key={name}
            type="button"
            role="tab"
            className={styles.tab}
            aria-selected={tab === name}
            onClick={() => setTab(name)}
          >
            {t(`remote.tab.${name}`)}
          </button>
        ))}
      </nav>
    </div>
  );
}
