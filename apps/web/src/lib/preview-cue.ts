import { useCallback } from 'react';
import { useOpenPanel } from '../panels/open-panel.js';
import { cueFocus } from '../state/cue-focus.js';
import { planPreviewRequest } from '../state/plan-preview-request.js';

/** The registry id of the 2D plan panel. */
export const PLAN_PANEL_ID = 'plan2d';

/**
 * "Preview this change": focus the cue, ask the plan and the 3D view to show its look
 * (until the edit target changes) and open the plan panel when it is not open. Nothing is sent to
 * the server except the read of the cue's resolved state, so the DMX output cannot change.
 */
export function usePreviewCue(): (cuelistId: string, cueId: string) => void {
  const open = useOpenPanel();
  return useCallback(
    (cuelistId, cueId) => {
      cueFocus.focusCue(cuelistId, cueId);
      planPreviewRequest.request(cuelistId, cueId);
      open(PLAN_PANEL_ID);
    },
    [open],
  );
}
