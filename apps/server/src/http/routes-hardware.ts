import {
  enttecOutputStatusSchema,
  inputValuesSchema,
  inputViewSchema,
  rdmDeviceViewSchema,
  rdmLineSchema,
  serialDevicesSchema,
  universeSchema,
} from '@beacon/core';
import { z } from 'zod';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

/** USB DMX, DMX input and RDM reads (SPEC §8.1-8.3). Changes go through the `input.*` and `rdm.*` commands. */
export function hardwareRoutes(deps: RouteDeps): RouteDef[] {
  const { services } = deps;
  const { inputs, rdm, engine, serial } = services;

  return [
    defineRoute({
      method: 'GET',
      path: '/hardware/serial',
      summary: 'USB DMX serial devices',
      description:
        'Serial ports that look like an Enttec DMX USB Pro / Pro Mk2 or DMXking widget, for ' +
        'choosing a USB output. `available` is false (with `error`) when the serial port ' +
        'library cannot be loaded on this machine. Prefer `serialNumber` over `path` in the ' +
        'output configuration: it survives replugging into another port.',
      tags: ['Output'],
      auth: { permission: 'output.configure' },
      response: serialDevicesSchema,
      handler: () => serial(),
    }),

    defineRoute({
      method: 'GET',
      path: '/outputs/status',
      summary: 'Enttec output status',
      description:
        'Connection state of each configured Enttec USB output: connected, the serial path and ' +
        'number, and the last error. The same counters are in `engine.stats` ' +
        '(`enttecOutputs`, `enttecConnected`, `enttecError`).',
      tags: ['Output'],
      auth: { permission: 'show.view' },
      response: z.object({ enttec: z.array(enttecOutputStatusSchema) }),
      handler: () => ({ enttec: engine.enttecStatus() }),
    }),

    defineRoute({
      method: 'GET',
      path: '/inputs',
      summary: 'DMX input sources',
      description:
        'External DMX input sources (sACN, Art-Net, Enttec USB) with their live status: whether ' +
        'data is arriving, who is sending, when the last frame came and any listen error. ' +
        'Create and change them with the `input.create`, `input.update` and `input.delete` commands.',
      tags: ['Input'],
      auth: { permission: 'show.view' },
      response: z.array(inputViewSchema),
      handler: () => inputs.list(),
    }),

    defineRoute({
      method: 'GET',
      path: '/inputs/:id/values',
      summary: 'Values of an input universe',
      description:
        'The 512 slot values (0-255; slot 1 is index 0) an input source delivers for one of its ' +
        'universes (`universe` is the source universe, default the first), for visualising the ' +
        'external feed. All zeros with `active: false` while the source is silent.',
      tags: ['Input'],
      auth: { permission: 'show.view' },
      params: z.object({ id: z.string().min(1) }),
      query: z.object({ universe: z.coerce.number().pipe(universeSchema).optional() }),
      response: inputValuesSchema,
      responses: { 404: 'No such input' },
      handler: ({ params, query }) => inputs.values(params.id, query.universe),
    }),

    defineRoute({
      method: 'GET',
      path: '/rdm/lines',
      summary: 'RDM lines',
      description:
        'The DMX lines RDM can run on: enabled Enttec USB outputs, Art-Net node ports found by ' +
        'ArtPoll (the poll is reused for 30 s; `refresh=true` polls again and takes about a ' +
        'second), and the simulated line when the server runs with `BEACON_SIM_RDM=<n>`.',
      tags: ['RDM'],
      auth: { permission: 'rdm.view' },
      query: z.object({ refresh: z.enum(['true', 'false']).optional() }),
      response: z.array(rdmLineSchema),
      handler: ({ query }) => rdm.lines(query.refresh === 'true'),
    }),

    defineRoute({
      method: 'GET',
      path: '/rdm/lines/:lineId/devices',
      summary: 'RDM devices of a line',
      description:
        'The devices found by the last discovery on the line, with their best fixture-library ' +
        'match, the fixture patched at their address and an overlap flag. Run `rdm.discover` to ' +
        'search; `rdm.refresh` reads sensors, status messages and lamp hours of one device.',
      tags: ['RDM'],
      auth: { permission: 'rdm.view' },
      params: z.object({ lineId: z.string().min(1) }),
      response: z.array(rdmDeviceViewSchema),
      responses: { 404: 'No such line' },
      handler: ({ params }) => rdm.devices(params.lineId),
    }),
  ];
}
