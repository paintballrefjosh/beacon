import i18next from 'i18next';
import type { ParseKeys, TFunction } from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from './en.json';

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

/** Initialise i18next once (idempotent); returns the shared instance. */
export function initI18n(language = 'en'): typeof i18next {
  if (!i18next.isInitialized) {
    void i18next.use(initReactI18next).init({
      resources,
      lng: language,
      fallbackLng: 'en',
      defaultNS,
      interpolation: { escapeValue: false },
      returnNull: false,
    });
  }
  return i18next;
}

export { i18next };
