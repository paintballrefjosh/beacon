import type { PresetUnlinked } from '@beacon/core';
import type { TFunction } from 'i18next';

/**
 * The short note after an edit that unlinked lights from a preset (SPEC §4.6), or `null`. Only the
 * first edit of a drag unlinks anything, so it shows once.
 */
export function unlinkNote(t: TFunction, output: unknown): string | null {
  const unlinked = (output as { unlinked?: PresetUnlinked[] } | null | undefined)?.unlinked;
  if (!Array.isArray(unlinked) || unlinked.length === 0) return null;
  return unlinked
    .map(({ name, families, fixtures }) =>
      t('presetLink.unlinked', {
        what: families.map((family) => t(`presetLink.family.${family}`)).join(', '),
        name,
        count: fixtures,
      }),
    )
    .join(' ');
}
