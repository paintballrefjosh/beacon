import { BeaconError, newId, stageArea, venuePlanSchema } from '@beacon/core';
import type { Actor } from '@beacon/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PLAN_IMAGE_RETENTION_MS, PlanImages, readPlan } from '../catalog/plan.js';
import type { PlanImageMime } from '../catalog/plan.js';
import { readRoomObjects } from '../catalog/room.js';
import { openRigReader } from '../commands/rig-support.js';
import { executeCommand } from './deps.js';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

/** Largest background image accepted (bytes). */
export const MAX_PLAN_IMAGE_BYTES = 15 * 1024 * 1024;

const imageIdParam = z.object({ imageId: z.uuid() });

const hasPrefix = (bytes: Uint8Array, prefix: readonly number[], offset = 0): boolean =>
  prefix.every((value, i) => bytes[offset + i] === value);

/** SVG content that could run script if the file were ever opened as a document. */
const UNSAFE_SVG = /<\s*(script|foreignObject|iframe|embed|object)\b|\son[a-z]+\s*=|javascript:/i;

/**
 * The image type of `bytes` judged by content (never by the declared type or file name), or
 * `null` when it is not a PNG, JPEG, WebP or a safe-looking SVG.
 */
export function sniffPlanImage(bytes: Uint8Array): PlanImageMime | null {
  if (hasPrefix(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (hasPrefix(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (hasPrefix(bytes, [0x52, 0x49, 0x46, 0x46]) && hasPrefix(bytes, [0x57, 0x45, 0x42, 0x50], 8)) {
    return 'image/webp';
  }
  const head = Buffer.from(bytes.subarray(0, 4096)).toString('utf8');
  if (/<svg[\s>]/i.test(head)) {
    const text = Buffer.from(bytes).toString('utf8');
    return UNSAFE_SVG.test(text) ? null : 'image/svg+xml';
  }
  return null;
}

/**
 * Let Fastify hand image request bodies to a route as a `Buffer` (up to
 * {@link MAX_PLAN_IMAGE_BYTES}). Call once per app.
 */
export function registerImageBodies(app: FastifyInstance): void {
  app.addContentTypeParser(
    /^image\/.+/i,
    { parseAs: 'buffer', bodyLimit: MAX_PLAN_IMAGE_BYTES },
    (_request, body, done) => done(null, body),
  );
}

/** The 2D plan of the open show's venue: settings and the background image (SPEC §4.1, §10.2). */
export function planRoutes(deps: RouteDeps): RouteDef[] {
  const { services } = deps;
  const run = (actor: Actor | null, input: unknown, requestId: string) =>
    executeCommand(deps, actor as Actor, 'venue.setPlan', input, requestId);

  return [
    defineRoute({
      method: 'GET',
      path: '/plan',
      summary: 'Get the 2D plan settings',
      description:
        "Stage size, grid, snap, label mode and background placement of the open show's venue " +
        '(defaults when never changed). Coordinates are meters with the origin at downstage ' +
        'centre: +x is audience-right, +y is upstage, +z is up.',
      tags: ['Plan'],
      auth: { permission: 'show.view' },
      response: venuePlanSchema,
      handler: () => {
        const { venueId, rig } = openRigReader(services);
        return readPlan(rig.db, venueId);
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/plan/background',
      summary: 'Upload the plan background image',
      description:
        'The request body is the raw image file with its own `Content-Type` (`image/png`, ' +
        '`image/jpeg`, `image/webp` or `image/svg+xml`; at most 15 MB). The type is verified ' +
        'against the content and SVGs containing script are rejected. The image is stored in ' +
        'the venue and becomes the plan background (default placement: centred on the stage, ' +
        'as wide as the stage; `aspect` is height / width of the image and sets its height). ' +
        'Replaced images stay stored for a day so undo can restore them. Runs `venue.setPlan`.',
      tags: ['Plan'],
      auth: { permission: 'patch.edit' },
      query: z.object({ aspect: z.coerce.number().positive().max(1000).optional() }),
      response: venuePlanSchema,
      status: 201,
      responses: { 400: 'Not a supported image, or the type does not match the content' },
      handler: async ({ actor, request, query }) => {
        const body: unknown = request.body;
        if (!Buffer.isBuffer(body) || body.length === 0) {
          throw BeaconError.validation(
            'Send the image file as the request body with an image Content-Type',
          );
        }
        const declared = (request.headers['content-type'] ?? '')
          .split(';')[0]
          ?.trim()
          .toLowerCase();
        const mime = sniffPlanImage(body);
        if (!mime) {
          throw BeaconError.validation(
            'Unsupported or unsafe image. Use a PNG, JPEG, WebP or SVG (without scripts) file.',
          );
        }
        if (declared !== mime) {
          throw BeaconError.validation(
            `The file is ${mime} but was sent as ${declared || 'no type'}`,
          );
        }
        const { venueId, rig } = openRigReader(services);
        const current = readPlan(rig.db, venueId);
        const images = new PlanImages(rig.db);
        const imageId = newId();
        images.put({ id: imageId, mime, bytes: body }, new Date(services.now()).toISOString());
        try {
          // A new background starts over the stage (the plan's default area without one).
          const area = stageArea(readRoomObjects(rig.db), current);
          const widthM = area.widthM;
          const plan = await run(
            actor,
            {
              background: {
                imageId,
                x: area.x,
                y: area.y,
                widthM,
                heightM: query.aspect ? widthM * query.aspect : area.depthM,
                opacity: current.background?.opacity ?? 0.5,
                rotationDeg: 0,
              },
            },
            request.id,
          );
          images.prune(imageId, new Date(services.now() - PLAN_IMAGE_RETENTION_MS).toISOString());
          return plan;
        } catch (error) {
          images.delete(imageId);
          throw error;
        }
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/plan/background/:imageId',
      summary: 'Download a plan background image',
      description:
        'The stored image bytes. Image ids never change content, so responses are cached ' +
        'for a year (private). SVGs are served with `Content-Security-Policy: sandbox` and ' +
        '`X-Content-Type-Options: nosniff`.',
      tags: ['Plan'],
      auth: { permission: 'show.view' },
      params: imageIdParam,
      responses: { 304: 'Not modified', 404: 'No such image' },
      handler: ({ params, request, reply }) => {
        const { rig } = openRigReader(services);
        const image = new PlanImages(rig.db).get(params.imageId);
        if (!image) throw BeaconError.notFound('Background image not found');
        const etag = `"${image.id}"`;
        void reply
          .header('cache-control', 'private, max-age=31536000, immutable')
          .header('etag', etag)
          .header(
            'content-security-policy',
            "sandbox; default-src 'none'; style-src 'unsafe-inline'",
          )
          .header('x-content-type-options', 'nosniff')
          .type(image.mime);
        if (request.headers['if-none-match'] === etag) return reply.status(304).send();
        return reply.status(200).send(image.bytes);
      },
    }),
    defineRoute({
      method: 'DELETE',
      path: '/plan/background',
      summary: 'Remove the plan background image',
      description:
        'Clears the background and deletes the stored image (`venue.setPlan` with ' +
        '`background: null`). Undo restores the placement but not the deleted image. ' +
        'Succeeds when there is no background.',
      tags: ['Plan'],
      auth: { permission: 'patch.edit' },
      response: venuePlanSchema,
      handler: async ({ actor, request }) => {
        const { venueId, rig } = openRigReader(services);
        const current = readPlan(rig.db, venueId);
        if (!current.background) return current;
        const plan = await run(actor, { background: null }, request.id);
        new PlanImages(rig.db).delete(current.background.imageId);
        return plan;
      },
    }),
  ];
}
