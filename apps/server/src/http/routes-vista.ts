import {
  BeaconError,
  isBlockedByShowLock,
  showCreate,
  summarizeActor,
  vistaFileSchema,
  vistaImportResultSchema,
  vistaImportSchema,
  vistaReportSchema,
} from '@beacon/core';
import type { Actor } from '@beacon/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { planVistaImport, writeVistaShow } from '../vista/import.js';
import type { VistaChoices } from '../vista/import.js';
import { audited } from './deps.js';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

/** Content type of an uploaded Vista `.v3s` file. */
export const VISTA_FILE_TYPE = 'application/x-vista-show';
const MAX_VISTA_FILE_BYTES = 64 * 1024 * 1024;
/** The choices carry a whole fixture profile per fixture type. */
const MAX_CHOICES_BYTES = 16 * 1024 * 1024;

/** Let Fastify hand uploaded Vista files to the upload route as a `Buffer`. */
export function registerVistaBodies(app: FastifyInstance): void {
  app.addContentTypeParser(
    VISTA_FILE_TYPE,
    { parseAs: 'buffer', bodyLimit: MAX_VISTA_FILE_BYTES },
    (_request, body, done) => done(null, body),
  );
}

const sourceParam = z.object({ source: z.uuid() });

export function vistaRoutes(deps: RouteDeps): RouteDef[] {
  const { services } = deps;
  const { catalog, system, uploads } = services;

  const plan = (source: string, choices: VistaChoices) => {
    const parsed = uploads.vista.get(source);
    if (!parsed) {
      throw BeaconError.notFound('The uploaded Vista file has expired. Choose it again.');
    }
    return planVistaImport(
      parsed,
      choices,
      catalog.venues.list().map((venue) => venue.name),
    );
  };

  return [
    defineRoute({
      method: 'POST',
      path: '/shows/vista',
      summary: 'Upload a Vista show file',
      description:
        'The request body is a Chroma-Q Vista `.v3s` file ' +
        `(\`Content-Type: ${VISTA_FILE_TYPE}\`). Nothing is added: the response says what it ` +
        'holds, and its `source` works with the check and import routes for about 30 minutes.',
      tags: ['Shows'],
      auth: { permission: 'show.manage' },
      rawBody: [VISTA_FILE_TYPE],
      response: vistaFileSchema,
      status: 201,
      responses: { 400: 'Not a readable Vista show file', 413: 'Too large' },
      handler: async ({ request }) => {
        const body = request.body;
        if (!Buffer.isBuffer(body)) {
          throw BeaconError.validation(`Send the show file as ${VISTA_FILE_TYPE}`);
        }
        const parsed = await services.importer.run('vistaShow', { bytes: body });
        return {
          source: uploads.vista.put(parsed, body.length),
          fixtures: parsed.fixtureNumbers.length,
          groups: parsed.groups.length,
          cuelists: parsed.cuelists.map((list) => ({
            name: list.name,
            cues: list.cues.length,
            effects: list.cues.filter((cue) => cue.effects.length > 0).length,
          })),
        };
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/shows/vista/:source/check',
      summary: 'Check a Vista import',
      description:
        'What the choices would create and what would be left out. `problems` lists why it ' +
        'cannot run yet. Nothing is added.',
      tags: ['Shows'],
      auth: { permission: 'show.manage' },
      params: sourceParam,
      body: vistaImportSchema,
      bodyLimit: MAX_CHOICES_BYTES,
      response: vistaReportSchema,
      handler: ({ params, body }) => plan(params.source, body).report,
    }),
    defineRoute({
      method: 'POST',
      path: '/shows/vista/:source/import',
      summary: 'Import a Vista show',
      description:
        'Add a new venue and show from an uploaded Vista file. The show is not opened. ' +
        '409 while the check reports problems.',
      tags: ['Shows'],
      auth: { permission: 'show.manage' },
      params: sourceParam,
      body: vistaImportSchema,
      bodyLimit: MAX_CHOICES_BYTES,
      response: vistaImportResultSchema,
      status: 201,
      responses: { 404: 'The upload has expired', 409: 'Problems to fix first' },
      handler: ({ actor, params, body }) => {
        const user = actor as Actor;
        return audited(services, user, 'show.importVista', { venue: body.venueName }, () => {
          if (isBlockedByShowLock(showCreate, user, system.settings.showLocked)) {
            throw BeaconError.showLocked();
          }
          const planned = plan(params.source, body);
          const { show, venue } = writeVistaShow(catalog, planned, body, (id) =>
            uploads.profileResources.get(id),
          );
          const by = summarizeActor(user);
          services.changes.emit({
            entity: 'venue',
            op: 'create',
            ids: [venue.id],
            venueId: venue.id,
            patch: [],
            actor: by,
          });
          services.changes.emit({
            entity: 'show',
            op: 'create',
            ids: [show.id],
            showId: show.id,
            venueId: venue.id,
            patch: [],
            actor: by,
          });
          uploads.vista.delete(params.source);
          return { show, venue, report: planned.report };
        });
      },
    }),
  ];
}
