import { BeaconError, findOverlaps, redo, undo } from '@beacon/core';
import type { CommandRegistry, Fixture } from '@beacon/core';
import { RigReader } from '../catalog/rig.js';
import type { ServerContext } from '../services.js';
import { SYSTEM_HISTORY } from '../undo/undo-service.js';
import type { HistoryResult } from '../undo/undo-service.js';
import { fixtureLabel, profileMap, spansOf } from './rig-support.js';

/** Overlaps among the fixtures an undo/redo touched, as warnings (the step is still applied). */
function overlapWarnings(ctx: ServerContext): string[] {
  const touched = ctx.recorder.changes.filter((c) => c.scope === 'venue' && c.table === 'fixtures');
  if (touched.length === 0) return [];
  const first = touched[0];
  if (!first) return [];
  const rig = new RigReader(ctx.services.catalog.venues.handle(first.scopeId));
  const fixtures = rig.fixtures();
  const byId = new Map<string, Fixture>(fixtures.map((f) => [f.id, f]));
  const ids = new Set(touched.filter((c) => c.after !== null).map((c) => c.id));
  const overlaps = findOverlaps(spansOf(fixtures, profileMap(rig.profiles())), ids);
  return overlaps.slice(0, 10).map((o) => {
    const a = byId.get(o.a);
    const b = byId.get(o.b);
    return `Fixture ${a ? fixtureLabel(a) : o.a} now overlaps fixture ${b ? fixtureLabel(b) : o.b} in universe ${o.universe}`;
  });
}

function run(direction: 'undo' | 'redo', steps: number, ctx: ServerContext): HistoryResult {
  const { showId, actor, services, recorder } = ctx;
  // With no show open only machine-level edits (control surfaces) can have been recorded.
  const bucket = showId ?? SYSTEM_HISTORY;
  if (!showId && services.undo.list(actor, bucket)[direction].length === 0) {
    throw BeaconError.conflict('No show is open, so there is no history to use');
  }
  const result =
    direction === 'undo'
      ? services.undo.undo(actor, bucket, steps, recorder)
      : services.undo.redo(actor, bucket, steps, recorder);
  result.warnings.push(...overlapWarnings(ctx));
  recorder.summary = `${direction === 'undo' ? 'Undo' : 'Redo'}: ${result.entries.map((e) => e.summary).join(', ')}`;
  return result;
}

/** `undo` / `redo` (SPEC §9.5). Their changes flow out as ordinary `show.changes` events. */
export function registerUndoHandlers(registry: CommandRegistry<ServerContext>): void {
  registry.register(undo, (input, ctx) => run('undo', input.steps, ctx));
  registry.register(redo, (input, ctx) => run('redo', input.steps, ctx));
}
