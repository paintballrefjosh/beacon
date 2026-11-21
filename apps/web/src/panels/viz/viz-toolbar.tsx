import { useTranslation } from 'react-i18next';
import { CAMERA_PRESETS } from '../../lib/viz/camera.js';
import type { CameraPreset } from '../../lib/viz/camera.js';
import type { VizQuality } from '../../lib/viz/prefs.js';
import controls from '../../ui/controls.module.css';
import styles from '../visualizer3d.module.css';

export interface VizToolbarProps {
  previewing: boolean;
  onMode: (mode: 'live' | 'preview') => void;
  previewLabel: string;
  mergeLive: boolean;
  onMergeLive: (on: boolean) => void;
  showProgrammer: boolean;
  onShowProgrammer: (on: boolean) => void;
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

/** Live / Preview, display toggles, camera presets and quality. */
export function VizToolbar(props: VizToolbarProps) {
  const { t } = useTranslation();
  const { previewing, disabled } = props;
  return (
    <div className={styles.header}>
      <div className={styles.segmented} role="group" aria-label={t('plan.mode.label')}>
        <button
          type="button"
          className={styles.segment}
          aria-pressed={!previewing}
          data-testid="viz-mode-live"
          onClick={() => props.onMode('live')}
        >
          {t('plan.mode.live')}
        </button>
        <button
          type="button"
          className={`${styles.segment} ${styles.segmentPreview}`}
          aria-pressed={previewing}
          data-testid="viz-mode-preview"
          title={t('plan.mode.previewHint')}
          onClick={() => props.onMode('preview')}
        >
          {t('plan.mode.preview')}
        </button>
      </div>
      {previewing ? (
        <>
          <span className={styles.badge} data-testid="viz-preview-badge">
            {t('plan.preview.badge')}
          </span>
          <span className={styles.previewLabel} role="status" data-testid="viz-preview-label">
            {props.previewLabel}
          </span>
          <label className={controls.checkbox}>
            <input
              type="checkbox"
              checked={props.mergeLive}
              onChange={(event) => props.onMergeLive(event.target.checked)}
            />
            {t('plan.preview.mergeLive')}
          </label>
          <label className={controls.checkbox}>
            <input
              type="checkbox"
              checked={props.showProgrammer}
              onChange={(event) => props.onShowProgrammer(event.target.checked)}
            />
            {t('plan.preview.showProgrammer')}
          </label>
        </>
      ) : null}
      <span className={styles.spacer} />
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
