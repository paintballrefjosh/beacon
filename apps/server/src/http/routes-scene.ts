import { createHash } from 'node:crypto';
import {
  BeaconError,
  SCENE_UNITS,
  mvrPreviewSchema,
  mvrUploadSchema,
  newId,
  storedModelSchema,
  venueSceneSchema,
} from '@beacon/core';
import type { Actor } from '@beacon/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  ProfileResources,
  SCENE_MODEL_RETENTION_MS,
  SceneModels,
  readScene,
} from '../catalog/scene.js';
import { readMvrUpload } from '../commands/handlers-mvr.js';
import { openRigReader } from '../commands/rig-support.js';
import { planMvr } from '../mvr/plan.js';
import { parseGltf } from '../scene/gltf.js';
import { executeCommand } from './deps.js';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

const GLB_TYPE = 'model/gltf-binary';
const GLTF_TYPE = 'model/gltf+json';
/** Content type for MVR uploads larger than the generic 20 MB raw-body limit. */
export const MVR_TYPE = 'application/x-mvr';

export interface SceneBodyLimits {
  maxModelBytes: number;
  maxMvrBytes: number;
}

/**
 * Let Fastify hand model and MVR uploads to a route as a `Buffer`. `application/octet-stream`
 * and `application/zip` are already accepted by the library import (20 MB); the types below
 * carry the larger, configurable limits.
 */
export function registerSceneBodies(app: FastifyInstance, limits: SceneBodyLimits): void {
  app.addContentTypeParser(
    [GLB_TYPE, GLTF_TYPE],
    { parseAs: 'buffer', bodyLimit: limits.maxModelBytes },
    (_request, body, done) => done(null, body),
  );
  app.addContentTypeParser(
    MVR_TYPE,
    { parseAs: 'buffer', bodyLimit: limits.maxMvrBytes },
    (_request, body, done) => done(null, body),
  );
}

const modelIdParam = z.object({ modelId: z.uuid() });

const uploadQuery = z.object({
  /** Display name, usually the file name. */
  name: z.string().trim().min(1).max(200).optional(),
  /** The model's unit when it is not meters (CAD exports are often millimeters). */
  units: z.enum(SCENE_UNITS).optional(),
  /** `z` when the model was authored z-up. Default: keep the current setting, else `y`. */
  upAxis: z.enum(['y', 'z']).optional(),
});

const modelUploadSchema = z.object({ scene: venueSceneSchema, model: storedModelSchema });

const resourceParams = z.object({
  profileId: z.string().min(1).max(100),
  name: z.string().min(1).max(260),
});

function bodyBuffer(body: unknown, what: string): Buffer {
  if (!Buffer.isBuffer(body) || body.length === 0) {
    throw BeaconError.validation(`Send the ${what} as the raw request body`);
  }
  return body;
}

const baseName = (name: string | undefined): string | undefined => {
  const base = name?.split(/[\\/]/).pop()?.trim();
  return base ? base.slice(0, 200) : undefined;
};

/** The 3D scene of the open show's venue: room model, MVR import and profile pictures (M9). */
export function sceneRoutes(deps: RouteDeps): RouteDef[] {
  const { services } = deps;
  const run = (actor: Actor | null, name: string, input: unknown, requestId: string) =>
    executeCommand(deps, actor as Actor, name, input, requestId);

  return [
    defineRoute({
      method: 'GET',
      path: '/venue/scene',
      summary: 'Get the 3D scene settings',
      description:
        "The open show's venue 3D scene: the room model placement (if any), haze and floor " +
        '(defaults when never changed). Coordinates are Beacon meters, z up (origin downstage ' +
        'centre, x audience-right, y upstage). The model placement is documented on the ' +
        '`model` schema: units, axis mapping, scale, rotation, position, in that order.',
      tags: ['Scene'],
      auth: { permission: 'show.view' },
      response: venueSceneSchema,
      handler: () => {
        const { venueId, rig } = openRigReader(services);
        return readScene(rig.db, venueId);
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/venue/scene/model',
      summary: 'Upload the room model',
      description:
        'The request body is the raw model file: a GLB (`Content-Type: model/gltf-binary`) or a ' +
        'glTF 2.0 JSON file with embedded buffers (`model/gltf+json`); `application/octet-stream` ' +
        'works for files up to 20 MB and is detected by content. The file must be self-contained: ' +
        'references to external files or URLs are rejected. The size limit is 50 MB by default ' +
        '(`BEACON_MAX_MODEL_BYTES`). The model becomes the venue room model: a first upload gets ' +
        'the default placement (origin, meters, y-up, scale 1), a replacement keeps the ' +
        'current placement. Pass `units` / `upAxis` when the file is not meters / y-up. Replaced ' +
        'files stay stored for a day so undo can restore them. Runs `venue.scene.update`.',
      tags: ['Scene'],
      auth: { permission: 'patch.edit' },
      query: uploadQuery,
      rawBody: [GLB_TYPE, GLTF_TYPE, 'application/octet-stream'],
      response: modelUploadSchema,
      status: 201,
      responses: { 400: 'Not a glTF/GLB file, or it refers to external files', 413: 'Too large' },
      handler: async ({ actor, request, query }) => {
        const body = bodyBuffer(request.body, 'model file');
        const parsed = parseGltf(body);
        const declared = (request.headers['content-type'] ?? '')
          .split(';')[0]
          ?.trim()
          .toLowerCase();
        if (
          (declared === GLB_TYPE && parsed.format !== 'glb') ||
          (declared === GLTF_TYPE && parsed.format !== 'gltf')
        ) {
          throw BeaconError.validation(
            `The file is a ${parsed.format} but was sent as ${declared}`,
          );
        }
        if (body.length > services.maxModelBytes) {
          throw BeaconError.validation(
            `The model is larger than the ${Math.round(services.maxModelBytes / 1048576)} MB limit`,
          );
        }
        const { rig } = openRigReader(services);
        const models = new SceneModels(rig.db);
        const modelId = newId();
        const name = query.name ?? 'Room model';
        models.put(
          { id: modelId, name, format: parsed.format, bytes: body },
          new Date(services.now()).toISOString(),
        );
        try {
          const scene = await run(
            actor,
            'venue.scene.update',
            {
              model: {
                modelId,
                name,
                ...(query.units ? { units: query.units } : {}),
                ...(query.upAxis ? { upAxis: query.upAxis } : {}),
              },
            },
            request.id,
          );
          models.prune(modelId, new Date(services.now() - SCENE_MODEL_RETENTION_MS).toISOString());
          return {
            scene,
            model: { modelId, name, bytes: body.length, format: parsed.format },
          };
        } catch (error) {
          models.delete(modelId);
          throw error;
        }
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/venue/scene/model/:modelId',
      summary: 'Download a room model',
      description:
        'The stored model file: `model/gltf-binary` for a GLB, `model/gltf+json` for glTF. ' +
        'Model ids never change content, so responses are cached for a year (private) and ' +
        'carry an ETag.',
      tags: ['Scene'],
      auth: { permission: 'show.view' },
      params: modelIdParam,
      responses: { 304: 'Not modified', 404: 'No such model' },
      handler: ({ params, request, reply }) => {
        const { rig } = openRigReader(services);
        const model = new SceneModels(rig.db).get(params.modelId);
        if (!model) throw BeaconError.notFound('Room model not found');
        const etag = `"${model.id}"`;
        void reply
          .header('cache-control', 'private, max-age=31536000, immutable')
          .header('etag', etag)
          .header('content-security-policy', "sandbox; default-src 'none'")
          .type(model.format === 'glb' ? GLB_TYPE : GLTF_TYPE);
        if (request.headers['if-none-match'] === etag) return reply.status(304).send();
        return reply.status(200).send(model.bytes);
      },
    }),
    defineRoute({
      method: 'DELETE',
      path: '/venue/scene/model',
      summary: 'Remove the room model',
      description:
        'Runs `venue.scene.removeModel`. The stored file is kept for a day so undo can bring it ' +
        'back. Succeeds when there is no model.',
      tags: ['Scene'],
      auth: { permission: 'patch.edit' },
      response: venueSceneSchema,
      handler: ({ actor, request }) => run(actor, 'venue.scene.removeModel', {}, request.id),
    }),
    defineRoute({
      method: 'POST',
      path: '/venue/import/mvr',
      summary: 'Upload an MVR file for import',
      description:
        'The request body is the raw My Virtual Rig (`.mvr`) file: `Content-Type: ' +
        `${MVR_TYPE}\` (up to 100 MB by default, \`BEACON_MAX_MVR_BYTES\`), or ` +
        '`application/zip` / `application/octet-stream` for files up to 20 MB. The file is ' +
        'parsed and kept for about 30 minutes. Returns `uploadId` and a preview with the ' +
        'default options (nothing changes in the venue); then run `venue.importMvr` with the ' +
        '`uploadId`, first with `dryRun` to choose options, then for real.',
      tags: ['Scene'],
      auth: { permission: 'patch.edit' },
      query: z.object({ name: z.string().max(260).optional() }),
      rawBody: [MVR_TYPE, 'application/zip', 'application/octet-stream'],
      response: mvrUploadSchema,
      status: 201,
      responses: { 400: 'Not an MVR file' },
      handler: ({ request, query }) => {
        const body = bodyBuffer(request.body, 'MVR file');
        const doc = readMvrUpload(body);
        const { rig } = openRigReader(services);
        const plan = planMvr({
          doc,
          options: {
            dryRun: true,
            fixtures: 'add',
            patch: true,
            positions: true,
            roomModel: false,
          },
          profiles: rig.profiles(),
          fixtures: rig.fixtures(),
          maxModelBytes: services.maxModelBytes,
        });
        const uploadId = services.uploads.mvr.put(
          { bytes: new Uint8Array(body), name: baseName(query.name) ?? 'MVR file' },
          body.length,
        );
        return { uploadId, preview: mvrPreviewSchema.parse(plan.preview) };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/profiles/:profileId/resources/:name',
      summary: 'Download a profile picture',
      description:
        'A picture stored with a venue profile, such as a gobo image from a GDTF ' +
        '(`WheelSlot.image`, for example `wheels/Gobo1.png`; URL-encode the slash). Served ' +
        'with the content type detected on upload (PNG, JPEG, WebP or SVG) and an ETag; ' +
        'responses may be cached for an hour. SVGs are served with `Content-Security-Policy: ' +
        'sandbox`.',
      tags: ['Scene'],
      auth: { permission: 'show.view' },
      params: resourceParams,
      responses: { 304: 'Not modified', 404: 'No such picture' },
      handler: ({ params, request, reply }) => {
        const { rig } = openRigReader(services);
        const resource = new ProfileResources(rig.db).get(params.profileId, params.name);
        if (!resource) throw BeaconError.notFound('Profile picture not found');
        const etag = `"${createHash('sha1').update(resource.bytes).digest('hex')}"`;
        void reply
          .header('cache-control', 'private, max-age=3600')
          .header('etag', etag)
          .header(
            'content-security-policy',
            "sandbox; default-src 'none'; style-src 'unsafe-inline'",
          )
          .type(resource.mime);
        if (request.headers['if-none-match'] === etag) return reply.status(304).send();
        return reply.status(200).send(resource.bytes);
      },
    }),
  ];
}
