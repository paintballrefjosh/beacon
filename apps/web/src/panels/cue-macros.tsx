import { MAX_CUE_MACROS } from '@beacon/core';
import type { AppMacro, ConnectedApp, CueMacro } from '@beacon/core';
import { useTranslation } from 'react-i18next';
import { useApps } from '../api/apps.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import styles from './cue-macros.module.css';
import { MacroPicker } from './macro-picker.js';

const keyOf = (macro: Pick<CueMacro, 'app' | 'id'>) =>
  JSON.stringify([macro.app.toLowerCase(), macro.id]);

type Offered = AppMacro & { app: string };

/** What the apps offer, once per app name (two computers may run the same app). */
function offered(apps: readonly ConnectedApp[]): Map<string, Offered> {
  const out = new Map<string, Offered>();
  for (const app of apps) {
    for (const macro of app.macros) {
      const choice = { app: app.name, ...macro };
      if (!out.has(keyOf(choice))) out.set(keyOf(choice), choice);
    }
  }
  return out;
}

/** The Macros tab of the Edit cue dialog: what connected apps do when the cue starts. */
export function CueMacros(props: {
  macros: readonly CueMacro[];
  canEdit: boolean;
  /** Whether the cuelist also runs macros on Back and when a cue is started directly. */
  onDirect: boolean;
  onChange: (macros: CueMacro[]) => void;
}) {
  const { macros, canEdit, onDirect, onChange } = props;
  const { t } = useTranslation();
  const apps = useApps();
  const choices = offered(apps.data ?? []);
  const chosen = new Set(macros.map(keyOf));
  const free = [...choices.values()].filter((macro) => !chosen.has(keyOf(macro)));

  return (
    <div className={styles.root}>
      <p className={controls.hint}>{t(onDirect ? 'cueMacros.introAlways' : 'cueMacros.intro')}</p>
      {macros.length === 0 ? <p className={styles.empty}>{t('cueMacros.none')}</p> : null}
      {macros.length > 0 ? (
        <ul className={styles.list} aria-label={t('cueEdit.tab.macros')}>
          {macros.map((macro) => {
            const key = keyOf(macro);
            const now = choices.get(key);
            const name = now?.name ?? macro.name;
            const online = apps.data?.some(
              (app) => app.connected && app.name.toLowerCase() === macro.app.toLowerCase(),
            );
            return (
              <li key={key} className={styles.item}>
                <span className={styles.name}>
                  <strong>{name}</strong>
                  <span className={controls.hint}>
                    {macro.app}
                    {apps.data && !now
                      ? ` · ${t('cueMacros.gone')}`
                      : apps.data && !online
                        ? ` · ${t('apps.offline')}`
                        : now?.available === false
                          ? ` · ${t('cueMacros.unavailable')}`
                          : ''}
                  </span>
                </span>
                {canEdit ? (
                  <Button
                    aria-label={t('cueMacros.removeNamed', { name })}
                    onClick={() => onChange(macros.filter((other) => keyOf(other) !== key))}
                  >
                    {t('cueMacros.remove')}
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {canEdit && choices.size === 0 && !apps.isPending ? (
        <p className={controls.hint}>{t('cueMacros.noApps')}</p>
      ) : null}
      {canEdit && free.length > 0 && macros.length < MAX_CUE_MACROS ? (
        <MacroPicker
          macros={free}
          onPick={({ app, id, name }) => onChange([...macros, { app, id, name }])}
        />
      ) : null}
    </div>
  );
}
