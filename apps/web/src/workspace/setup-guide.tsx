import { PIN_MIN_LENGTH, showCreate, showOpen, userCreate, venueCreate } from '@beacon/core';
import type { ShowId } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAdminSettings } from '../api/admin.js';
import { useStatus } from '../api/queries.js';
import { useClient } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { GUIDE_OUTPUTS, guideOutputConfig } from '../lib/guide-outputs.js';
import type { GuideOutput } from '../lib/guide-outputs.js';
import { lanAccessOn } from '../lib/remote-urls.js';
import { readShowFile } from '../lib/show-file.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Modal } from '../ui/dialog.js';
import { ErrorBanner, Field } from '../ui/field.js';
import { pageRequests } from './page-request.js';
import { GuideFixtures, GuideFlashTest } from './setup-guide-fixtures.js';
import styles from './setup-guide.module.css';

const STEPS = ['show', 'lights', 'fixtures', 'test', 'network', 'people', 'done'] as const;
type Step = (typeof STEPS)[number];
type ShowChoice = 'new' | 'import' | 'skip';

/** One answer of a step: a radio button with a title and an explanation. */
function Choice(props: {
  name: string;
  checked: boolean;
  title: string;
  hint: string;
  onSelect: () => void;
}) {
  return (
    <label className={styles.choice} data-checked={props.checked || undefined}>
      <input type="radio" name={props.name} checked={props.checked} onChange={props.onSelect} />
      <span>
        <strong>{props.title}</strong>
        <small>{props.hint}</small>
      </span>
    </label>
  );
}

/**
 * The setup guide: opens by itself after the first Admin is created, and from the Help menu. It asks
 * for what a new installation needs: a show, how the lights are connected, the lights themselves (with
 * a test that flashes each one), whether other devices may connect, and a first Operator. Every step can be skipped,
 * and each is applied when its Next button is pressed, so closing the guide keeps what was done.
 */
export function SetupGuide({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const client = useClient();
  const queryClient = useQueryClient();
  const status = useStatus();
  const settings = useAdminSettings(open);
  const lanOn = lanAccessOn(settings.data ? settings.data['network.host'] : null) === true;
  const hasShow = Boolean(status.data?.currentShowId);

  const [step, setStep] = useState<Step>('show');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showChoice, setShowChoice] = useState<ShowChoice>('new');
  const [venueName, setVenueName] = useState('');
  const [showName, setShowName] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [output, setOutput] = useState<GuideOutput>('keep');
  const [lan, setLan] = useState(false);
  const [restart, setRestart] = useState(false);
  const [person, setPerson] = useState('');
  const [pin, setPin] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  /** Next or Back was pressed, so the heading of the new step takes the keyboard. */
  const moved = useRef(false);
  /** The venue made by an attempt that then failed, so trying again does not make a second one. */
  const madeVenue = useRef<string | null>(null);
  const madeShow = useRef<ShowId | null>(null);

  useEffect(() => {
    if (!open) return;
    setStep('show');
    setError(null);
    setShowChoice(hasShow ? 'skip' : 'new');
    setVenueName('');
    setShowName(t('setupGuide.show.defaultName'));
    setFile(null);
    setOutput('keep');
    setRestart(false);
    setPerson('');
    setPin('');
    madeVenue.current = null;
    madeShow.current = null;
    // Only when the guide opens: what it changes must not reset its answers.
  }, [open]);
  useEffect(() => setLan(lanOn), [lanOn]);

  const index = STEPS.indexOf(step);
  const goTo = (next: number) => {
    setError(null);
    setStep(STEPS[Math.min(Math.max(next, 0), STEPS.length - 1)] ?? 'done');
    moved.current = true;
  };
  // The screen changed under the button: take keyboard and screen reader users along. At once, not a
  // frame later: by then someone may be typing in a field of the new step.
  useLayoutEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    heading.current?.focus();
  }, [step]);

  const personFilled = person.trim() !== '' || pin !== '';
  const valid: Record<Step, boolean> = {
    show:
      showChoice === 'skip' ||
      (showChoice === 'import' ? file !== null : venueName.trim() !== '' && showName.trim() !== ''),
    lights: true,
    fixtures: true,
    test: true,
    network: true,
    people: !personFilled || (person.trim() !== '' && pin.length >= PIN_MIN_LENGTH),
    done: true,
  };

  const applyShow = async () => {
    if (showChoice === 'skip') return;
    if (!madeShow.current) {
      if (showChoice === 'import') {
        if (!file) return;
        madeShow.current = (await client.importShow(file)).show.id;
      } else {
        madeVenue.current ??= (
          await client.command(venueCreate, {
            name: venueName.trim(),
            captions: {
              upstage: t('plan.room.caption.upstage'),
              audience: t('plan.room.caption.audience'),
            },
          })
        ).id;
        madeShow.current = (
          await client.command(showCreate, { name: showName.trim(), venueId: madeVenue.current })
        ).id;
      }
    }
    await client.command(showOpen, { showId: madeShow.current });
    // Coming back to this step must not make the same show again.
    setShowChoice('skip');
    madeVenue.current = null;
    madeShow.current = null;
  };

  const apply: Record<Step, () => Promise<void>> = {
    show: applyShow,
    lights: async () => {
      if (output === 'keep') return;
      await client.putOutputs(guideOutputConfig(await client.getOutputs(), output));
    },
    // The form and the test act by themselves; Next only goes on.
    fixtures: () => Promise.resolve(),
    test: () => Promise.resolve(),
    network: async () => {
      if (lan === lanOn) return;
      await client.updateSettings({ 'network.host': lan ? '0.0.0.0' : '127.0.0.1' });
      setRestart(true);
    },
    people: async () => {
      if (!personFilled) return;
      await client.command(userCreate, { name: person.trim(), role: 'operator', pin });
      setPerson('');
      setPin('');
    },
    done: () => Promise.resolve(),
  };

  const next = async () => {
    if (busy || !valid[step]) return;
    setBusy(true);
    setError(null);
    try {
      await apply[step]();
      await queryClient.invalidateQueries();
      goTo(index + 1);
    } catch (caught) {
      setError(errorMessage(t, caught));
    } finally {
      setBusy(false);
    }
  };

  const pickFile = async (picked: File) => {
    const info = await readShowFile(picked).catch(() => null);
    setFile(info ? picked : null);
    setError(info ? null : t('importShow.notShowFile'));
  };

  const finish = (page?: 'patch') => {
    onClose();
    if (page) pageRequests.request({ page });
  };

  return (
    <Modal
      open={open}
      onOpenChange={(value) => !value && !busy && onClose()}
      wide
      title={t('setupGuide.title')}
      footer={
        step === 'done' ? (
          <>
            <Button size="touch" onClick={() => finish()}>
              {t('common.close')}
            </Button>
            <Button size="touch" variant="primary" onClick={() => finish('patch')}>
              {t('setupGuide.done.patch')}
            </Button>
          </>
        ) : (
          <>
            {index > 0 ? (
              <Button size="touch" disabled={busy} onClick={() => goTo(index - 1)}>
                {t('setupGuide.back')}
              </Button>
            ) : null}
            <Button
              size="touch"
              variant="primary"
              disabled={busy || !valid[step]}
              onClick={() => void next()}
            >
              {busy ? t('setupGuide.working') : t('setupGuide.next')}
            </Button>
          </>
        )
      }
    >
      <div className={styles.guide} data-testid="setup-guide" data-step={step}>
        <p className={styles.progress}>
          {t('setupGuide.progress', { step: index + 1, total: STEPS.length })}
        </p>
        <h3 ref={heading} tabIndex={-1} className={styles.heading}>
          {t(`setupGuide.${step}.title`)}
        </h3>
        <p className={styles.intro}>{t(`setupGuide.${step}.intro`)}</p>

        {step === 'show' ? (
          <>
            <div
              className={styles.choices}
              role="radiogroup"
              aria-label={t('setupGuide.show.title')}
            >
              {(['new', 'import', 'skip'] as const).map((choice) => (
                <Choice
                  key={choice}
                  name="guide-show"
                  checked={showChoice === choice}
                  title={t(`setupGuide.show.${choice}`)}
                  hint={t(`setupGuide.show.${choice}Hint`)}
                  onSelect={() => setShowChoice(choice)}
                />
              ))}
            </div>
            {showChoice === 'new' ? (
              <div className={styles.fields}>
                <Field label={t('setupGuide.show.venueName')}>
                  <input
                    className={controls.input}
                    value={venueName}
                    maxLength={200}
                    placeholder={t('setupGuide.show.venueExample')}
                    onChange={(event) => setVenueName(event.target.value)}
                  />
                </Field>
                <Field label={t('setupGuide.show.showName')}>
                  <input
                    className={controls.input}
                    value={showName}
                    maxLength={200}
                    onChange={(event) => setShowName(event.target.value)}
                  />
                </Field>
              </div>
            ) : null}
            {showChoice === 'import' ? (
              <div className={styles.file}>
                <Button size="touch" onClick={() => fileInput.current?.click()}>
                  {file ? t('importShow.chooseOther') : t('importShow.choose')}
                </Button>
                {file ? <span>{file.name}</span> : null}
                <input
                  ref={fileInput}
                  type="file"
                  hidden
                  accept=".beaconshow"
                  aria-label={t('importShow.choose')}
                  data-testid="guide-show-file"
                  onChange={(event) => {
                    const picked = event.target.files?.[0];
                    event.target.value = '';
                    if (picked) void pickFile(picked);
                  }}
                />
              </div>
            ) : null}
          </>
        ) : null}

        {step === 'lights' ? (
          <div
            className={styles.choices}
            role="radiogroup"
            aria-label={t('setupGuide.lights.title')}
          >
            {GUIDE_OUTPUTS.map((choice) => (
              <Choice
                key={choice}
                name="guide-output"
                checked={output === choice}
                title={t(`setupGuide.lights.${choice}`)}
                hint={t(`setupGuide.lights.${choice}Hint`)}
                onSelect={() => setOutput(choice)}
              />
            ))}
          </div>
        ) : null}

        {step === 'fixtures' ? <GuideFixtures hasShow={hasShow} /> : null}
        {step === 'test' ? <GuideFlashTest hasShow={hasShow} /> : null}

        {step === 'network' ? (
          <div
            className={styles.choices}
            role="radiogroup"
            aria-label={t('setupGuide.network.title')}
          >
            <Choice
              name="guide-network"
              checked={!lan}
              title={t('setupGuide.network.local')}
              hint={t('setupGuide.network.localHint')}
              onSelect={() => setLan(false)}
            />
            <Choice
              name="guide-network"
              checked={lan}
              title={t('setupGuide.network.lan')}
              hint={t('setupGuide.network.lanHint')}
              onSelect={() => setLan(true)}
            />
          </div>
        ) : null}

        {step === 'people' ? (
          <div className={styles.fields}>
            <Field label={t('setupGuide.people.name')}>
              <input
                className={controls.input}
                value={person}
                maxLength={200}
                autoComplete="off"
                onChange={(event) => setPerson(event.target.value)}
              />
            </Field>
            <Field
              label={t('setupGuide.people.pin')}
              error={
                pin !== '' && pin.length < PIN_MIN_LENGTH
                  ? t('setup.pinTooShort', { min: PIN_MIN_LENGTH })
                  : undefined
              }
            >
              <input
                className={controls.input}
                type="password"
                inputMode="numeric"
                autoComplete="new-password"
                value={pin}
                onChange={(event) => setPin(event.target.value.replace(/\D/g, ''))}
              />
            </Field>
          </div>
        ) : null}

        {step === 'done' ? (
          <>
            {restart ? (
              <p className={styles.restart} role="status">
                {t('setupGuide.done.restart')}
              </p>
            ) : null}
            <ul className={styles.next}>
              <li>{t('setupGuide.done.nextPatch')}</li>
              <li>{t('setupGuide.done.nextLook')}</li>
              <li>{t('setupGuide.done.nextHelp')}</li>
            </ul>
          </>
        ) : null}
        {error ? <ErrorBanner title={error} /> : null}
      </div>
    </Modal>
  );
}
