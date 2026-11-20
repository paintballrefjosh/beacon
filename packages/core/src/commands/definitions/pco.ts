import { z } from 'zod';
import { defineCommand } from '../define.js';
import {
  pcoAppIdSchema,
  pcoImportInputSchema,
  pcoImportSummarySchema,
  pcoSecretSchema,
  pcoStatusSchema,
  pcoSyncDiffSchema,
  pcoSyncInputSchema,
} from '../../schemas/pco.js';

// Planning Center Services (SPEC §12.2, M8): connection management and the order-of-service ->
// cuelist import. The connection is machine-level (system settings), so its commands need
// `integrations.manage` and, like every administration command, are UI-only while Show Lock is on.
// The import edits the open show (`program.edit`, one undo step). The read side (service types,
// plans, plan items) is REST only: `GET /integrations/pco/...`. Authentication is a Personal Access
// Token (Application ID + Secret); OAuth is future work.
//
// MCP clients get one high-level tool (`import_service_plan`) instead of these commands.

const connection = {
  category: 'admin',
  permission: 'integrations.manage',
  showEdit: true,
  undoable: false,
  mcp: false,
} as const;

export const pcoConfigure = defineCommand({
  ...connection,
  name: 'pco.configure',
  title: 'Connect Planning Center',
  description:
    'Store the Personal Access Token (Application ID + Secret, created at ' +
    'api.planningcenteronline.com/personal_access_tokens) used to read Planning Center Services. ' +
    'The secret is never returned, logged or audited. With `verify` (default) the token is ' +
    'tested right away; the result is in `lastTest` (a rejected token is not an error: the ' +
    'status says so).',
  secretInputs: ['secret'],
  input: z.object({
    appId: pcoAppIdSchema,
    secret: pcoSecretSchema,
    verify: z.boolean().default(true),
  }),
  output: pcoStatusSchema,
});

export const pcoDisconnect = defineCommand({
  ...connection,
  name: 'pco.disconnect',
  destructive: true,
  title: 'Disconnect Planning Center',
  description:
    'Forget the stored Planning Center token. Cuelists already imported keep their cues and ' +
    'references; re-sync needs a new connection.',
  input: z.object({}),
  output: pcoStatusSchema,
});

export const pcoTest = defineCommand({
  ...connection,
  name: 'pco.test',
  title: 'Test Planning Center connection',
  description:
    'Call Planning Center with the stored token and record the result (`lastTest`). A rejected ' +
    'token or an unreachable service is reported in the status, not as an error; CONFLICT only ' +
    'when no token is stored.',
  input: z.object({}),
  output: pcoStatusSchema,
});

export const pcoImportPlan = defineCommand({
  category: 'recording',
  permission: 'program.edit',
  undoable: true,
  mcp: false,
  name: 'pco.importPlan',
  title: 'Import Planning Center plan',
  description:
    'Turn a Planning Center plan (order of service) into blank cues, one per item, with the ' +
    'item title as the name (header items as "— Title —", or skipped with `includeHeaders: ' +
    'false`; pre/post-service items skipped with `includePrePost: false`; `songKey` appends the ' +
    'key to song names), notes from the item description and/or item notes (`notes`, optionally ' +
    'only `noteCategories` such as "Lighting"), numbered `numbering.start`, +`step`... (at most 2 ' +
    'decimals; appended after the last cue when the cuelist is not empty) and a reference to the ' +
    'plan item (`externalRef`). `target` is an existing cuelist (`{ cuelistId }`) or a new one ' +
    '(`{ newCuelist: { name } }`). Cues have no values: they are a scaffold to program. The ' +
    'cuelist remembers the plan so `pco.syncPlan` can update it later. One undo step. CONFLICT ' +
    'when Planning Center is not connected, rejects the token, or the plan is already in the ' +
    'cuelist.',
  input: pcoImportInputSchema,
  output: pcoImportSummarySchema,
});

export const pcoSyncPlan = defineCommand({
  category: 'recording',
  permission: 'program.edit',
  undoable: true,
  mcp: false,
  name: 'pco.syncPlan',
  title: 'Re-sync Planning Center plan',
  description:
    'Re-read the plan a cuelist was imported from and bring its linked cues up to date: names ' +
    'and notes follow the plan, cues for new items are inserted between their neighbours ' +
    '(e.g. 2.5), and cues whose item is gone are deleted when empty or, when they hold values, ' +
    'effects or links, kept and renamed with the prefix "(removed) ". Numbers, values, timing ' +
    'and triggers are never changed and cues are never reordered. `dryRun: true` returns the ' +
    'same diff without changing anything. One undo step.',
  input: pcoSyncInputSchema,
  output: pcoSyncDiffSchema,
});

export const pcoCommands = [
  pcoConfigure,
  pcoDisconnect,
  pcoTest,
  pcoImportPlan,
  pcoSyncPlan,
] as const;
