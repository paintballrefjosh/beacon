import {
  BeaconError,
  bindingSchema,
  ignoredConsoleSchema,
  pendingConsolesSchema,
  surfaceIdSchema,
  surfacePortsSchema,
  surfaceViewSchema,
} from '@beacon/core';
import type { Surface, SurfaceView } from '@beacon/core';
import { bytesToHex, listTemplates, surfaceTemplateSchema } from '@beacon/surfaces';
import { z } from 'zod';
import { FakeMidiDriver } from '../surfaces/fake-midi-driver.js';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

const idParams = z.object({ id: surfaceIdSchema });

/**
 * `GET /surfaces...` (SPEC §9.2, §12): control surfaces with their bindings and live status,
 * the MIDI/OSC ports of this machine, and the hardware templates. Writes are the `surface.*` /
 * `binding.*` commands (`POST /commands/{name}`). With the fake MIDI driver (`BEACON_FAKE_MIDI=1`)
 * a few `/surfaces/fake/...` routes let the web UI and e2e tests play the part of a device.
 */
export function surfaceRoutes(deps: RouteDeps): RouteDef[] {
  const { services } = deps;
  const { system, surfaces } = services;

  const view = (surface: Surface): SurfaceView => ({
    ...surface,
    bindings: system.surfaces.bindingsOf(surface.id),
    status: surfaces.statusOf(surface),
  });

  const routes: RouteDef[] = [
    defineRoute({
      method: 'GET',
      path: '/surfaces',
      summary: 'List control surfaces',
      description:
        'Every control surface with its bindings and live status `{ connected, lastInputAt, ' +
        'error?, learning }`. Create and edit them with the `surface.*` and `binding.*` commands.',
      tags: ['Surfaces'],
      auth: { permission: 'show.view' },
      response: z.array(surfaceViewSchema),
      handler: () => system.surfaces.list().map(view),
    }),

    defineRoute({
      method: 'GET',
      path: '/surfaces/ports',
      summary: 'MIDI and OSC ports of this machine',
      description:
        'The MIDI input/output ports the server can see (`midi.available` is false, with an ' +
        '`error`, when MIDI cannot be used on this machine) and what the OSC surfaces listen on.',
      tags: ['Surfaces'],
      auth: { permission: 'show.view' },
      response: surfacePortsSchema,
      handler: () => surfaces.portsChecked(),
    }),

    defineRoute({
      method: 'GET',
      path: '/surfaces/pending',
      summary: 'MIDI devices waiting to be set up',
      description:
        'The MIDI devices that are plugged in but belong to no control surface: input and ' +
        'output ports paired by name, with the built-in template that fits (`templateId`) when ' +
        'there is one. `ignored` devices were dismissed. Changes are pushed on the `surfaces` ' +
        'WebSocket topic as `pending` events.',
      tags: ['Surfaces'],
      auth: { permission: 'surfaces.configure' },
      response: pendingConsolesSchema,
      handler: () => surfaces.pending(),
    }),

    defineRoute({
      method: 'PUT',
      path: '/surfaces/pending/ignore',
      summary: 'Dismiss a waiting device, or take the dismissal back',
      description:
        'Remembers (by port name, across restarts) that this device should not be offered for ' +
        'set-up, or forgets it again with `ignored: false`.',
      tags: ['Surfaces'],
      auth: { permission: 'surfaces.configure' },
      body: ignoredConsoleSchema.extend({ ignored: z.boolean() }),
      response: pendingConsolesSchema,
      handler: ({ body }) => {
        const { ignored, ...entry } = body;
        return surfaces.setIgnored(entry, ignored);
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/surfaces/templates',
      summary: 'Built-in surface templates',
      description:
        'The hardware templates (APC mini mk2, Launchpad, ...) with their controls, LED styles ' +
        'and presets, for `binding.applyTemplate` and the mapping editor.',
      tags: ['Surfaces'],
      auth: { permission: 'show.view' },
      response: z.array(surfaceTemplateSchema),
      handler: () => listTemplates(),
    }),

    defineRoute({
      method: 'GET',
      path: '/surfaces/:id',
      summary: 'Get a control surface',
      tags: ['Surfaces'],
      auth: { permission: 'show.view' },
      params: idParams,
      response: surfaceViewSchema,
      handler: ({ params }) => view(system.surfaces.require(params.id)),
    }),

    defineRoute({
      method: 'GET',
      path: '/surfaces/:id/bindings',
      summary: 'Bindings of a control surface',
      tags: ['Surfaces'],
      auth: { permission: 'show.view' },
      params: idParams,
      response: z.array(bindingSchema),
      handler: ({ params }) => {
        system.surfaces.require(params.id);
        return system.surfaces.bindingsOf(params.id);
      },
    }),
  ];

  const driver = surfaces.driver.base ?? surfaces.driver;
  if (driver instanceof FakeMidiDriver) {
    const portSchema = z.object({ port: z.string().min(1).max(300) });
    routes.push(
      defineRoute({
        method: 'POST',
        path: '/surfaces/fake/inject',
        summary: 'Fake MIDI: a device sends bytes',
        description:
          'Only with the fake MIDI driver (`BEACON_FAKE_MIDI=1`). `bytes` is one MIDI message ' +
          '(or a whole SysEx F0..F7) as the named virtual device would send it.',
        tags: ['Surfaces'],
        auth: { permission: 'surfaces.configure' },
        body: portSchema.extend({ bytes: z.array(z.number().int().min(0).max(255)).min(1) }),
        response: z.object({ delivered: z.literal(true) }),
        handler: ({ body }) => {
          driver.inject(body.port, body.bytes);
          return { delivered: true as const };
        },
      }),
      defineRoute({
        method: 'POST',
        path: '/surfaces/fake/plug',
        summary: 'Fake MIDI: plug or unplug a virtual device',
        description: 'Only with the fake MIDI driver. Exercises hot-plug reconnection.',
        tags: ['Surfaces'],
        auth: { permission: 'surfaces.configure' },
        body: portSchema.extend({ present: z.boolean() }),
        response: z.object({ present: z.boolean() }),
        handler: ({ body }) => {
          if (body.present) driver.plug(body.port);
          else driver.unplug(body.port);
          return { present: body.present };
        },
      }),
      defineRoute({
        method: 'GET',
        path: '/surfaces/fake/sent',
        summary: 'Fake MIDI: what the server sent to a device',
        description: 'Only with the fake MIDI driver. Messages as hex strings, oldest first.',
        tags: ['Surfaces'],
        auth: { permission: 'surfaces.configure' },
        query: portSchema,
        response: z.object({ messages: z.array(z.string()) }),
        handler: ({ query }) => {
          if (!driver.listPorts().outputs.includes(query.port)) {
            throw BeaconError.notFound('No such virtual MIDI output', { port: query.port });
          }
          return { messages: driver.sent(query.port).map((bytes) => bytesToHex(bytes)) };
        },
      }),
    );
  }
  return routes;
}
