/**
 * Focus return for windows opened from the menu bar. Picking a menu item closes the menu and
 * opens a dialog in the same moment, so the dialog's own "give focus back to what had it" would
 * point at a menu item that is already gone. The menu bar remembers the menu title instead, and
 * the dialog hands focus back to it when it closes (as a desktop app's menu would).
 */
let target: HTMLElement | null = null;

/** The menu bar calls this when an item is picked: `trigger` is the title of its menu. */
export function rememberMenuTrigger(trigger: HTMLElement | null): void {
  target = trigger;
}

/**
 * Use as a dialog's `onCloseAutoFocus`: focus the remembered menu title, once. Does nothing (the
 * default focus return applies) when the dialog was not opened from the menu bar.
 */
export function restoreMenuFocus(event: Event): void {
  const trigger = target;
  target = null;
  if (trigger?.isConnected) {
    event.preventDefault();
    trigger.focus();
  }
}
