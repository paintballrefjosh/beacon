/**
 * Best-effort multi-monitor placement of pop-out windows (SPEC §10.1).
 *
 * dockview remembers the position of a pop-out window as plain screen coordinates. That is not
 * enough when the monitors change (a projector is unplugged, the layout moved to another
 * machine): the window would open off-screen or on the wrong display. With the Window
 * Management API (Chromium: `window.getScreenDetails()`, needs the user's permission) we also
 * store which screen the window was on and, on restore, move it to the matching screen. Where
 * the API is missing or permission is not granted, nothing extra happens and dockview's own
 * coordinates apply.
 */

export interface Bounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ScreenInfo extends Bounds {
  /** The OS label of the display (Chromium), e.g. "DELL U2720Q". */
  label: string;
  isPrimary: boolean;
}

/** Where one pop-out window was, for restoring after a reload. */
export interface PopoutPlacement {
  /** The dockview id of the popped-out group. */
  groupId: string;
  bounds: Bounds;
  /** The screen the window's centre was on, when known. */
  screen?: ScreenInfo;
}

const center = (bounds: Bounds) => ({
  x: bounds.left + bounds.width / 2,
  y: bounds.top + bounds.height / 2,
});

export function screenContaining(
  point: { x: number; y: number },
  screens: readonly ScreenInfo[],
): ScreenInfo | undefined {
  return screens.find(
    (screen) =>
      point.x >= screen.left &&
      point.x < screen.left + screen.width &&
      point.y >= screen.top &&
      point.y < screen.top + screen.height,
  );
}

/** Keep a window of this size fully on the screen. */
export function clampToScreen(bounds: Bounds, screen: Bounds): Bounds {
  const width = Math.min(bounds.width, screen.width);
  const height = Math.min(bounds.height, screen.height);
  return {
    width,
    height,
    left: Math.min(Math.max(bounds.left, screen.left), screen.left + screen.width - width),
    top: Math.min(Math.max(bounds.top, screen.top), screen.top + screen.height - height),
  };
}

/**
 * Decide where a window should go, given where it was and the screens that exist now.
 * Returns `null` when it should stay where it is.
 *
 * 1. If a screen with the same label exists, keep the window at the same offset on it (moving
 *    it if that screen has moved in the desktop arrangement).
 * 2. If the old screen is gone and the saved position is no longer on any screen, move it onto
 *    the primary screen.
 * 3. Otherwise leave it.
 */
export function planPlacement(
  saved: PopoutPlacement,
  screens: readonly ScreenInfo[],
): Bounds | null {
  if (screens.length === 0) return null;
  const old = saved.screen;
  const sameDisplay = old
    ? (screens.find((screen) => screen.label === old.label && screen.label !== '') ?? undefined)
    : undefined;
  if (old && sameDisplay) {
    const moved = sameDisplay.left !== old.left || sameDisplay.top !== old.top;
    const resized = sameDisplay.width !== old.width || sameDisplay.height !== old.height;
    if (!moved && !resized) return null;
    return clampToScreen(
      {
        ...saved.bounds,
        left: sameDisplay.left + (saved.bounds.left - old.left),
        top: sameDisplay.top + (saved.bounds.top - old.top),
      },
      sameDisplay,
    );
  }
  if (screenContaining(center(saved.bounds), screens)) return null;
  const primary = screens.find((screen) => screen.isPrimary) ?? screens[0];
  return primary ? clampToScreen(saved.bounds, primary) : null;
}

// ---- Window Management API glue (Chromium) ------------------------------------------------

interface RawScreenDetailed {
  label: string;
  isPrimary: boolean;
  left: number;
  top: number;
  width: number;
  height: number;
}

interface WindowManagementWindow {
  getScreenDetails?: () => Promise<{ screens: RawScreenDetailed[] }>;
}

export function supportsWindowManagement(host: object = window): boolean {
  return typeof (host as WindowManagementWindow).getScreenDetails === 'function';
}

/** Is the permission already granted (so we can read screens without prompting)? */
export async function windowManagementGranted(): Promise<boolean> {
  if (!supportsWindowManagement()) return false;
  try {
    const status = await navigator.permissions.query({
      name: 'window-management' as PermissionName,
    });
    return status.state === 'granted';
  } catch {
    return false;
  }
}

function toScreenInfo(screen: RawScreenDetailed): ScreenInfo {
  return {
    label: screen.label,
    isPrimary: screen.isPrimary,
    left: screen.left,
    top: screen.top,
    width: screen.width,
    height: screen.height,
  };
}

/**
 * The connected screens, or `null` if unavailable. Pass `prompt: true` from a user gesture to
 * ask for permission; without it nothing is shown to the user.
 */
export async function getScreens(prompt = false): Promise<ScreenInfo[] | null> {
  if (!supportsWindowManagement()) return null;
  if (!prompt && !(await windowManagementGranted())) return null;
  try {
    const details = await (window as WindowManagementWindow).getScreenDetails?.();
    return details ? details.screens.map(toScreenInfo) : null;
  } catch {
    return null;
  }
}

/** The minimum of a dockview popout group this module needs. */
export interface PopoutLike {
  group: { id: string };
  window: Window;
}

/** Record where each open pop-out window is. */
export function capturePlacements(
  popouts: readonly PopoutLike[],
  screens: readonly ScreenInfo[] | null,
): PopoutPlacement[] {
  return popouts.map(({ group, window: win }) => {
    const bounds: Bounds = {
      left: win.screenX,
      top: win.screenY,
      width: win.outerWidth,
      height: win.outerHeight,
    };
    const screen = screens ? screenContaining(center(bounds), screens) : undefined;
    return { groupId: group.id, bounds, ...(screen ? { screen } : {}) };
  });
}

/** Move restored pop-out windows to the screens they were on (when permitted). */
export function applyPlacements(
  popouts: readonly PopoutLike[],
  placements: readonly PopoutPlacement[],
  screens: readonly ScreenInfo[] | null,
): number {
  if (!screens) return 0;
  let moved = 0;
  for (const { group, window: win } of popouts) {
    const saved = placements.find((placement) => placement.groupId === group.id);
    if (!saved) continue;
    const target = planPlacement(saved, screens);
    if (!target) continue;
    try {
      win.moveTo(target.left, target.top);
      win.resizeTo(target.width, target.height);
      moved++;
    } catch {
      // Some browsers refuse to move windows; leave it where it is.
    }
  }
  return moved;
}
