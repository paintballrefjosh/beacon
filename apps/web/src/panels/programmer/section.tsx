import type { FixtureValues, PresetFamily } from '@beacon/core';
import { useContext } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { PresetLinksContext } from '../../api/preset-links.js';
import type { LiveCommand } from '../../api/live-command.js';
import type { ProgrammerLayout } from '../../lib/programmer-model.js';
import { useEditTargetState } from '../../state/edit-target.js';
import { Button } from '../../ui/button.js';
import { CloseIcon } from '../../ui/icons.js';
import { LinkIcon } from '../../ui/m8-icons.js';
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

const FAMILY_OF_SECTION: Readonly<Record<string, PresetFamily>> = {
  intensity: 'Intensity',
  color: 'Color',
  position: 'Position',
  beam: 'Beam',
};

export function SectionFrame(props: SectionFrameProps) {
  const { t } = useTranslation();
  // Values live in the programmer, or in the cue being edited.
  const inCue = useEditTargetState().kind === 'cue';
  const family = FAMILY_OF_SECTION[props.testId ?? ''];
  const links = useContext(PresetLinksContext);
  const linked = (family && links.get(family)) ?? [];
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
        {linked.length > 0 ? (
          <span
            className={styles.presetLink}
            title={t('presetLink.linkedHint')}
            data-testid="preset-link"
          >
            <LinkIcon size={12} />
            {linked.join(', ')}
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
