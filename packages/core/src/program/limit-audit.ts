import { z } from 'zod';
import { limitAuditSchema, limitHitSchema } from '../schemas/limit.js';
import type { LimitAudit, LimitAuditHit, LimitHit } from '../schemas/limit.js';

/** The audit log's name for "a limit had something to say about a change". */
export const LIMIT_AUDIT_COMMAND = 'limit.hit';

const MAX_FIXTURES = 40;
const MAX_NAMES = 10;
/** The audit log drops an input over 8 kB as a whole, so the list stops before that. */
const MAX_LENGTH = 7000;

const pastBy = (hit: { asked?: number | undefined; allowed?: number | undefined }) =>
  Math.abs((hit.asked ?? 0) - (hit.allowed ?? 0));

/** Hits that differ only by light, together. Every outcome comes first once. */
function together(hits: readonly LimitHit[]): LimitAuditHit[] {
  const groups = new Map<string, { hit: LimitAuditHit; fixtures: Set<string> }>();
  for (const { fixtureId, notes: _notes, ...hit } of hits) {
    const { ruleId, attribute, outcome, allowed, found, presetId } = hit;
    const key = JSON.stringify([ruleId, attribute, outcome, allowed, found, presetId]);
    let group = groups.get(key);
    if (!group) {
      const only = hit.only?.slice(0, MAX_NAMES);
      group = {
        hit: { ...hit, ...(only ? { only } : {}), fixtureIds: [], lights: 0 },
        fixtures: new Set(),
      };
      groups.set(key, group);
    } else if (pastBy(hit) > pastBy(group.hit)) group.hit.asked = hit.asked;
    if (fixtureId) group.fixtures.add(fixtureId);
  }
  const all = [...groups.values()].map(({ hit, fixtures }) => ({
    ...hit,
    fixtureIds: [...fixtures].slice(0, MAX_FIXTURES),
    lights: fixtures.size,
  }));
  const seen = new Set<string>();
  const first = all.filter((hit) => !seen.has(hit.outcome) && seen.add(hit.outcome));
  return [...first, ...all.filter((hit) => !first.includes(hit))];
}

/** What to log of the hits of one command, short enough for the audit log to keep. */
export function limitAuditOf(command: string, hits: readonly LimitHit[]): LimitAudit {
  const kept: LimitAuditHit[] = [];
  let length = 0;
  for (const hit of together(hits)) {
    length += JSON.stringify(hit).length;
    if (kept.length > 0 && length > MAX_LENGTH) break;
    kept.push(hit);
  }
  return { command, count: hits.length, hits: kept };
}

const perLightSchema = z.object({
  command: z.string(),
  count: z.number(),
  hits: z.array(limitHitSchema),
});

/** Read the input of a `limit.hit` entry; `null` when its details were too long to keep. */
export function readLimitAudit(input: unknown): LimitAudit | null {
  const now = limitAuditSchema.safeParse(input);
  if (now.success) return now.data;
  // Beacon 0.32 and 0.33 wrote one hit per light.
  const old = perLightSchema.safeParse(input);
  if (!old.success) return null;
  return { ...old.data, hits: together(old.data.hits) };
}
