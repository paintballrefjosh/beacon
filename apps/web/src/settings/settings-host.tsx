import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';
import { useCan } from '../api/session.js';
import { rememberMenuTrigger } from '../workspace/menu-focus.js';
import { artnetRequests } from '../workspace/artnet-request.js';
import { pageRequests } from '../workspace/page-request.js';
import { availableSections, getSection } from './registry.js';
import { SettingsWindow } from './settings-window.js';

/**
 * Open the Settings window at a section. `returnTo` is the element that gets focus back when the
 * window closes (the menu title it was opened from). Returns false when the section does not
 * exist or the user may not open it, so a caller can tell nothing happened.
 */
export type OpenSettings = (sectionId: string, returnTo?: HTMLElement | null) => boolean;

const OpenSettingsContext = createContext<OpenSettings | null>(null);

const NOT_AVAILABLE: OpenSettings = () => false;

/** Open the Settings window; a no-op (false) outside the workspace. */
export function useOpenSettings(): OpenSettings {
  return useContext(OpenSettingsContext) ?? NOT_AVAILABLE;
}

type Pending = { kind: 'close' } | { kind: 'section'; id: string };

/**
 * Owns the Settings window: whether it is open, which section it shows and the guard against
 * losing unsaved edits. It wraps the workspace so the menu bar, a toast action or a banner in a
 * panel can all open it through `useOpenSettings`.
 */
export function SettingsHost({ children }: { children: ReactNode }) {
  const can = useCan();
  const [open, setOpen] = useState(false);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const dirty = useRef(false);

  const sections = useMemo(() => availableSections(can), [can]);
  // The shown section follows permissions live: a revoked one falls back to the first left.
  const current = sections.find((section) => section.id === currentId) ?? sections[0] ?? null;

  const apply = useCallback((action: Pending) => {
    dirty.current = false;
    setPending(null);
    if (action.kind === 'close') setOpen(false);
    else setCurrentId(action.id);
  }, []);

  /** Leave the shown screen (switch or close) unless it holds edits that would be lost. */
  const request = useCallback(
    (action: Pending) => {
      if (dirty.current) setPending(action);
      else apply(action);
    },
    [apply],
  );

  const onUnsavedChange = useCallback((next: boolean) => {
    dirty.current = next;
  }, []);

  // Going to a page (a link in a section) leaves the window, unless edits are waiting.
  useEffect(() => pageRequests.subscribe(() => request({ kind: 'close' })), [request]);
  useEffect(() => artnetRequests.subscribe(() => request({ kind: 'close' })), [request]);

  const openSettings = useCallback<OpenSettings>(
    (sectionId, returnTo) => {
      const section = getSection(sectionId);
      if (!section || !can(section.permission)) return false;
      if (returnTo) rememberMenuTrigger(returnTo);
      if (!open) {
        dirty.current = false;
        setCurrentId(sectionId);
        setOpen(true);
      } else if (sectionId !== current?.id) {
        request({ kind: 'section', id: sectionId });
      }
      return true;
    },
    [can, open, current?.id, request],
  );

  return (
    <OpenSettingsContext.Provider value={openSettings}>
      {children}
      <SettingsWindow
        open={open}
        sections={sections}
        current={current}
        onSelect={(id) => id !== current?.id && request({ kind: 'section', id })}
        onClose={() => request({ kind: 'close' })}
        onUnsavedChange={onUnsavedChange}
        confirming={pending !== null}
        onKeepEditing={() => setPending(null)}
        onDiscard={() => pending && apply(pending)}
      />
    </OpenSettingsContext.Provider>
  );
}
