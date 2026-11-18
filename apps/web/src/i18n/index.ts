import i18next from 'i18next';
import type { ParseKeys, TFunction } from 'i18next';
import { initReactI18next, useTranslation } from 'react-i18next';
import en from './en.json';
import { pseudoLocalizeResource } from './pseudo.js';

export const defaultNS = 'translation';
export const resources = { en: { translation: en } } as const;

declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: typeof defaultNS;
    resources: (typeof resources)['en'];
  }
}

/** A translation key that exists in `en.json` (typos fail the typecheck). */
export type TranslationKey = ParseKeys;
export type T = TFunction;

/** Languages that ship with the app. Add a language here (and a JSON file) to translate it. */
export const SHIPPED_LANGUAGES: readonly string[] = ['en'];
/** The development-only pseudo-locale (see `pseudo.ts`). */
export const PSEUDO_LANGUAGE = 'en-XA';
export const FALLBACK_LANGUAGE = 'en';

const STORAGE_KEY = 'beacon.language';

/** The pseudo-locale only exists in development builds and tests. */
const PSEUDO_ENABLED = import.meta.env.DEV;

/** Language codes the picker offers, in display order. */
export function availableLanguages(): readonly string[] {
  return PSEUDO_ENABLED ? [...SHIPPED_LANGUAGES, PSEUDO_LANGUAGE] : SHIPPED_LANGUAGES;
}

/** The name of a language in that language itself, for the picker. */
export function languageName(code: string): string {
  if (code === PSEUDO_LANGUAGE) return 'Pseudo (en-XA, dev)';
  try {
    const name = new Intl.DisplayNames([code], { type: 'language' }).of(code);
    if (name) return name.charAt(0).toLocaleUpperCase(code) + name.slice(1);
  } catch {
    // unknown code: show the code
  }
  return code;
}

function isAvailable(code: string | null | undefined): boolean {
  return !!code && availableLanguages().includes(code);
}

/** Map a browser language tag (`en-GB`, `de`) to an available language, or `null`. */
export function matchLanguage(tag: string): string | null {
  if (isAvailable(tag)) return tag;
  const base = tag.split('-')[0]?.toLowerCase();
  return base && isAvailable(base) ? base : null;
}

export interface DetectOptions {
  /** `localStorage`-like store; defaults to the browser's. */
  storage?: Pick<Storage, 'getItem'> | null;
  /** Browser preference list; defaults to `navigator.languages`. */
  languages?: readonly string[];
}

/**
 * The language to start in: the user's saved choice, else the first browser preference we
 * ship, else English.
 */
export function detectLanguage(options: DetectOptions = {}): string {
  try {
    const storage = options.storage === undefined ? globalThis.localStorage : options.storage;
    const stored = storage?.getItem(STORAGE_KEY);
    if (stored && isAvailable(stored)) return stored;
  } catch {
    // storage blocked
  }
  const preferred =
    options.languages ?? (typeof navigator === 'undefined' ? [] : navigator.languages);
  for (const tag of preferred) {
    const match = matchLanguage(tag);
    if (match) return match;
  }
  return FALLBACK_LANGUAGE;
}

function applyToDocument(language: string): void {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = language === PSEUDO_LANGUAGE ? FALLBACK_LANGUAGE : language;
}

function registerPseudoLocale(): void {
  if (!PSEUDO_ENABLED || i18next.hasResourceBundle(PSEUDO_LANGUAGE, defaultNS)) return;
  i18next.addResourceBundle(PSEUDO_LANGUAGE, defaultNS, pseudoLocalizeResource(en), true, true);
}

/** Initialise i18next once (idempotent); returns the shared instance. */
export function initI18n(language: string = detectLanguage()): typeof i18next {
  const start = isAvailable(language) ? language : FALLBACK_LANGUAGE;
  if (!i18next.isInitialized) {
    void i18next.use(initReactI18next).init({
      resources,
      lng: start,
      fallbackLng: FALLBACK_LANGUAGE,
      defaultNS,
      interpolation: { escapeValue: false },
      returnNull: false,
    });
  }
  registerPseudoLocale();
  applyToDocument(start);
  return i18next;
}

/** Switch language, remember the choice and update `<html lang>`. */
export async function setLanguage(language: string): Promise<void> {
  if (!isAvailable(language)) return;
  registerPseudoLocale();
  await i18next.changeLanguage(language);
  applyToDocument(language);
  try {
    globalThis.localStorage.setItem(STORAGE_KEY, language);
  } catch {
    // storage blocked: the choice just is not remembered
  }
}

/** The active language code and a setter (components re-render when it changes). */
export function useLanguage(): [language: string, set: (language: string) => Promise<void>] {
  const { i18n } = useTranslation();
  return [i18n.resolvedLanguage ?? i18n.language, setLanguage];
}

export { i18next };
