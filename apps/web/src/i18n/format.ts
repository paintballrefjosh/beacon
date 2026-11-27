import { i18next, PSEUDO_LANGUAGE } from './index.js';

/**
 * Number, time and unit formatting through `Intl`, in the active UI language. Never format with
 * `toFixed`/`toLocaleString` in components: use these, so a translated UI also gets its
 * decimal separators, digits and clock style.
 */

/** The BCP 47 tag `Intl` should use (the pseudo-locale formats like English). */
export function intlLocale(): string {
  const language = i18next.resolvedLanguage ?? i18next.language ?? 'en';
  return language === PSEUDO_LANGUAGE ? 'en' : language;
}

const numberFormats = new Map<string, Intl.NumberFormat>();

function numberFormat(options: Intl.NumberFormatOptions): Intl.NumberFormat {
  const locale = intlLocale();
  const key = `${locale}|${JSON.stringify(options)}`;
  let format = numberFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, options);
    numberFormats.set(key, format);
  }
  return format;
}

/** `1234.5` -> "1,234.5". Defaults to at most 3 fraction digits. */
export function formatNumber(value: number, options: Intl.NumberFormatOptions = {}): string {
  return numberFormat(options).format(value);
}

/** A value with exactly `digits` fraction digits ("1.5" -> "1.50"). */
export function formatFixed(value: number, digits = 1): string {
  return formatNumber(value, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** `0.5` -> "50%" (the number is a fraction, not already a percentage). */
export function formatPercent(fraction: number, digits = 0): string {
  return formatNumber(fraction, {
    style: 'percent',
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

/** `1.5` -> "1.5 s": the number through `Intl`, the unit from the translation (`format.seconds`). */
export function formatSeconds(seconds: number): string {
  return i18next.t('format.seconds', { value: formatFixed(seconds, 1) });
}

/** `12.34` -> "12.3 ms". */
export function formatMilliseconds(ms: number): string {
  return i18next.t('format.milliseconds', { value: formatFixed(ms, 1) });
}

/** A countdown as `m:ss` with the language's digits ("0:07", "1:05"). */
export function formatClock(totalSeconds: number): string {
  const whole = Math.max(0, Math.ceil(totalSeconds));
  const minutes = Math.floor(whole / 60);
  const seconds = whole % 60;
  return `${formatNumber(minutes)}:${formatNumber(seconds, { minimumIntegerDigits: 2 })}`;
}

/** A date and time in the user's locale and time zone (show list, snapshots). */
export function formatDateTime(value: Date | string | number): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(intlLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(
    date,
  );
}

/** A time of day in the user's locale ("9:30 AM" or "09:30" as the locale prefers). */
export function formatTime(value: Date | string | number): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(intlLocale(), { timeStyle: 'short' }).format(date);
}

/** A date without a time, e.g. a service date ("Nov 29, 2026"). */
export function formatDate(value: Date | string | number): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(intlLocale(), { dateStyle: 'medium' }).format(date);
}

/** A time of day with seconds ("9:30:05 AM"), for events that happen many times a minute. */
export function formatTimeSeconds(value: Date | string | number): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(intlLocale(), { timeStyle: 'medium' }).format(date);
}

/** A weekday and time of day in the user's locale and time zone ("Sun 9:02 AM"). */
export function formatWeekdayTime(value: Date | string | number): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(intlLocale(), {
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}
