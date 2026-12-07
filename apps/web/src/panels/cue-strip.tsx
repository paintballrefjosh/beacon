import type { CueRecord } from '@beacon/core';
import type { KeyboardEvent, MouseEvent, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { stopEffectsOf } from '../api/effects-contract.js';
import { formatSeconds, triggerWait } from '../lib/cue-format.js';
import { CueFill } from './cue-fill.js';
import { interactionProps } from './cue-dnd.js';
import type { CueInteraction } from './cue-dnd.js';
import type { CueFillState } from './cue-fill.js';
import styles from './cue-strip.module.css';

export interface CueStripProps {
  cues: readonly CueRecord[];
  selection: readonly string[];
  scroller: RefObject<HTMLDivElement | null>;
  label: string;
  isLive: (cue: CueRecord) => boolean;
  isNext: (cue: CueRecord) => boolean;
  isRemoved: (cue: CueRecord) => boolean;
  /** The transition to draw as the card's background, or `null`. */
  fillOf: (cue: CueRecord) => CueFillState | null;
  onCardClick: (event: MouseEvent, id: string) => void;
  /** Double-click (or Enter / F2) on a card: open the cue's Edit dialog. */
  onOpen: (id: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  /** Drag and drop to reorder, and the right-click menu. */
  interaction: CueInteraction;
}

/**
 * The cues of a cuelist laid out left to right as cards on a scrolling strip, like a timeline:
 * number and name on the top row, then timing. The same state as the table's rows: selected
 * (yellow border), running (green, filling during the fade), next, and being released.
 */
export function CueStrip(props: CueStripProps) {
  const { t } = useTranslation();
  const secs = (seconds: number) => t('cueSheet.strip.seconds', { time: formatSeconds(seconds) });

  return (
    <div
      ref={props.scroller}
      className={styles.strip}
      role="listbox"
      aria-orientation="horizontal"
      aria-multiselectable="true"
      aria-label={props.label}
      tabIndex={0}
      onKeyDown={props.onKeyDown}
    >
      {props.cues.map((cue) => {
        const selected = props.selection.includes(cue.id);
        const live = props.isLive(cue);
        const next = props.isNext(cue);
        const removed = props.isRemoved(cue);
        const fill = props.fillOf(cue);
        const fading = fill !== null && fill.progress < 1;
        const done = fill?.kind === 'done' && !live;
        const releasing = fill?.kind === 'out';
        const paused = live && fill?.paused === true;
        const wait = triggerWait(cue.trigger);
        const stops = stopEffectsOf(cue).length;
        const trigger =
          cue.trigger.kind === 'go'
            ? t('cueSheet.trigger.go')
            : cue.trigger.kind === 'timecode'
              ? cue.trigger.frame
              : `${t(`cueSheet.trigger.${cue.trigger.kind}`)} ${secs(wait ?? 0)}`;
        return (
          <div
            key={cue.id}
            className={`${styles.card} ${selected ? styles.selected : ''} ${live ? styles.live : ''} ${done ? styles.done : ''} ${next ? styles.next : ''} ${removed ? styles.removed : ''}`}
            role="option"
            aria-selected={selected}
            aria-current={live ? 'true' : undefined}
            aria-label={t('cueSheet.strip.cardLabel', { number: cue.number, name: cue.name })}
            data-id={cue.id}
            data-number={cue.number}
            data-live={live ? 'true' : undefined}
            data-next={next ? 'true' : undefined}
            data-releasing={releasing ? 'true' : undefined}
            data-done={done ? 'true' : undefined}
            data-receding={fill?.kind === 'back' ? 'true' : undefined}
            data-paused={paused ? 'true' : undefined}
            data-fading={fading ? 'true' : undefined}
            data-removed={removed ? 'true' : undefined}
            title={live ? t('cueSheet.liveTitle') : next ? t('cueSheet.nextTitle') : undefined}
            onClick={(event) => props.onCardClick(event, cue.id)}
            onDoubleClick={() => props.onOpen(cue.id)}
            {...interactionProps(props.interaction, cue.id)}
          >
            {fill ? <CueFill fill={fill} /> : null}
            <div className={styles.head}>
              <span className={styles.number}>{cue.number}</span>
              <span className={styles.name}>{cue.name || t('cueSheet.strip.unnamed')}</span>
              <span className={styles.tags}>
                {live ? (
                  <span className={`${styles.tag} ${styles.tagLive}`}>
                    {t('cueSheet.strip.live')}
                  </span>
                ) : null}
                {paused ? (
                  <span className={`${styles.tag} ${styles.tagPaused}`}>
                    {t('cueSheet.strip.paused')}
                  </span>
                ) : null}
                {fill?.kind === 'out' ? (
                  <span className={`${styles.tag} ${styles.tagOut}`}>
                    {t('cueSheet.strip.releasing')}
                  </span>
                ) : null}
                {next ? (
                  <span className={`${styles.tag} ${styles.tagNext}`}>
                    {t('cueSheet.strip.next')}
                  </span>
                ) : null}
              </span>
            </div>
            <dl className={styles.timing}>
              <div className={styles.wide}>
                <dt>{t('cueSheet.column.fade')}</dt>
                <dd>{secs(cue.timing.fadeSec)}</dd>
              </div>
            </dl>
            <div className={styles.meta}>
              <span className={styles.chip} data-kind={cue.mode}>
                {t(`cueSheet.mode.${cue.mode}`)}
              </span>
              <span className={styles.chip}>{trigger}</span>
              {cue.effects.length > 0 ? (
                <span className={styles.chip}>
                  {t('cueSheet.fx.badge', { count: cue.effects.length })}
                </span>
              ) : null}
              {stops > 0 ? (
                <span className={styles.chip}>{t('cueSheet.fx.stops', { count: stops })}</span>
              ) : null}
              {cue.link ? <span className={styles.chip}>{t('cueSheet.strip.linked')}</span> : null}
              {cue.markEnabled ? (
                <span className={styles.chip} title={t('cueSheet.help.mark')}>
                  {t('cueSheet.markShort')}
                </span>
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}
