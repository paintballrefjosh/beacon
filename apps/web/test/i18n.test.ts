import { afterEach, describe, expect, it } from 'vitest';
import en from '../src/i18n/en.json';
import {
  PSEUDO_LANGUAGE,
  availableLanguages,
  detectLanguage,
  i18next,
  languageName,
  matchLanguage,
  setLanguage,
} from '../src/i18n/index.js';
import {
  formatClock,
  formatFixed,
  formatNumber,
  formatPercent,
  formatSeconds,
} from '../src/i18n/format.js';
import { pseudoLocalize, pseudoLocalizeResource } from '../src/i18n/pseudo.js';

afterEach(async () => {
  await setLanguage('en');
});

/** Every `{{placeholder}}` of a string. */
const placeholders = (text: string) => [...text.matchAll(/\{\{[^}]*\}\}/g)].map((m) => m[0]);

describe('pseudo-locale', () => {
  it('accents, expands and brackets a string', () => {
    const out = pseudoLocalize('Release all');
    expect(out.startsWith('[')).toBe(true);
    expect(out.endsWith(']')).toBe(true);
    expect(out).toContain('Ŕéļéàšé');
    expect(out.length).toBeGreaterThan('Release all'.length * 1.3);
  });

  it('leaves interpolation, nesting and tags untouched', () => {
    const out = pseudoLocalize('Cue {{number}} in <b>{{name}}</b> $t(common.cancel) &amp;');
    expect(out).toContain('{{number}}');
    expect(out).toContain('<b>{{name}}</b>');
    expect(out).toContain('$t(common.cancel)');
    expect(out).toContain('&amp;');
  });

  it('keeps every placeholder of every string in the real resource', () => {
    const walk = (a: unknown, b: unknown): void => {
      if (typeof a === 'string' && typeof b === 'string') {
        expect(placeholders(b)).toEqual(placeholders(a));
      } else if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
        for (const key of Object.keys(a)) {
          walk((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]);
        }
      }
    };
    walk(en, pseudoLocalizeResource(en));
  });

  it('is offered (in development) and switches the UI language', async () => {
    expect(availableLanguages()).toEqual(['en', PSEUDO_LANGUAGE]);
    expect(i18next.t('service.go')).toBe('GO');
    await setLanguage(PSEUDO_LANGUAGE);
    expect(i18next.t('service.go')).toMatch(/^\[.*\]$/);
    expect(i18next.t('service.go')).not.toBe('GO');
    expect(document.documentElement.lang).toBe('en');
    expect(localStorage.getItem('beacon.language')).toBe(PSEUDO_LANGUAGE);
    await setLanguage('en');
    expect(i18next.t('service.go')).toBe('GO');
  });

  it('ignores a language that is not available', async () => {
    await setLanguage('xx');
    expect(i18next.language).toBe('en');
    expect(languageName('en')).toBe('English');
  });
});

describe('language detection', () => {
  const none = { getItem: () => null };

  it('prefers the saved choice, then the browser list, then English', () => {
    expect(detectLanguage({ storage: { getItem: () => PSEUDO_LANGUAGE }, languages: ['fr'] })).toBe(
      PSEUDO_LANGUAGE,
    );
    expect(detectLanguage({ storage: none, languages: ['de-DE', 'en-GB'] })).toBe('en');
    expect(detectLanguage({ storage: none, languages: ['de'] })).toBe('en');
    expect(detectLanguage({ storage: { getItem: () => 'zz' }, languages: [] })).toBe('en');
  });

  it('maps regional tags to a shipped language', () => {
    expect(matchLanguage('en-GB')).toBe('en');
    expect(matchLanguage('EN-us')).toBe('en');
    expect(matchLanguage('fr')).toBeNull();
  });

  it('survives blocked storage', () => {
    const blocked = {
      getItem: () => {
        throw new Error('blocked');
      },
    };
    expect(detectLanguage({ storage: blocked, languages: ['en'] })).toBe('en');
  });
});

describe('Intl formatting', () => {
  it('formats numbers, percentages, seconds and clocks', () => {
    expect(formatNumber(1234.5)).toBe('1,234.5');
    expect(formatFixed(2.5, 1)).toBe('2.5');
    expect(formatFixed(3, 1)).toBe('3.0');
    expect(formatPercent(0.5)).toBe('50%');
    expect(formatSeconds(2.5)).toBe('2.5 s');
    expect(formatClock(65)).toBe('1:05');
    expect(formatClock(0.2)).toBe('0:01');
  });

  it('formats like English in the pseudo-locale', async () => {
    await setLanguage(PSEUDO_LANGUAGE);
    expect(formatNumber(1234.5)).toBe('1,234.5');
  });
});
