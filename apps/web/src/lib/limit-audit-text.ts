import { ALL_COMMAND_DEFINITIONS } from '@beacon/core';
import type { Fixture, LimitAuditHit } from '@beacon/core';
import type { T } from '../i18n/index.js';
import { levelText } from './limit-note.js';

const TITLES = new Map<string, string>(ALL_COMMAND_DEFINITIONS.map((def) => [def.name, def.title]));

/** A command as people know it. */
export const commandTitle = (name: string): string => TITLES.get(name) ?? name;

/** "Dimmer at 100%, allowed 80%": what was asked for, and what the limit allows. */
export function auditHitText(t: T, hit: LimitAuditHit): string {
  const { attribute } = hit;
  if (attribute === 'Blackout') return t('compliance.blackoutOn');
  const values = { attribute, found: hit.found ?? '', only: hit.only?.join(', ') ?? '' };
  switch (hit.constraint) {
    case 'colors':
      return t('compliance.colorValue', values);
    case 'notColors':
    case 'capabilities':
      return t('compliance.functionValue', values);
    case 'presetsOnly':
      return t('compliance.presetsOnlyValue', values);
    case undefined:
      return t('compliance.value', {
        attribute,
        value: levelText(hit.asked ?? 0),
        allowed: levelText(hit.allowed ?? 0),
      });
  }
}

const MAX_NAMES = 4;

/** The names of the lights, or an empty text for a master. */
export function auditLightsText(
  t: T,
  fixtures: readonly Fixture[] | undefined,
  hit: LimitAuditHit,
): string {
  const byId = new Map<string, string>(fixtures?.map((f) => [f.id, f.name]));
  // A light deleted since then has no name left: it is only counted.
  const names = hit.fixtureIds.flatMap((id) => byId.get(id) ?? []).slice(0, MAX_NAMES);
  const more = hit.lights - names.length;
  if (names.length === 0) return more > 0 ? t('compliance.lights', { count: more }) : '';
  return more > 0
    ? t('compliance.more', { names: names.join(', '), count: more })
    : names.join(', ');
}
