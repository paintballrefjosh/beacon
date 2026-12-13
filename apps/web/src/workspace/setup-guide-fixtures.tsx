import { programmerHighlight, selectionSet } from '@beacon/core';
import type { Fixture } from '@beacon/core';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useProgrammer } from '../api/programmer.js';
import { useFixtures } from '../api/rig.js';
import { useClient } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { AddFixturesForm } from '../panels/add-fixtures-form.js';
import { Button } from '../ui/button.js';
import { ErrorBanner } from '../ui/field.js';
import styles from './setup-guide.module.css';

const FLASH_MS = 600;

/** Setup guide: add fixtures from the library, as many rounds as needed. */
export function GuideFixtures({ hasShow }: { hasShow: boolean }) {
  const { t } = useTranslation();
  const fixtures = useFixtures();
  const [round, setRound] = useState(0);
  if (!hasShow) return <p>{t('setupGuide.fixtures.noShow')}</p>;
  const count = fixtures.data?.length ?? 0;
  return (
    <>
      <p role="status" className={styles.intro}>
        {count === 0 ? t('setupGuide.fixtures.none') : t('setupGuide.fixtures.count', { count })}
      </p>
      <AddFixturesForm
        key={round}
        variant="dialog"
        onDone={() => setRound((current) => current + 1)}
      />
    </>
  );
}

/**
 * Setup guide: flash the patched fixtures one after the other with Highlight (output only, nothing is
 * recorded), and ask whether each one did. Nothing flashes until the person starts it, and it stops
 * when the step is left.
 */
export function GuideFlashTest({ hasShow }: { hasShow: boolean }) {
  const { t } = useTranslation();
  const client = useClient();
  const query = useFixtures();
  const blind = useProgrammer()?.mode === 'blind';
  const [index, setIndex] = useState<number | null>(null);
  const [finished, setFinished] = useState(false);
  const [dark, setDark] = useState<Fixture[]>([]);
  const [error, setError] = useState<string | null>(null);

  const fixtures = (hasShow ? (query.data ?? []) : [])
    .filter((fixture) => fixture.patch !== null)
    .sort((a, b) => a.number - b.number);
  const current = index === null ? undefined : fixtures[index];
  const currentId = current?.id;

  useEffect(() => {
    if (!currentId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flash = async (on: boolean): Promise<void> => {
      try {
        await client.command(programmerHighlight, { on });
      } catch (caught) {
        if (!stopped) setError(errorMessage(t, caught));
        return;
      }
      if (!stopped) {
        timer = setTimeout(() => {
          inFlight = flash(!on);
        }, FLASH_MS);
      }
    };
    const begin = async () => {
      setError(null);
      try {
        await client.command(selectionSet, { fixtureIds: [currentId] });
      } catch (caught) {
        if (!stopped) setError(errorMessage(t, caught));
        return;
      }
      if (!stopped) await flash(true);
    };
    let inFlight = begin();
    return () => {
      stopped = true;
      clearTimeout(timer);
      // After the call in flight, so a late "on" cannot leave the light at full.
      void inFlight
        .then(() => client.command(programmerHighlight, { on: false }))
        .catch(() => undefined);
    };
  }, [client, currentId, t]);

  const start = () => {
    setDark([]);
    setFinished(false);
    setIndex(0);
  };
  const answer = (works: boolean) => {
    if (!current || index === null) return;
    if (!works) setDark((list) => [...list, current]);
    if (index + 1 < fixtures.length) setIndex(index + 1);
    else {
      setIndex(null);
      setFinished(true);
    }
  };

  if (fixtures.length === 0) return <p>{t('setupGuide.test.none')}</p>;
  if (blind) return <p>{t('setupGuide.test.blind')}</p>;
  return (
    <div className={styles.test}>
      {current?.patch && index !== null ? (
        <>
          <div role="status" className={styles.now}>
            <strong>
              {t('setupGuide.test.now', { number: current.number, name: current.name })}
            </strong>
            <span>
              {t('setupGuide.test.where', {
                universe: current.patch.universe,
                address: current.patch.address,
                index: index + 1,
                total: fixtures.length,
              })}
            </span>
          </div>
          <div className={styles.file}>
            <Button size="touch" variant="primary" onClick={() => answer(true)}>
              {t('setupGuide.test.works')}
            </Button>
            <Button size="touch" onClick={() => answer(false)}>
              {t('setupGuide.test.fails')}
            </Button>
            <Button size="touch" variant="ghost" onClick={() => setIndex(null)}>
              {t('setupGuide.test.stop')}
            </Button>
          </div>
        </>
      ) : (
        <>
          {finished && dark.length === 0 ? (
            <p role="status">{t('setupGuide.test.allGood')}</p>
          ) : null}
          {finished && dark.length > 0 ? (
            <div>
              <p>{t('setupGuide.test.problems')}</p>
              <ul className={styles.next}>
                {dark.map((fixture) => (
                  <li key={fixture.id}>
                    {fixture.number} {fixture.name} ({fixture.patch?.universe}/
                    {fixture.patch?.address})
                  </li>
                ))}
              </ul>
              <p className={styles.intro}>{t('setupGuide.test.advice')}</p>
            </div>
          ) : null}
          <div>
            <Button size="touch" onClick={start}>
              {finished ? t('setupGuide.test.again') : t('setupGuide.test.start')}
            </Button>
          </div>
        </>
      )}
      {error ? <ErrorBanner title={error} /> : null}
    </div>
  );
}
