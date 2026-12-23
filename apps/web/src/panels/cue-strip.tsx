import type { CueRecord } from '@beacon/core';
import { useEffect, useRef } from 'react';
import type { KeyboardEvent, MouseEvent, ReactNode, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { formatSeconds, triggerWait } from '../lib/cue-format.js';
import { CueFill } from './cue-fill.js';
import { interactionProps } from './cue-dnd.js';
import type { CueInteraction } from './cue-dnd.js';
import type { CueFillState } from './cue-fill.js';
import { LimitMark } from '../ui/limit-mark.js';
import styles from './cue-strip.module.css';

/** The values a card edits in place. */
export type StripField = 'number' | 'name' | 'fade' | 'wait';

/**
 * A second click on a field of the selected card edits it, once this long has passed without the
 * click becoming a double-click (which opens the Edit dialog instead). Windows' default
 * double-click time is 500 ms.
 */
export const SLOW_CLICK_MS = 500;

export interface CueStripProps {
  cues: readonly CueRecord[];
  selection: readonly string[];
  scroller: RefObject<HTMLDivElement | null>;
  label: string;
  isLive: (cue: CueRecord) => boolean;
  isNext: (cue: CueRecord) => boolean;
  isRemoved: (cue: CueRecord) => boolean;
  /** The limits a cue has values past. */
  markOf: (cue: CueRecord) => string | undefined;
  /** The transition to draw as the card's background, or `null`. */
  fillOf: (cue: CueRecord) => CueFillState | null;
  onCardClick: (event: MouseEvent, id: string) => void;
  /** Double-click (or Enter / F2) on a card: open the cue's Edit dialog. */
  onOpen: (id: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  /** Drag and drop to reorder, and the right-click menu. */
  interaction: CueInteraction;
  /** Whether fields can be edited in place (a slow click on the selected card). */
  editable: boolean;
  /** The input of the field being edited, or `null` for a field that shows its value. */
  fieldEditor: (id: string, field: StripField) => ReactNode;
  /** Start editing a field in place. */
  onEditField: (id: string, field: StripField) => void;
}

/**
 * The cues of a cuelist laid out left to right as cards on a scrolling strip, like a timeline:
 * the number and the Block / M pills on the top row, the name below, then timing. The same state as the table's
 * rows: selected (yellow border and yellow text), running (green, filling during the fade), next,
 * and being released. A slow second click on the number, name, fade or follow/wait time of the
 * selected card edits it in place (Enter or clicking away saves, Escape cancels).
 */
export function CueStrip(props: CueStripProps) {
  const { t } = useTranslation();
  const secs = (seconds: number) => t('cueSheet.strip.seconds', { time: formatSeconds(seconds) });
  const slowClick = useRef<number | null>(null);
  /** A field is being edited in place (as of the last render). */
  const editingNow = useRef(false);
  /** The current click began while a field was being edited: it only closes that editor. */
  const pressedWhileEditing = useRef(false);
  let anyEditing = false;

  const cancelSlowClick = () => {
    if (slowClick.current !== null) window.clearTimeout(slowClick.current);
    slowClick.current = null;
  };
  useEffect(() => cancelSlowClick, []);
  // After each render: whether this render showed an editor (`anyEditing` is set while the
  // cards below are built, before effects run).
  useEffect(() => {
    editingNow.current = anyEditing;
  });

  /** Click #2 on a field of the card that was already the only selected one: edit it, later. */
  const onFieldClick = (event: MouseEvent, id: string, field: StripField) => {
    if (!props.editable || event.detail > 1) return;
    // Clicking away from an open editor saves it and goes back to the selected card; it never
    // opens another field's editor.
    if (pressedWhileEditing.current) return;
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    if (props.selection.length !== 1 || props.selection[0] !== id) return;
    slowClick.current = window.setTimeout(() => {
      slowClick.current = null;
      props.onEditField(id, field);
    }, SLOW_CLICK_MS);
  };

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
      // Any other click, or a drag, calls off a pending slow-click edit.
      onPointerDownCapture={() => {
        pressedWhileEditing.current = editingNow.current;
      }}
      onClickCapture={cancelSlowClick}
      onDragStartCapture={cancelSlowClick}
    >
      {props.cues.map((cue) => {
        const selected = props.selection.includes(cue.id);
        const live = props.isLive(cue);
        const next = props.isNext(cue);
        const removed = props.isRemoved(cue);
        const mark = props.markOf(cue);
        const fill = props.fillOf(cue);
        const fading = fill !== null && fill.progress < 1;
        const done = fill?.kind === 'done' && !live;
        const releasing = fill?.kind === 'out';
        const paused = live && fill?.paused === true;
        const wait = triggerWait(cue.trigger);
        let editing = false;
        /** A value that a slow click edits in place. */
        const field = (name: StripField, content: ReactNode, className = '') => {
          const input = props.fieldEditor(cue.id, name);
          if (input) {
            editing = true;
            anyEditing = true;
          }
          return (
            <span
              className={`${styles.field} ${className}`}
              data-field={name}
              data-editing={input ? 'true' : undefined}
              onClick={(event) => onFieldClick(event, cue.id, name)}
            >
              {input ?? content}
            </span>
          );
        };
        const number = field('number', cue.number, styles.number);
        const name = field('name', cue.name || t('cueSheet.strip.unnamed'), styles.name);
        const fade = field('fade', secs(cue.timing.fadeSec));
        // Its own line: Go, Follow / Wait and their time, or Timecode and its frame.
        const triggerLabel = t(`cueSheet.trigger.${cue.trigger.kind}`);
        const triggerValue =
          cue.trigger.kind === 'go'
            ? null
            : cue.trigger.kind === 'timecode'
              ? cue.trigger.frame
              : field('wait', secs(wait ?? 0));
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
            data-editing={editing ? 'true' : undefined}
            title={live ? t('cueSheet.liveTitle') : next ? t('cueSheet.nextTitle') : undefined}
            onClick={(event) => props.onCardClick(event, cue.id)}
            onDoubleClick={() => {
              cancelSlowClick();
              props.onOpen(cue.id);
            }}
            {...interactionProps(props.interaction, cue.id)}
          >
            {fill ? <CueFill fill={fill} /> : null}
            {/* First line: the number with the Block / M pills (and the state tags). */}
            <div className={styles.head}>
              {number}
              <span className={styles.tags}>
                {mark ? <LimitMark label={t('limits.mark.cue', { rules: mark })} /> : null}
                {cue.mode === 'blocked' ? (
                  <span className={styles.pill} title={t('cueSheet.modeTitle')}>
                    {t('cueSheet.strip.block')}
                  </span>
                ) : null}
                {cue.markEnabled ? (
                  <span className={styles.pill} title={t('cueSheet.help.mark')}>
                    {t('cueSheet.markShort')}
                  </span>
                ) : null}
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
            {/* Its own line: the name. */}
            <div className={styles.nameLine}>{name}</div>
            <dl className={styles.timing}>
              <div>
                <dt>{t('cueSheet.column.fade')}</dt>
                <dd>{fade}</dd>
              </div>
              <div>
                <dt>{triggerLabel}</dt>
                {triggerValue === null ? null : <dd>{triggerValue}</dd>}
              </div>
            </dl>
            {cue.link ? (
              <div className={styles.meta}>
                <span className={styles.chip}>{t('cueSheet.strip.linked')}</span>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
