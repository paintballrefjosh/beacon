import {
  BeaconError,
  cueNumberToHundredths,
  cueRecordSchema,
  cueTimingSchema,
  cuelistRecordSchema,
  hundredthsToCueNumber,
  lowestFreeNumber,
  newId,
  pcoCueTemplateSchema,
  pcoImportPlan,
  pcoMappingOptionsSchema,
  pcoSyncPlan,
  pcoConfigure,
  pcoDisconnect,
  pcoTest,
  sequenceCueNumbers,
  suggestCueNumber,
} from '@beacon/core';
import type {
  CommandRegistry,
  CueId,
  CueRecord,
  CuelistId,
  CuelistRecord,
  PcoMappingOptions,
  PcoPlanItem,
  PcoSyncDiff,
} from '@beacon/core';
import { openProgramSession, plural } from '../../commands/program-support.js';
import type { ServerContext } from '../../services.js';
import { mapPlanItems } from './plan-mapping.js';

/** Cue number ceiling in hundredths (999999.99). */
const MAX_HUNDREDTHS = 99_999_999;

/** Prefix of a cue whose plan item has disappeared but which holds programming. */
export const REMOVED_PREFIX = '(removed) ';

const cuelistLabel = (l: Pick<CuelistRecord, 'number' | 'name'>): string =>
  `cuelist ${l.number} "${l.name}"`;

/** Does the cue hold anything a person programmed (so it must not be deleted)? */
function isProgrammed(cue: CueRecord, all: readonly CueRecord[]): boolean {
  return (
    Object.keys(cue.values).length > 0 ||
    cue.effects.length > 0 ||
    (cue.stopEffects?.length ?? 0) > 0 ||
    cue.link !== undefined ||
    cue.trigger.kind !== 'go' ||
    all.some((c) => c.link?.cueId === cue.id)
  );
}

const planInfo = (plan: {
  id: string;
  title: string;
  date: string | null;
  datesText: string | null;
}) => ({
  id: plan.id,
  title: plan.title || plan.datesText || `Plan ${plan.id}`,
  date: plan.date,
});

/** Bind the Planning Center commands. */
export function registerPcoHandlers(registry: CommandRegistry<ServerContext>): void {
  registry.register(pcoConfigure, (input, { services }) =>
    services.pco.configure(input.appId, input.secret, input.verify),
  );
  registry.register(pcoDisconnect, (_input, { services }) => services.pco.disconnect());
  registry.register(pcoTest, (_input, { services }) => services.pco.test());

  // ---- import ---------------------------------------------------------------------------------

  registry.register(pcoImportPlan, async (input, ctx) => {
    const { services } = ctx;
    openProgramSession(ctx); // fail early: a show must be open
    const options = input.options;
    const mapping: PcoMappingOptions = pcoMappingOptionsSchema.parse(options);

    const plan = await services.pco.getPlan(input.serviceTypeId, input.planId);
    const items = await services.pco.listItems(input.serviceTypeId, input.planId);
    const mapped = mapPlanItems(items, mapping);
    if (mapped.drafts.length === 0) {
      throw BeaconError.conflict('The plan has no items to import with these options', {
        items: items.length,
      });
    }

    // Open the session only now: the network calls above may have taken a while.
    const s = openProgramSession(ctx);
    const now = new Date(services.now()).toISOString();
    const ref = {
      source: 'pco' as const,
      serviceTypeId: input.serviceTypeId,
      planId: input.planId,
      importedAt: now,
      options: mapping,
    };

    let list: CuelistRecord;
    let existing: CuelistRecord | null = null;
    let existingCues: CueRecord[] = [];
    if ('cuelistId' in input.target) {
      existing = s.program.cuelist(input.target.cuelistId) ?? null;
      if (!existing)
        throw BeaconError.notFound('Cuelist not found', { cuelistId: input.target.cuelistId });
      existingCues = s.program.cues(existing.id);
      if (existingCues.some((c) => c.externalRef?.planId === input.planId)) {
        throw BeaconError.conflict(
          'This plan is already in that cuelist. Use pco.syncPlan to update it.',
          { cuelistId: existing.id },
        );
      }
      const linkable =
        existing.externalRef === undefined || existing.externalRef.planId === input.planId;
      list = linkable ? { ...existing, externalRef: ref } : existing;
    } else {
      const wanted = input.target.newCuelist.number;
      const used = s.program.cuelists().map((l) => l.number);
      const number = wanted ?? lowestFreeNumber(used);
      const clash = s.program.cuelistByNumber(number);
      if (clash) {
        throw BeaconError.conflict(`Cuelist number ${number} is used by "${clash.name}"`, {
          number,
          cuelistId: clash.id,
        });
      }
      list = cuelistRecordSchema.parse({
        id: newId<CuelistId>(),
        number,
        name: input.target.newCuelist.name,
        externalRef: ref,
      });
    }
    const linked = list.externalRef?.planId === input.planId;

    // Numbering: start, start + step, ... ; behind the last cue of a cuelist that has some.
    const stepH = Math.round(options.numbering.step * 100);
    let startH = Math.round(options.numbering.start * 100);
    const lastH = existingCues.reduce(
      (max, c) => Math.max(max, cueNumberToHundredths(c.number)),
      0,
    );
    if (existingCues.length > 0) startH = Math.max(startH, (Math.floor(lastH / 100) + 1) * 100);
    const numbers = sequenceCueNumbers(
      mapped.drafts.length,
      hundredthsToCueNumber(startH),
      hundredthsToCueNumber(stepH),
    );
    if (!numbers) {
      throw BeaconError.validation('The cue numbers would exceed the highest cue number', [
        { path: ['options', 'numbering'], message: 'start and step are too large for this plan' },
      ]);
    }

    const template = pcoCueTemplateSchema.parse(options.cueTemplate ?? {});
    const timing = cueTimingSchema.parse({
      ...(template.fadeInSec !== undefined ? { fadeInSec: template.fadeInSec } : {}),
      ...(template.fadeOutSec !== undefined ? { fadeOutSec: template.fadeOutSec } : {}),
      ...(template.delayInSec !== undefined ? { delayInSec: template.delayInSec } : {}),
      ...(template.delayOutSec !== undefined ? { delayOutSec: template.delayOutSec } : {}),
    });
    const cues = mapped.drafts.map((draft, i) =>
      cueRecordSchema.parse({
        id: newId<CueId>(),
        cuelistId: list.id,
        number: numbers[i],
        name: draft.name,
        ...(draft.notes !== undefined ? { notes: draft.notes } : {}),
        mode: template.mode,
        timing,
        externalRef: { source: 'pco', planId: input.planId, itemId: draft.itemId },
      }),
    );

    const stored = s.atomic(() => {
      if (existing === null) s.showWriter.put('cuelists', list, null);
      else if (list !== existing) s.showWriter.put('cuelists', list, existing);
      // Through `putCue`: cues written by an MCP client are marked pending review.
      return cues.map((cue) => s.putCue(cue, null));
    });

    ctx.recorder.summary = `Imported ${plural(stored.length, 'cue')} from Planning Center plan "${planInfo(plan).title}" into ${cuelistLabel(list)}`;
    return {
      cuelist: {
        id: list.id,
        number: list.number,
        name: list.name,
        created: existing === null,
        linked,
      },
      plan: planInfo(plan),
      cues: stored.map((cue, i) => ({
        id: cue.id,
        number: cue.number,
        name: cue.name,
        itemId: (mapped.drafts[i] as { itemId: string }).itemId,
        type: (mapped.drafts[i] as { type: PcoPlanItem['type'] }).type,
      })),
      counts: {
        created: stored.length,
        items: items.length,
        skippedHeaders: mapped.skippedHeaders,
        skippedPrePost: mapped.skippedPrePost,
      },
    };
  });

  // ---- re-sync --------------------------------------------------------------------------------

  registry.register(pcoSyncPlan, async (input, ctx) => {
    const { services } = ctx;
    const s0 = openProgramSession(ctx);
    const list0 = s0.program.cuelist(input.cuelistId);
    if (!list0) throw BeaconError.notFound('Cuelist not found', { cuelistId: input.cuelistId });
    const ref = list0.externalRef;
    if (!ref) {
      throw BeaconError.conflict('This cuelist was not imported from Planning Center', {
        cuelistId: list0.id,
      });
    }
    const mapping = pcoMappingOptionsSchema.parse({ ...ref.options, ...input.options });

    const plan = await services.pco.getPlan(ref.serviceTypeId, ref.planId);
    const items = await services.pco.listItems(ref.serviceTypeId, ref.planId);
    const { drafts } = mapPlanItems(items, mapping);

    const s = openProgramSession(ctx);
    const list = s.program.cuelist(input.cuelistId);
    if (!list) throw BeaconError.notFound('Cuelist not found', { cuelistId: input.cuelistId });
    const cues = s.program.cues(list.id);
    const linked = new Map<string, CueRecord>();
    for (const cue of cues) {
      if (cue.externalRef?.source === 'pco' && cue.externalRef.planId === ref.planId) {
        linked.set(cue.externalRef.itemId, cue);
      }
    }

    const diff: PcoSyncDiff = {
      cuelistId: list.id,
      dryRun: input.dryRun,
      plan: planInfo(plan),
      added: [],
      updated: [],
      removed: [],
      skipped: [],
      unchanged: 0,
      changed: false,
    };
    const toCreate: CueRecord[] = [];
    const toUpdate: { after: CueRecord; before: CueRecord }[] = [];
    const toDelete: CueRecord[] = [];

    // Existing and new items, in plan order. A new item goes right after the cue of the item
    // before it (a number between that cue and its next neighbour, e.g. 2.5); an item at the
    // start goes before the first cue.
    const taken = cues.map((c) => c.number);
    let previous: string | null = null;
    for (const draft of drafts) {
      const cue = linked.get(draft.itemId);
      if (cue) {
        previous = cue.number;
        const wantedNotes = mapping.notes === 'none' ? (cue.notes ?? '') : (draft.notes ?? '');
        const nameChanged = cue.name !== draft.name;
        const notesChanged = (cue.notes ?? '') !== wantedNotes;
        if (!nameChanged && !notesChanged) {
          diff.unchanged++;
          continue;
        }
        const after: Record<string, unknown> = { ...cue, name: draft.name };
        if (notesChanged) {
          if (wantedNotes === '') delete after['notes'];
          else after['notes'] = wantedNotes;
        }
        toUpdate.push({ after: cueRecordSchema.parse(after), before: cue });
        diff.updated.push({
          cueId: cue.id,
          number: cue.number,
          ...(nameChanged ? { name: { from: cue.name, to: draft.name } } : {}),
          ...(notesChanged ? { notes: { from: cue.notes ?? '', to: wantedNotes } } : {}),
        });
        continue;
      }
      const number = suggestCueNumber(taken, previous);
      if (number === null || cueNumberToHundredths(number) > MAX_HUNDREDTHS) {
        diff.skipped.push({
          itemId: draft.itemId,
          title: draft.name,
          reason: 'No free cue number at that position. Renumber the cuelist, then sync again.',
        });
        continue;
      }
      taken.push(number);
      previous = number;
      toCreate.push(
        cueRecordSchema.parse({
          id: newId<CueId>(),
          cuelistId: list.id,
          number,
          name: draft.name,
          ...(draft.notes !== undefined && mapping.notes !== 'none' ? { notes: draft.notes } : {}),
          externalRef: { source: 'pco', planId: ref.planId, itemId: draft.itemId },
        }),
      );
      diff.added.push({ itemId: draft.itemId, number, name: draft.name, type: draft.type });
    }

    // Linked cues whose item is gone: delete when empty, otherwise keep and mark.
    const present = new Set(drafts.map((d) => d.itemId));
    for (const [itemId, cue] of linked) {
      if (present.has(itemId)) continue;
      if (isProgrammed(cue, cues)) {
        const name = cue.name.startsWith(REMOVED_PREFIX)
          ? cue.name
          : `${REMOVED_PREFIX}${cue.name}`.slice(0, 200);
        if (name !== cue.name) {
          toUpdate.push({ after: cueRecordSchema.parse({ ...cue, name }), before: cue });
        }
        diff.removed.push({ cueId: cue.id, number: cue.number, name, action: 'flagged' });
      } else {
        toDelete.push(cue);
        diff.removed.push({ cueId: cue.id, number: cue.number, name: cue.name, action: 'deleted' });
      }
    }
    // Flagged cues that were already marked on an earlier sync are not a change.
    diff.changed = toCreate.length + toUpdate.length + toDelete.length > 0;
    if (input.dryRun || !diff.changed) return diff;

    const nextList: CuelistRecord = cuelistRecordSchema.parse({
      ...list,
      externalRef: { ...ref, syncedAt: new Date(services.now()).toISOString(), options: mapping },
    });
    s.atomic(() => {
      s.showWriter.put('cuelists', nextList, list);
      for (const { after, before } of toUpdate) s.putCue(after, before);
      for (const cue of toCreate) s.putCue(cue, null);
      if (toDelete.length > 0) {
        s.showWriter.remove(
          'cues',
          toDelete.map((cue) => ({ id: cue.id, before: cue })),
        );
      }
    });
    ctx.recorder.summary = `Synced ${cuelistLabel(list)} with Planning Center: ${diff.added.length} added, ${diff.updated.length} updated, ${diff.removed.length} removed`;
    return diff;
  });
}
