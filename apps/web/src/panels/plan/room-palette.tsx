import type { RoomObjectType } from '@beacon/core';
import { useTranslation } from 'react-i18next';
import type { TranslationKey } from '../../i18n/index.js';
import type { RoomTool } from '../../lib/plan/room-editor.js';
import { ROOM_TYPE_ICONS, SelectToolIcon } from './room-icons.js';
import styles from './room.module.css';

export interface RoomPaletteProps {
  tool: RoomTool;
  onTool: (tool: RoomTool) => void;
}

const GROUPS: { key: TranslationKey; tools: readonly RoomTool[] }[] = [
  { key: 'plan.room.groups.select', tools: ['select'] },
  {
    key: 'plan.room.groups.shapes',
    tools: ['rectangle', 'ellipse', 'line', 'polyline'],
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
export function RoomPalette({ tool, onTool }: RoomPaletteProps) {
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
                data-testid={`room-tool-${entry}`}
                title={t(`plan.room.hints.${entry}` as TranslationKey)}
                onClick={() => onTool(entry)}
              >
                <Icon size={16} />
                {t(`plan.room.tools.${entry}` as TranslationKey)}
              </button>
            );
          })}
        </div>
      ))}
      <p className={styles.tip}>{t(tipKey(tool))}</p>
    </div>
  );
}

function tipKey(tool: RoomTool): TranslationKey {
  if (tool === 'select') return 'plan.room.tip.select';
  if (tool === 'polyline') return 'plan.room.tip.polyline';
  return (DRAGGED.has(tool) ? 'plan.room.tip.drag' : 'plan.room.tip.place');
}

const DRAGGED: ReadonlySet<RoomObjectType> = new Set([
  'rectangle',
  'ellipse',
  'line',
  'truss',
  'batten',
  'pipe',
  'chair-row',
  'screen',
]);
