import type { FixtureValues } from '@beacon/core';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { LiveCommand } from '../../api/live-command.js';
import type { ProgrammerLayout } from '../../lib/programmer-model.js';
import { useEditTargetState } from '../../state/edit-target.js';
import { Button } from '../../ui/button.js';
import { CloseIcon } from '../../ui/icons.js';
import styles from '../programmer.module.css';

/** What every section of the programmer panel gets. */
export interface SectionProps {
  layout: ProgrammerLayout;
  /** The values the programmer holds (all fixtures), `undefined` before the first answer. */
  values: FixtureValues | undefined;
  /** May the actor edit (`program.edit`)? */
  canEdit: boolean;
  run: LiveCommand;
  /** Take attributes out of the programmer again for the given fixtures. */
  release: (attributes: readonly string[], fixtureIds: readonly string[]) => void;
}

export interface SectionFrameProps {
  /** Heading text. */
  title: string;
  /** The programmer holds values of this section (shown like a console's active highlight). */
  active: boolean;
  /** Release the section's values from the programmer. */
  onRelease?: () => void;
  releaseLabel?: string;
  testId?: string;
  children: ReactNode;
}

export function SectionFrame(props: SectionFrameProps) {
  const { t } = useTranslation();
  // Values live in the programmer, or in the cue being edited.
  const inCue = useEditTargetState().kind === 'cue';
  const releaseLabel =
    props.releaseLabel ??
    (inCue
      ? t('editTarget.releaseSection', { section: props.title })
      : t('programmer.releaseSection', { section: props.title }));
  return (
    <section
      className={`${styles.section} ${props.active ? styles.sectionActive : ''}`}
      aria-label={props.title}
      data-section={props.testId}
      data-active={props.active ? 'true' : undefined}
    >
      <header className={styles.sectionHead}>
        <h3 className={styles.sectionTitle}>{props.title}</h3>
        {props.active ? (
          <span className={styles.activeBadge}>
            {inCue ? t('editTarget.inCue') : t('programmer.inProgrammer')}
          </span>
        ) : null}
        <span className={styles.spacer} />
        {props.active && props.onRelease ? (
          <Button aria-label={releaseLabel} title={releaseLabel} onClick={props.onRelease}>
            <CloseIcon size={14} />
            {t('programmer.release')}
          </Button>
        ) : null}
      </header>
      {props.children}
    </section>
  );
}
