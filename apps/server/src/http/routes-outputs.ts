import {
  BeaconError,
  artnetAssignResultSchema,
  artnetAssignSchema,
  artnetSnapshotSchema,
  jsonValueSchema,
  outputConfigSchema,
  summarizeActor,
  universeSchema,
} from '@beacon/core';
import type { Actor, JsonValue, OutputConfig } from '@beacon/core';
import { z } from 'zod';
import { resolveInterface, validateOutputConfig } from '../engine/output-plan.js';
import { applyBeaconAssignment } from '../hardware/artnet-assignments.js';
import { audited } from './deps.js';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

const interfaceSchema = z.object({
  name: z.string(),
  address: z.string(),
  netmask: z.string(),
  broadcast: z.string(),
  cidr: z.number().int(),
  mac: z.string(),
  internal: z.boolean(),
});

const artNetNodeSchema = z.object({
  /** Address the node advertises (the datagram source if it advertises none). */
  ip: z.string(),
  /** Address the reply actually came from. */
  sourceAddress: z.string(),
  port: z.number().int(),
  shortName: z.string(),
  longName: z.string(),
  nodeReport: z.string(),
  oem: z.number().int(),
  estaManufacturer: z.number().int(),
  versionInfo: z.number().int(),
  netSwitch: z.number().int(),
  subSwitch: z.number().int(),
  numPorts: z.number().int(),
  /** Port-addresses the node outputs (receives from the network). */
  outputPortAddresses: z.array(z.number().int()),
  /** Port-addresses the node reads from DMX and sends onto the network. */
  inputPortAddresses: z.array(z.number().int()),
  mac: z.string(),
  bindIndex: z.number().int(),
});

const nodesQuerySchema = z.object({
  /** How long to listen for ArtPollReply packets. */
  timeoutMs: z.coerce.number().int().min(100).max(10_000).default(1500),
  /** Network interface (address or name) to poll from. Default: the system's choice. */
  interface: z.string().min(1).max(200).optional(),
});

const outputValuesSchema = z.object({
  universe: universeSchema,
  /** When the snapshot was taken. */
  at: z.string(),
  /** 512 slot values, 0-255 (slot 1 is index 0). */
  values: z.array(z.number().int().min(0).max(255)).length(512),
});

function toJson(value: unknown): JsonValue {
  return jsonValueSchema.parse(JSON.parse(JSON.stringify(value)));
}

/** `GET/PUT /outputs` and the helpers the output configuration UI needs (SPEC §8.1, §9.2). */
export function outputRoutes(deps: RouteDeps): RouteDef[] {
  const { services } = deps;
  const { system, engine, network, changes, artnetDevices } = services;
  /** Validate, run and save an output configuration (shared by `PUT /outputs` and the Art-Net assignments). */
  const saveOutputs = async (user: Actor, body: OutputConfig): Promise<void> => {
    const problems = validateOutputConfig(
      body,
      network.listInterfaces().map((i) => ({ name: i.name, address: i.address })),
    );
    if (problems.length > 0) {
      throw BeaconError.validation(
        'The output configuration cannot be used',
        problems.map((message) => ({ path: ['universes'], message })),
      );
    }
    await engine.applyOutputConfig?.(body);
    system.settings.set('outputs', body);
    changes.emit({
      entity: 'settings',
      op: 'update',
      ids: ['outputs'],
      patch: [{ op: 'replace', path: '/value', value: toJson(body) }],
      actor: summarizeActor(user),
    });
  };
  const outputValues = (universe: number) => ({
    universe,
    at: new Date(services.now()).toISOString(),
    values: [...engine.getUniverse(universe)],
  });

  return [
    defineRoute({
      method: 'GET',
      path: '/outputs',
      summary: 'Output configuration',
      description:
        'Which protocol and destination each Beacon universe is sent to (sACN, Art-Net), plus ' +
        'the engine frame rate. A fresh install sends sACN multicast on universes 1-16 at ' +
        'priority 100 with the source name "Beacon".',
      tags: ['Output'],
      auth: { permission: 'show.view' },
      response: outputConfigSchema,
      handler: () => system.settings.outputs,
    }),

    defineRoute({
      method: 'PUT',
      path: '/outputs',
      summary: 'Replace the output configuration',
      description:
        'Validates the configuration, applies it to the running engine and saves it. The ' +
        'engine starts the new outputs before it stops the old ones, so DMX does not drop out; ' +
        'for a moment both send the same values. If the new outputs cannot be opened (for ' +
        'example the network interface is gone) the previous configuration keeps running and ' +
        'nothing is saved (409). Enttec USB outputs run when the widget is plugged in; a missing widget is reported in `GET /outputs/status`, not as an error here.',
      tags: ['Output'],
      auth: { permission: 'output.configure' },
      body: outputConfigSchema,
      response: outputConfigSchema,
      responses: { 409: 'The engine could not open the new outputs' },
      async handler({ actor, body }) {
        const user = actor as Actor;
        await audited(services, user, 'outputs.update', body, () => saveOutputs(user, body));
        return system.settings.outputs;
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/outputs/interfaces',
      summary: 'Local network interfaces',
      description:
        "This machine's IPv4 interfaces, for choosing which one sACN and Art-Net use. " +
        'Loopback is included and flagged `internal`.',
      tags: ['Output'],
      auth: { permission: 'output.configure' },
      response: z.array(interfaceSchema),
      handler: () => network.listInterfaces(),
    }),

    defineRoute({
      method: 'GET',
      path: '/outputs/nodes',
      summary: 'Discover Art-Net nodes',
      description:
        'Broadcasts an ArtPoll and returns the ArtPollReply of every node that answers within ' +
        '`timeoutMs`. Takes that long to respond.',
      tags: ['Output'],
      auth: { permission: 'output.configure' },
      query: nodesQuerySchema,
      response: z.array(artNetNodeSchema),
      responses: { 409: 'The discovery socket could not be opened' },
      async handler({ query }) {
        const nic = resolveInterface(query.interface, network.listInterfaces());
        if (nic.problem) throw BeaconError.validation(`Cannot discover nodes: ${nic.problem}`);
        try {
          const nodes = await network.discoverArtNetNodes({
            timeoutMs: query.timeoutMs,
            ...(nic.address !== undefined ? { interfaceAddress: nic.address } : {}),
          });
          return nodes.map(({ type: _type, ...node }) => node);
        } catch (error) {
          throw BeaconError.conflict(
            `Art-Net discovery failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/outputs/artnet/devices',
      summary: 'Art-Net devices',
      description:
        'The Art-Net devices found by continuous discovery: IP, MAC, names, firmware, manufacturer, ' +
        'every port with its direction, Port-Address and status, online state and missed polls, ' +
        'which Beacon universes reach each output port, and the mismatches between the devices and ' +
        "Beacon's output configuration (each flag lists the one-click fixes). Beacon polls every " +
        '3 seconds while a client is subscribed to the `artnet` WebSocket topic, which pushes the ' +
        'same snapshot on every change; this returns the latest one.',
      tags: ['Output'],
      auth: { permission: 'output.configure' },
      response: artnetSnapshotSchema,
      handler: () => artnetDevices.snapshot(),
    }),

    defineRoute({
      method: 'POST',
      path: '/outputs/artnet/poll',
      summary: 'Poll for Art-Net devices now',
      description:
        'Sends an ArtPoll and returns the snapshot a second later. Use it when nobody is ' +
        'subscribed to the `artnet` topic.',
      tags: ['Output'],
      auth: { permission: 'output.configure' },
      response: artnetSnapshotSchema,
      responses: { 409: 'The Art-Net socket could not be opened' },
      async handler() {
        try {
          return await artnetDevices.pollNow();
        } catch (error) {
          throw BeaconError.conflict(
            `Art-Net discovery failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/outputs/artnet/assign',
      summary: 'Assign a universe to an Art-Net device',
      description:
        "Two ways. `mode: beacon` changes Beacon's output configuration so universe N goes to the " +
        "device's IP address by unicast, as Art-Net Port-Address `portAddress` (default N-1: give " +
        "the port's own address to match a device whose universe is set on the device); " +
        '`beacon-remove` stops sending to it. `mode: node` programs the device: it sends ArtAddress ' +
        'to set one output port to a Port-Address, and reports whether the node then said so. ' +
        'Programming a node changes the device, so it needs `confirm: true`, and it is refused ' +
        'unless the node says its Port-Addresses can be set over the network. Some nodes ignore ' +
        'ArtAddress anyway (`verified: false`).',
      tags: ['Output'],
      auth: { permission: 'output.configure' },
      body: artnetAssignSchema,
      response: artnetAssignResultSchema,
      responses: {
        404: 'No such device or port',
        409: 'The device is offline or cannot be programmed over the network',
      },
      async handler({ actor, body }) {
        const user = actor as Actor;
        return audited(services, user, 'outputs.artnet.assign', body, async () => {
          if (body.mode === 'node') {
            const verified = await artnetDevices.programPort(
              body.deviceId,
              body.bindIndex,
              body.slot,
              body.portAddress,
            );
            return { mode: 'node' as const, verified };
          }
          await saveOutputs(user, applyBeaconAssignment(system.settings.outputs, body));
          return { mode: body.mode, verified: null };
        });
      },
    }),

    defineRoute({
      method: 'DELETE',
      path: '/outputs/artnet/devices/:id',
      summary: 'Forget an Art-Net device',
      description:
        'Drops a device from the list (one that is gone for good). It reappears if it answers ' +
        'ArtPoll again.',
      tags: ['Output'],
      auth: { permission: 'output.configure' },
      params: z.object({ id: z.string().min(1).max(100) }),
      response: artnetSnapshotSchema,
      responses: { 404: 'No such device' },
      handler({ params }) {
        if (!artnetDevices.forget(params.id)) {
          throw BeaconError.notFound(`No Art-Net device ${params.id}`);
        }
        return artnetDevices.snapshot();
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/outputs/:universe/values',
      summary: 'Current DMX values of a universe',
      description:
        'The 512 slot values (0-255; slot 1 is index 0) the engine is outputting for the ' +
        'universe right now: a snapshot of what the `output:N` WebSocket topic streams. Any ' +
        'universe number works; one that is not sent anywhere reads as all zeros.',
      tags: ['Output'],
      auth: { permission: 'show.view' },
      params: z.object({ universe: z.coerce.number().pipe(universeSchema) }),
      response: outputValuesSchema,
      handler: ({ params }) => outputValues(params.universe),
    }),

    defineRoute({
      method: 'GET',
      path: '/output/values',
      summary: 'Current DMX values of a universe (query form)',
      description: 'Same as `GET /outputs/{universe}/values`, with `?universe=N` (default 1).',
      tags: ['Output'],
      auth: { permission: 'show.view' },
      query: z.object({ universe: z.coerce.number().pipe(universeSchema).default(1) }),
      response: outputValuesSchema,
      handler: ({ query }) => outputValues(query.universe),
    }),
  ];
}
