import type { DragEvent, MouseEvent } from 'react';

/** Which side of a row or card the pointer is on: where a dragged cue would be dropped. */
export type DropPosition = 'before' | 'after';

/**
 * What a row (table) or card (strip) needs to take part in drag and drop and the context menu.
 * The Cue Sheet owns the state and hands this to both layouts.
 */
export interface CueInteraction {
  /** Cues can be dragged (the user may edit and Show Lock is off). */
  canDrag: boolean;
  dragging: string | null;
  over: { id: string; position: DropPosition } | null;
  onDragStart: (id: string, event: DragEvent) => void;
  onDragOver: (id: string, event: DragEvent) => void;
  onDrop: (id: string, event: DragEvent) => void;
  onDragEnd: () => void;
  onContextMenu: (id: string, event: MouseEvent) => void;
}

/** Before or after the middle of the element under the pointer, along the layout's own axis. */
export function dropPositionOf(
  event: Pick<DragEvent, 'clientX' | 'clientY' | 'currentTarget'>,
  horizontal: boolean,
): DropPosition {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  return horizontal
    ? event.clientX < rect.left + rect.width / 2
      ? 'before'
      : 'after'
    : event.clientY < rect.top + rect.height / 2
      ? 'before'
      : 'after';
}

/** The attributes a row or card gets for the interaction (and for the CSS drop marker). */
export function interactionProps(interaction: CueInteraction, id: string) {
  return {
    draggable: interaction.canDrag,
    onDragStart: (event: DragEvent) => interaction.onDragStart(id, event),
    onDragOver: (event: DragEvent) => interaction.onDragOver(id, event),
    onDrop: (event: DragEvent) => interaction.onDrop(id, event),
    onDragEnd: () => interaction.onDragEnd(),
    onContextMenu: (event: MouseEvent) => interaction.onContextMenu(id, event),
    'data-dragging': interaction.dragging === id ? 'true' : undefined,
    'data-drop': interaction.over?.id === id ? interaction.over.position : undefined,
  };
}
