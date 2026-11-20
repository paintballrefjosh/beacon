import { BeaconError, pcoImportSummarySchema, pcoNotesModeSchema } from '@beacon/core';
import type { PcoImportSummary, PcoServiceType } from '@beacon/core';
import { z } from 'zod';
import { openProgramReader } from '../commands/program-support.js';
import { defineTool } from './tool-kit.js';
import type { McpTool } from './types.js';

const norm = (s: string): string => s.trim().toLowerCase();

function findServiceType(types: readonly PcoServiceType[], ref: string): PcoServiceType {
  const t = norm(ref);
  const byId = types.find((s) => s.id === ref.trim());
  if (byId) return byId;
  const exact = types.filter((s) => norm(s.name) === t);
  if (exact.length === 1) return exact[0] as PcoServiceType;
  const partial = types.filter((s) => norm(s.name).includes(t));
  if (exact.length === 0 && partial.length === 1) return partial[0] as PcoServiceType;
  const names = types.map((s) => `${s.id} "${s.name}"`).join(', ') || '(none)';
  throw BeaconError.notFound(
    `No unique Planning Center service type "${ref}". Service types: ${names}.`,
    { serviceType: ref },
  );
}

const importServicePlan = defineTool({
  name: 'import_service_plan',
  title: 'Import a Planning Center service plan as a cuelist',
  description:
    'Turn a Planning Center Services order of service into a NEW cuelist of blank cues (one per plan item: songs, headers, media, ...), named after the items, with the item notes as cue notes. The cues have no looks yet; record them afterwards (create_look + record_cue). Step 1: call with no arguments to list the service types (or give "serviceType", an id or name, to list its upcoming plans). Step 2: call with "serviceType" and "planId" (a plan id, or "next" for the soonest upcoming plan) to import. The new cuelist and its cues are marked PENDING REVIEW for a person to approve. Needs Planning Center to be connected in Beacon\'s settings by an Admin.',
  requires: ['program.edit'],
  input: z.object({
    serviceType: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('The service type: its id or its name (e.g. "Sunday Morning").'),
    planId: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe('The plan id from the list, or "next" for the soonest upcoming plan.'),
    cuelistName: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('Name of the new cuelist. Default: the plan title or date.'),
    includeHeaders: z
      .boolean()
      .default(true)
      .describe('Header items become cues named like "— Worship —".'),
    includePrePost: z.boolean().default(true).describe('Include pre- and post-service items.'),
    notes: pcoNotesModeSchema
      .default('both')
      .describe('Cue notes from the item "description", the item "notes", "both" or "none".'),
    noteCategories: z
      .array(z.string().min(1).max(100))
      .max(20)
      .optional()
      .describe('Only item notes of these categories, e.g. ["Lighting"].'),
    songKey: z.boolean().default(false).describe('Append the song key to song names.'),
  }),
  output: z.object({
    stage: z.enum(['choose_service_type', 'choose_plan', 'imported']),
    serviceTypes: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
    plans: z
      .array(
        z.object({
          id: z.string(),
          title: z.string(),
          date: z.string().nullable(),
          itemsCount: z.number().int(),
        }),
      )
      .optional(),
    imported: pcoImportSummarySchema.optional(),
    pendingReview: z.boolean().optional(),
  }),
  async run(input, env) {
    const { pco } = env.services;
    const types = await pco.listServiceTypes();
    let serviceType: PcoServiceType | undefined;
    if (input.serviceType) serviceType = findServiceType(types, input.serviceType);
    else if (types.length === 1) serviceType = types[0];
    if (!serviceType) {
      return {
        text: `Planning Center service types: ${types.map((t) => `${t.id} "${t.name}"`).join(', ') || '(none)'}. Call again with "serviceType" to see its upcoming plans.`,
        data: {
          stage: 'choose_service_type' as const,
          serviceTypes: types.map((t) => ({ id: t.id, name: t.name })),
        },
      };
    }

    if (!input.planId) {
      const plans = await pco.listPlans(serviceType.id, { future: true, limit: 12 });
      const rows = plans.map((p) => ({
        id: p.id,
        title: p.title || p.datesText || `Plan ${p.id}`,
        date: p.date,
        itemsCount: p.itemsCount,
      }));
      return {
        text:
          rows.length === 0
            ? `"${serviceType.name}" has no upcoming plans in Planning Center.`
            : `Upcoming plans of "${serviceType.name}": ${rows.map((p) => `${p.id} "${p.title}"${p.date ? ` (${p.date.slice(0, 10)})` : ''}, ${p.itemsCount} items`).join('; ')}. Call again with "planId" (or "next") to import one.`,
        data: { stage: 'choose_plan' as const, plans: rows },
      };
    }

    let planId = input.planId.trim();
    if (planId.toLowerCase() === 'next') {
      const [first] = await pco.listPlans(serviceType.id, { future: true, limit: 1 });
      if (!first) {
        throw BeaconError.notFound(
          `"${serviceType.name}" has no upcoming plans in Planning Center`,
        );
      }
      planId = first.id;
    }
    const plan = await pco.getPlan(serviceType.id, planId);
    const name =
      input.cuelistName ?? (plan.title || plan.datesText || `Plan ${plan.id}`).slice(0, 200);

    const imported = await env.run<PcoImportSummary>('pco.importPlan', {
      serviceTypeId: serviceType.id,
      planId,
      target: { newCuelist: { name } },
      options: {
        includeHeaders: input.includeHeaders,
        includePrePost: input.includePrePost,
        notes: input.notes,
        ...(input.noteCategories ? { noteCategories: input.noteCategories } : {}),
        songKey: input.songKey,
      },
    });

    // Cues made by an MCP client wait for a person's approval (SPEC §11.4).
    const { program } = openProgramReader(env.services);
    const pending = program.cues(imported.cuelist.id).some((c) => c.review?.status === 'pending');
    const lines = imported.cues.map((c) => `${c.number} ${c.name}`);
    return {
      text: [
        `Imported ${imported.counts.created} cues from "${imported.plan.title}" into the new cuelist ${imported.cuelist.number} "${imported.cuelist.name}".`,
        'The cues are blank (no looks yet). Record each one with create_look + record_cue.',
        pending
          ? 'They are PENDING REVIEW: a person has to approve them in Beacon.'
          : 'They are not marked for review.',
        ...lines.map((l) => `- ${l}`),
      ].join('\n'),
      data: { stage: 'imported' as const, imported, pendingReview: pending },
    };
  },
});

export const pcoTools: McpTool[] = [importServicePlan];
