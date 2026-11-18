/**
 * Pseudo-localisation (`en-XA`, development only): every string is still readable but
 * accented, about 40 % longer and wrapped in brackets. Loading it shows at a glance which
 * labels truncate, overflow or were never translated (they stay plain English).
 *
 * Interpolation (`{{name}}`), nesting (`$t(key)`) and HTML-like tags are left alone, so the
 * result is still a valid i18next string.
 */

const FROM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const TO = 'àƀçðéƒĝĥîĵķļɱñöþǫŕšţûṽŵẋýžÀƁÇÐÉƑĜĤÎĴĶĻṀÑÖÞǪŔŠŢÛṼŴẊÝŽ';

const ACCENTED: ReadonlyMap<string, string> = new Map(
  [...FROM].map((char, index) => [char, [...TO][index] ?? char]),
);

/** Parts of a string that must not be touched. */
const PROTECTED = /(\{\{[^}]*\}\}|\$t\([^)]*\)|<[^>]+>|&[a-z]+;)/g;

const PAD = '~';

/** Pseudo-localise one string. Empty strings stay empty. */
export function pseudoLocalize(text: string): string {
  if (text === '') return text;
  const accented = text
    .split(PROTECTED)
    .map((part, index) =>
      // `split` with a capturing group puts the protected parts at the odd indexes.
      index % 2 === 1 ? part : [...part].map((char) => ACCENTED.get(char) ?? char).join(''),
    )
    .join('');
  const letters = text.replace(PROTECTED, '').replace(/\s/g, '').length;
  const padding = PAD.repeat(Math.max(2, Math.ceil(letters * 0.4)));
  return `[${accented} ${padding}]`;
}

/** Pseudo-localise every string of a (nested) translation resource. */
export function pseudoLocalizeResource<T>(resource: T): T {
  if (typeof resource === 'string') return pseudoLocalize(resource) as T;
  if (Array.isArray(resource)) return resource.map(pseudoLocalizeResource) as T;
  if (typeof resource === 'object' && resource !== null) {
    return Object.fromEntries(
      Object.entries(resource).map(([key, value]) => [key, pseudoLocalizeResource(value)]),
    ) as T;
  }
  return resource;
}
