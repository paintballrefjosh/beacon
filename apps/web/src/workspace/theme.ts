import { useCallback, useEffect, useState } from 'react';

export const THEMES = ['dark', 'dim', 'light'] as const;
export type Theme = (typeof THEMES)[number];

const STORAGE_KEY = 'beacon.theme';

export function isTheme(value: unknown): value is Theme {
  return typeof value === 'string' && (THEMES as readonly string[]).includes(value);
}

export function loadTheme(storage?: Pick<Storage, 'getItem'>): Theme {
  try {
    const stored = (storage ?? globalThis.localStorage).getItem(STORAGE_KEY);
    return isTheme(stored) ? stored : 'dark';
  } catch {
    return 'dark';
  }
}

export function saveTheme(theme: Theme, storage?: Pick<Storage, 'setItem'>): void {
  try {
    (storage ?? globalThis.localStorage).setItem(STORAGE_KEY, theme);
  } catch {
    // storage blocked: the theme just is not remembered
  }
}

/** Set the theme on a document (the main page or a pop-out window). */
export function applyTheme(doc: Document, theme: Theme): void {
  doc.documentElement.dataset['theme'] = theme;
}

/** Apply the remembered theme before first paint (called from `main.tsx`). */
export function initTheme(): Theme {
  const theme = loadTheme();
  applyTheme(document, theme);
  return theme;
}

/**
 * The current theme and a setter that saves it and applies it to the page and to every
 * open pop-out window (`extraDocuments`).
 */
export function useTheme(extraDocuments: () => Document[]): [Theme, (theme: Theme) => void] {
  const [theme, setThemeState] = useState<Theme>(() => loadTheme());
  useEffect(() => {
    applyTheme(document, theme);
    for (const doc of extraDocuments()) applyTheme(doc, theme);
  }, [theme, extraDocuments]);
  const setTheme = useCallback((next: Theme) => {
    saveTheme(next);
    setThemeState(next);
  }, []);
  return [theme, setTheme];
}
