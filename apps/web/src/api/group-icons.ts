import { groupIconPlace, groupIconRemove } from '@beacon/core';
import type { Group } from '@beacon/core';
import { useCallback } from 'react';
import { groupFixtures, suggestIconPosition } from '../lib/groups.js';
import type { PlanPos } from '../lib/groups.js';
import { isUnplaced } from '../lib/plan/glyph.js';
import { stageArea } from '../lib/plan/framing.js';
import { useGroups, useProgramRun } from './program.js';
import { useFixtures, usePlan, useRoomObjects } from './rig-queries.js';

/**
 * Show a group on the 2D plan and take it off again (`group.iconPlace`, `group.iconRemove`,
 * both layout changes that need `patch.edit`). A new icon goes just above the group's fixtures
 * on the plan, clear of the icons already there.
 */
export function useGroupIcons() {
  const run = useProgramRun();
  const groups = useGroups();
  const fixtures = useFixtures();
  const plan = usePlan();
  const room = useRoomObjects();

  const place = useCallback(
    async (
      group: Group,
      fixtureIds?: readonly string[],
      at?: PlanPos,
    ): Promise<Group | undefined> => {
      // Dropped on the plan: exactly where it was let go.
      if (at) return run(groupIconPlace, { groupId: group.id, x: at.x, y: at.y });
      const list = groups.data ?? [];
      const ids = new Set(fixtureIds ?? groupFixtures(group, list));
      const points: PlanPos[] = (fixtures.data ?? [])
        .filter((f) => ids.has(f.id) && !isUnplaced(f))
        .map((f) => ({ x: f.position.x, y: f.position.y }));
      const others: PlanPos[] = list.flatMap((g) =>
        g.planIcon && g.id !== group.id ? [g.planIcon] : [],
      );
      const area = plan.data ? stageArea(room.data ?? [], plan.data) : { x: 0, y: 0 };
      const suggested = suggestIconPosition(points, others, { x: area.x, y: area.y });
      return run(groupIconPlace, { groupId: group.id, ...suggested });
    },
    [run, groups.data, fixtures.data, plan.data, room.data],
  );

  const remove = useCallback(
    async (groupIds: readonly string[]) => run(groupIconRemove, { groupIds: [...groupIds] }),
    [run],
  );

  return { place, remove };
}
