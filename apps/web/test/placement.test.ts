import { describe, expect, it } from 'vitest';
import {
  applyPlacements,
  capturePlacements,
  clampToScreen,
  planPlacement,
  screenContaining,
} from '../src/workspace/popout-placement.js';
import type { PopoutPlacement, ScreenInfo } from '../src/workspace/popout-placement.js';

const laptop: ScreenInfo = {
  label: 'Built-in',
  isPrimary: true,
  left: 0,
  top: 0,
  width: 1920,
  height: 1080,
};
const projector: ScreenInfo = {
  label: 'Projector',
  isPrimary: false,
  left: 1920,
  top: 0,
  width: 1920,
  height: 1080,
};

const onProjector: PopoutPlacement = {
  groupId: 'g1',
  bounds: { left: 2000, top: 100, width: 800, height: 600 },
  screen: projector,
};

describe('screenContaining / clampToScreen', () => {
  it('finds the screen under a point', () => {
    expect(screenContaining({ x: 100, y: 100 }, [laptop, projector])?.label).toBe('Built-in');
    expect(screenContaining({ x: 2500, y: 100 }, [laptop, projector])?.label).toBe('Projector');
    expect(screenContaining({ x: 9000, y: 100 }, [laptop, projector])).toBeUndefined();
  });

  it('keeps a window fully on a screen', () => {
    expect(clampToScreen({ left: 1800, top: 900, width: 400, height: 400 }, laptop)).toEqual({
      left: 1520,
      top: 680,
      width: 400,
      height: 400,
    });
    expect(clampToScreen({ left: -50, top: -50, width: 5000, height: 5000 }, laptop)).toEqual({
      left: 0,
      top: 0,
      width: 1920,
      height: 1080,
    });
  });
});

describe('planPlacement', () => {
  it('leaves a window alone when its screen is unchanged', () => {
    expect(planPlacement(onProjector, [laptop, projector])).toBeNull();
  });

  it('follows a screen that moved in the desktop arrangement', () => {
    const moved = { ...projector, left: -1920 };
    expect(planPlacement(onProjector, [laptop, moved])).toEqual({
      left: -1920 + 80,
      top: 100,
      width: 800,
      height: 600,
    });
  });

  it('moves a window to the primary screen when its screen is gone', () => {
    expect(planPlacement(onProjector, [laptop])).toEqual({
      left: 1120,
      top: 100,
      width: 800,
      height: 600,
    });
  });

  it('keeps coordinates that still land on some screen when the label is unknown', () => {
    const unlabeled: PopoutPlacement = { groupId: 'g2', bounds: onProjector.bounds };
    expect(planPlacement(unlabeled, [laptop, projector])).toBeNull();
  });

  it('does nothing without screen information', () => {
    expect(planPlacement(onProjector, [])).toBeNull();
  });
});

function fakeWindow(x: number, y: number, w: number, h: number) {
  const calls: string[] = [];
  const win = {
    screenX: x,
    screenY: y,
    outerWidth: w,
    outerHeight: h,
    moveTo: (left: number, top: number) => calls.push(`move ${left},${top}`),
    resizeTo: (width: number, height: number) => calls.push(`resize ${width},${height}`),
  } as unknown as Window;
  return { win, calls };
}

describe('capture and apply', () => {
  it('captures bounds and the screen a pop-out is on', () => {
    const { win } = fakeWindow(2000, 100, 800, 600);
    const placements = capturePlacements(
      [{ group: { id: 'g1' }, window: win }],
      [laptop, projector],
    );
    expect(placements).toEqual([onProjector]);
  });

  it('captures bounds without a screen when the API is unavailable', () => {
    const { win } = fakeWindow(10, 20, 300, 200);
    const [placement] = capturePlacements([{ group: { id: 'g' }, window: win }], null);
    expect(placement?.screen).toBeUndefined();
    expect(placement?.bounds).toEqual({ left: 10, top: 20, width: 300, height: 200 });
  });

  it('moves restored windows only when permitted and needed', () => {
    const { win, calls } = fakeWindow(0, 0, 100, 100);
    const popouts = [{ group: { id: 'g1' }, window: win }];
    expect(applyPlacements(popouts, [onProjector], null)).toBe(0);
    expect(calls).toEqual([]);
    expect(applyPlacements(popouts, [onProjector], [laptop, projector])).toBe(0);
    expect(applyPlacements(popouts, [onProjector], [laptop])).toBe(1);
    expect(calls).toEqual(['move 1120,100', 'resize 800,600']);
  });
});
