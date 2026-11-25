import type { RoomObjectType } from '@beacon/core';
import { useTranslation } from 'react-i18next';
import type { TranslationKey } from '../../i18n/index.js';
import type { RoomTool } from '../../lib/plan/room-editor.js';
import { RedoIcon, UndoIcon } from '../../ui/rig-icons.js';
import { ROOM_TYPE_ICONS, SelectToolIcon } from './room-icons.js';
import styles from './room.module.css';

export interface RoomPaletteProps {
  tool: RoomTool;
  onTool: (tool: RoomTool) => void;
  /** What Undo and Redo would do, `null` when there is nothing. */
  undoSummary: string | null;
  redoSummary: string | null;
  onUndo: () => void;
  onRedo: () => void;
}

const GROUPS: { key: TranslationKey; tools: readonly RoomTool[] }[] = [
  { key: 'plan.room.groups.select', tools: ['select'] },
  {
    key: 'plan.room.groups.shapes',
    tools: ['stage', 'rectangle', 'ellipse', 'line', 'polyline'],
  },
  { key: 'plan.room.groups.rigging', tools: ['truss', 'batten', 'pipe'] },
  {
    key: 'plan.room.groups.people',
    tools: [
      'person',
      'chair',
      'chair-row',
      'drum-kit',
      'piano',
      'keyboard',
      'podium',
      'screen',
      'label',
    ],
  },
];

/** The tools of room edit mode: select, shapes, rigging, people and furniture. */
export function RoomPalette({
  tool,
  onTool,
  undoSummary,
  redoSummary,
  onUndo,
  onRedo,
}: RoomPaletteProps) {
  const { t } = useTranslation();
  return (
    <div className={styles.palette} data-testid="room-palette">
      {GROUPS.map((group) => (
        <div key={group.key} className={styles.group} role="group" aria-label={t(group.key)}>
          {group.tools.map((entry) => {
            const Icon = entry === 'select' ? SelectToolIcon : ROOM_TYPE_ICONS[entry];
            return (
              <button
                key={entry}
                type="button"
                className={styles.tool}
                aria-pressed={tool === entry}
                aria-label={t(`plan.room.tools.${entry}` as TranslationKey)}
                data-testid={`room-tool-${entry}`}
                title={t(`plan.room.hints.${entry}` as TranslationKey)}
                onClick={() => onTool(entry)}
              >
                <Icon size={18} />
              </button>
            );
          })}
        </div>
      ))}
      <div className={styles.group} role="group" aria-label={t('plan.room.groups.history')}>
        <button
          type="button"
          className={styles.tool}
          disabled={undoSummary === null}
          aria-label={t('plan.room.undo')}
          title={
            undoSummary
              ? t('plan.room.undoTitle', { summary: undoSummary })
              : t('plan.room.nothingToUndo')
          }
          data-testid="room-undo"
          onClick={onUndo}
        >
          <UndoIcon size={18} />
        </button>
        <button
          type="button"
          className={styles.tool}
          disabled={redoSummary === null}
          aria-label={t('plan.room.redo')}
          title={
            redoSummary
              ? t('plan.room.redoTitle', { summary: redoSummary })
              : t('plan.room.nothingToRedo')
          }
          data-testid="room-redo"
          onClick={onRedo}
        >
          <RedoIcon size={18} />
        </button>
      </div>
      <p className={styles.tip} data-testid="room-tip">
        <strong>{t(`plan.room.tools.${tool}` as TranslationKey)}</strong> {t(tipKey(tool))}
      </p>
    </div>
  );
}

function tipKey(tool: RoomTool): TranslationKey {
  if (tool === 'select') return 'plan.room.tip.select';
  if (tool === 'polyline') return 'plan.room.tip.polyline';
  return DRAGGED.has(tool) ? 'plan.room.tip.drag' : 'plan.room.tip.place';
}

const DRAGGED: ReadonlySet<RoomObjectType> = new Set([
  'stage',
  'rectangle',
  'ellipse',
  'line',
  'truss',
  'batten',
  'pipe',
  'chair-row',
  'screen',
]);
