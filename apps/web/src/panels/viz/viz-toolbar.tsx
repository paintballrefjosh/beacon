import { useTranslation } from 'react-i18next';
import type { PlanView } from '../../api/plan-looks.js';
import { CAMERA_PRESETS } from '../../lib/viz/camera.js';
import type { CameraPreset } from '../../lib/viz/camera.js';
import type { VizQuality } from '../../lib/viz/prefs.js';
import { planLock, usePlanLocked } from '../../state/plan-lock.js';
import { LockIcon, UnlockIcon } from '../../ui/icons.js';
import { PlanViewLabel } from '../plan/plan-view-label.js';
import styles from '../visualizer3d.module.css';

export interface VizToolbarProps {
  /** What the view shows (the stage, a cue, blind edits) and its label. */
  view: PlanView;
  /** Show the plan lock toggle (people who can edit the patch). */
  canLock: boolean;
  labels: boolean;
  onLabels: (on: boolean) => void;
  beams: boolean;
  onBeams: (on: boolean) => void;
  /** Haze as drawn (the venue's setting or this viewer's choice). */
  haze: boolean;
  onHaze: (on: boolean) => void;
  quality: VizQuality;
  onQuality: (quality: VizQuality) => void;
  onPreset: (preset: CameraPreset) => void;
  onReset: () => void;
  onFrame: () => void;
  summary: string;
  /** Name of the venue's room model, when it has one. */
  roomName?: string | null;
  /** Open the room & scene settings (hidden for people who cannot edit the venue). */
  onOpenScene?: (() => void) | undefined;
  /** Camera and display controls need a scene (WebGL available). */
  disabled: boolean;
}

/** What the view shows, the plan lock, display toggles, camera presets and quality. */
export function VizToolbar(props: VizToolbarProps) {
  const { t } = useTranslation();
  const { disabled } = props;
  const locked = usePlanLocked();
  return (
    <div className={styles.header}>
      <PlanViewLabel view={props.view} testId="viz-view-label" />
      <span className={styles.spacer} />
      {props.canLock ? (
        <button
          type="button"
          className={`${styles.segment} ${styles.toggle}`}
          aria-pressed={locked}
          title={locked ? t('plan.lock.hintLocked') : t('plan.lock.hint')}
          data-testid="viz-lock-toggle"
          onClick={() => planLock.toggle()}
        >
          {locked ? <LockIcon size={16} /> : <UnlockIcon size={16} />}
          {locked ? t('plan.lock.locked') : t('plan.lock.unlocked')}
        </button>
      ) : null}
      <span className={styles.summary} data-testid="visualizer3d-summary" id="visualizer3d-summary">
        {props.summary}
      </span>
      {props.roomName ? (
        <span className={styles.roomName} data-testid="viz-room-name" title={props.roomName}>
          {t('scene.room', { name: props.roomName })}
        </span>
      ) : null}
      {props.onOpenScene ? (
        <button
          type="button"
          className={`${styles.segment} ${styles.toggle}`}
          data-testid="viz-scene-open"
          onClick={props.onOpenScene}
        >
          {t('scene.open')}
        </button>
      ) : null}
      <div className={styles.segmented} role="group" aria-label={t('visualizer3d.camera.label')}>
        {CAMERA_PRESETS.map((preset) => (
          <button
            key={preset}
            type="button"
            className={styles.segment}
            disabled={disabled}
            data-testid={`viz-camera-${preset}`}
            onClick={() => props.onPreset(preset)}
          >
            {t(`visualizer3d.camera.${preset}`)}
          </button>
        ))}
        <button
          type="button"
          className={styles.segment}
          disabled={disabled}
          data-testid="viz-camera-frame"
          onClick={props.onFrame}
        >
          {t('visualizer3d.camera.frame')}
        </button>
        <button
          type="button"
          className={styles.segment}
          disabled={disabled}
          data-testid="viz-camera-reset"
          onClick={props.onReset}
        >
          {t('visualizer3d.camera.reset')}
        </button>
      </div>
      <button
        type="button"
        className={`${styles.segment} ${styles.toggle}`}
        aria-pressed={props.labels}
        data-testid="viz-toggle-labels"
        disabled={disabled}
        onClick={() => props.onLabels(!props.labels)}
      >
        {t('visualizer3d.labels')}
      </button>
      <button
        type="button"
        className={`${styles.segment} ${styles.toggle}`}
        aria-pressed={props.beams}
        data-testid="viz-toggle-beams"
        disabled={disabled}
        onClick={() => props.onBeams(!props.beams)}
      >
        {t('visualizer3d.beams')}
      </button>
      <button
        type="button"
        className={`${styles.segment} ${styles.toggle}`}
        aria-pressed={props.haze}
        data-testid="viz-toggle-haze"
        title={t('visualizer3d.hazeHint')}
        disabled={disabled}
        onClick={() => props.onHaze(!props.haze)}
      >
        {t('visualizer3d.haze')}
      </button>
      <div className={styles.segmented} role="group" aria-label={t('visualizer3d.quality.label')}>
        {(['low', 'high'] as const).map((quality) => (
          <button
            key={quality}
            type="button"
            className={styles.segment}
            aria-pressed={props.quality === quality}
            disabled={disabled}
            data-testid={`viz-quality-${quality}`}
            onClick={() => props.onQuality(quality)}
          >
            {t(`visualizer3d.quality.${quality}`)}
          </button>
        ))}
      </div>
    </div>
  );
}
