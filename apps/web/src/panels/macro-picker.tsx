import type { AppMacro } from '@beacon/core';
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import controls from '../ui/controls.module.css';
import { Field } from '../ui/field.js';
import styles from './macro-picker.module.css';

type Choice = AppMacro & { app: string };

/** Most macros listed at once; an app may offer 1000, and searching is quicker than scrolling. */
const MAX_SHOWN = 200;

/** Every word has to be somewhere in what is known about the macro. */
function matches(macro: Choice, words: readonly string[]): boolean {
  const text = [macro.name, macro.group, macro.description, macro.app].join(' ').toLowerCase();
  return words.every((word) => text.includes(word));
}

/** Under one heading per app and group, both in the order the app listed them. */
function grouped(macros: readonly Choice[]): { app: string; group?: string; macros: Choice[] }[] {
  const out = new Map<string, { app: string; group?: string; macros: Choice[] }>();
  for (const macro of macros) {
    const { app, group } = macro;
    const key = JSON.stringify([app, group]);
    const entry = out.get(key);
    if (entry) entry.macros.push(macro);
    else out.set(key, { app, ...(group ? { group } : {}), macros: [macro] });
  }
  return [...out.values()];
}

/** Search what connected apps offer and pick one. */
export function MacroPicker(props: { macros: readonly Choice[]; onPick: (macro: Choice) => void }) {
  const { t } = useTranslation();
  const id = useId();
  const [query, setQuery] = useState('');
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  // Grouped first, so that a group at the limit is cut off at its end and not in its middle.
  const all = grouped(props.macros.filter((macro) => matches(macro, words)));
  const count = all.reduce((sum, { macros }) => sum + macros.length, 0);
  let room = MAX_SHOWN;
  const shown = all.flatMap((entry) => {
    const macros = entry.macros.slice(0, room);
    room -= macros.length;
    return macros.length > 0 ? [{ ...entry, macros }] : [];
  });
  const first = shown.flatMap(({ macros }) => macros).find((macro) => macro.available !== false);

  return (
    <div className={styles.root}>
      <Field label={t('cueMacros.add')}>
        <input
          type="search"
          className={controls.input}
          placeholder={t('cueMacros.search')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            // Enter takes the first match, and must not press the dialog's OK.
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            if (words.length > 0 && first) props.onPick(first);
          }}
        />
      </Field>
      {count === 0 ? <p className={controls.hint}>{t('cueMacros.noMatch')}</p> : null}
      <div className={styles.results} role="group" aria-label={t('cueMacros.results')}>
        {shown.map(({ app, group, macros }, index) => (
          <section key={JSON.stringify([app, group])} aria-labelledby={`${id}-${index}`}>
            <h4 id={`${id}-${index}`} className={styles.heading}>
              {group ? `${app} · ${group}` : app}
            </h4>
            {macros.map((macro) => (
              <button
                key={macro.id}
                type="button"
                className={styles.macro}
                disabled={macro.available === false}
                onClick={() => props.onPick(macro)}
              >
                {macro.image ? <img src={macro.image} alt="" className={styles.image} /> : null}
                <span className={styles.text}>
                  <span>{macro.name}</span>
                  {macro.description || macro.available === false ? (
                    <span className={controls.hint}>
                      {[macro.description, macro.available === false && t('cueMacros.unavailable')]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  ) : null}
                </span>
              </button>
            ))}
          </section>
        ))}
      </div>
      {count > MAX_SHOWN ? (
        <p className={controls.hint}>{t('cueMacros.more', { count: count - MAX_SHOWN })}</p>
      ) : null}
    </div>
  );
}
