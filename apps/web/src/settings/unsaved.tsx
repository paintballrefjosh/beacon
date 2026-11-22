import { createContext, useContext, useEffect } from 'react';

/**
 * Lets a screen in the Settings window say it holds edits that are not saved yet, so the window
 * can ask before switching to another screen or closing. `null` outside the window, where a
 * panel needs no such guard.
 */
export const UnsavedReporterContext = createContext<((dirty: boolean) => void) | null>(null);

/** Report whether this screen has unsaved edits. A no-op outside the Settings window. */
export function useReportUnsaved(dirty: boolean): void {
  const report = useContext(UnsavedReporterContext);
  useEffect(() => {
    report?.(dirty);
    return () => report?.(false);
  }, [report, dirty]);
}
