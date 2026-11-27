import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ALL_PARTS, LIVE_PARTS, NO_PARTS, PASTE_FAMILIES, anyPart } from '../lib/cue-clipboard.js';
import type { PasteFamily, PasteParts } from '../lib/cue-clipboard.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Modal } from '../ui/dialog.js';
import styles from './paste-special-dialog.module.css';

type Flag = Exclude<keyof PasteParts, 'families'>;
const FLAGS: readonly Flag[] = ['fade', 'trigger', 'link', 'mark', 'mode', 'text', 'effects'];

export interface PasteSpecialDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** How many cues are on the clipboard, and how many cues they would be written onto. */
  copied: number;
  /** The clip was copied from Live: only fixture values and effects, merged into the cues. */
  live?: boolean;
  targets: number;
  /** Replaces the usual sentence under the title (the fixture menu words it for fixtures). */
  description?: string;
  busy: boolean;
  onPaste: (parts: PasteParts) => void;
  /** The dialog closed: put the keyboard focus back on the cues (so Ctrl+Z works at once). */
  onClosed?: () => void;
}

/**
 * Paste Special: choose which parts of the copied cues to bring along. With cues selected the
 * chosen parts replace those of the selected cues; with none they make new cues that hold just
 * those parts. A clip copied from Live only has fixture values and effects, which are merged
 * into the selected cues instead.
 */
export function PasteSpecialDialog(props: PasteSpecialDialogProps) {
  const { t } = useTranslation();
  const live = props.live === true;
  const everything = live ? LIVE_PARTS : ALL_PARTS;
  const [parts, setParts] = useState<PasteParts>(everything);
  // Every opening starts with everything ticked.
  useEffect(() => {
    if (props.open) setParts(everything);
  }, [props.open, everything]);
  const setFlag = (flag: Flag, on: boolean) => setParts((current) => ({ ...current, [flag]: on }));
  const setFamily = (family: PasteFamily, on: boolean) =>
    setParts((current) => ({ ...current, families: { ...current.families, [family]: on } }));
  const onlyAll = (on: boolean) => setParts(on ? everything : NO_PARTS);

  return (
    <Modal
      open={props.open}
      onOpenChange={props.onOpenChange}
      onCloseAutoFocus={(event) => {
        if (!props.onClosed) return;
        event.preventDefault();
        props.onClosed();
      }}
      title={t('cueMenu.special.title')}
      description={
        props.description !== undefined
          ? props.description
          : live
            ? props.targets > 0
              ? t('cueMenu.special.liveOnto', { count: props.targets })
              : t('cueMenu.special.liveAsNew')
            : props.targets > 0
              ? t('cueMenu.special.onto', { count: props.targets })
              : t('cueMenu.special.asNew', { count: props.copied })
      }
      footer={
        <>
          <Button size="touch" onClick={() => props.onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button
            size="touch"
            variant="primary"
            disabled={props.busy || !anyPart(parts)}
            onClick={() => props.onPaste(parts)}
          >
            {t('cueMenu.special.paste')}
          </Button>
        </>
      }
    >
      <div className={styles.all}>
        <Button size="touch" onClick={() => onlyAll(true)}>
          {t('cueMenu.special.selectAll')}
        </Button>
        <Button size="touch" onClick={() => onlyAll(false)}>
          {t('cueMenu.special.selectNone')}
        </Button>
      </div>
      {live ? null : (
        <fieldset className={styles.group}>
          <legend>{t('cueMenu.special.cueGroup')}</legend>
          {FLAGS.map((flag) => (
            <label key={flag} className={controls.checkbox}>
              <input
                type="checkbox"
                checked={parts[flag]}
                onChange={(event) => setFlag(flag, event.target.checked)}
              />
              {t(`cueMenu.special.part.${flag}`)}
            </label>
          ))}
        </fieldset>
      )}
      <fieldset className={styles.group}>
        <legend>{t('cueMenu.special.valuesGroup')}</legend>
        {PASTE_FAMILIES.map((family) => (
          <label key={family} className={controls.checkbox}>
            <input
              type="checkbox"
              checked={parts.families[family]}
              onChange={(event) => setFamily(family, event.target.checked)}
            />
            {t(`cueMenu.special.family.${family}`)}
          </label>
        ))}
        {live ? (
          <label className={controls.checkbox}>
            <input
              type="checkbox"
              checked={parts.effects}
              onChange={(event) => setFlag('effects', event.target.checked)}
            />
            {t('cueMenu.special.part.effects')}
          </label>
        ) : null}
      </fieldset>
    </Modal>
  );
}
