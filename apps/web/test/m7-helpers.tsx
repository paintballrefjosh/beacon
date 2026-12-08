import type { BeaconClient } from '@beacon/client';
import { BeaconError, newId } from '@beacon/core';
import type { Binding, BindingDraft, BindingId, Role, SurfaceId } from '@beacon/core';
import { BUILT_IN_TEMPLATES, expandTemplatePreset } from '@beacon/surfaces';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { RenderResult } from '@testing-library/react';
import type { ReactElement } from 'react';
import { AuthProvider, useAuth } from '../src/api/session.js';
import type { rdmLineSchema, RdmDevice } from '../src/api/rdm-contract.js';
import type { z } from 'zod';
import type { SurfaceView } from '../src/api/surfaces-contract.js';
import { ToastProvider } from '../src/ui/toast.js';
import { FakeSocket, makeMe } from './helpers.js';
import { FakeProgram } from './program-helpers.js';
import type { RecordedCall } from './rig-helpers.js';

type Handler = (input: Record<string, unknown>) => unknown;

export function makeSurface(fields: Partial<SurfaceView> = {}): SurfaceView {
  return {
    id: newId<SurfaceId>(),
    name: 'APC mini',
    kind: 'midi',
    templateId: 'akai-apc-mini-mk2',
    midi: { inputName: 'APC mini mk2 MIDI 1', outputName: 'APC mini mk2 MIDI 1' },
    enabled: true,
    bindings: [],
    status: { connected: true, lastInputAt: null },
    ...fields,
  };
}

export function makeBinding(surfaceId: string, fields: Partial<Binding> = {}): Binding {
  return {
    id: newId<BindingId>(),
    surfaceId,
    input: { kind: 'midi-note', channel: 1, number: 0 },
    command: 'cuelist.go',
    args: { cuelistNumber: 1 },
    behavior: 'trigger',
    ...fields,
  } as Binding;
}

export function makeDevice(fields: Partial<RdmDevice> & { uid: string }): RdmDevice {
  return {
    label: undefined,
    softwareVersion: undefined,
    lampHours: undefined,
    sensors: undefined,
    status: undefined,
    match: undefined,
    fixtureId: undefined,
    manufacturerId: 0x4a50,
    modelId: 1,
    manufacturer: 'Chauvet DJ',
    model: 'SlimPAR 56',
    startAddress: 1,
    footprint: 3,
    personality: { current: 1, count: 2, descriptions: ['3-channel', '7-channel'] },
    conflict: false,
    ...fields,
  };
}

export const DEFAULT_PORTS = {
  midi: {
    available: true,
    inputs: ['APC mini mk2 MIDI 1', 'Other Keys'],
    outputs: ['APC mini mk2 MIDI 1', 'Other Keys'],
  },
  osc: { available: true, addresses: [] },
};

/**
 * A scripted server for the M7 panels: the read routes of `/surfaces` and `/rdm`, command
 * handlers that edit the in-memory lists like the real server would, and every command recorded.
 * Scripted answers (`on`) win over the defaults.
 */
export class FakeM7 {
  readonly program = new FakeProgram();
  surfaces: SurfaceView[] = [];
  ports: unknown = structuredClone(DEFAULT_PORTS);
  /** `null` answers 404 (the server does not have the feature). */
  templates: unknown = BUILT_IN_TEMPLATES;
  lines: z.input<typeof rdmLineSchema>[] = [];
  devices = new Map<string, RdmDevice[]>();
  /** `GET /surfaces/pending`: devices waiting to be set up, and the dismissed ones. */
  pending: { consoles: Record<string, unknown>[]; ignored: { id: string; name: string }[] } = {
    consoles: [],
    ignored: [],
  };
  readonly calls: RecordedCall[] = [];
  readonly handlers = new Map<string, Handler>();

  on(name: string, handler: Handler): void {
    this.handlers.set(name, handler);
  }

  callsOf(name: string): RecordedCall[] {
    return this.calls.filter((call) => call.name === name);
  }

  surface(id: string): SurfaceView {
    const found = this.surfaces.find((surface) => surface.id === id);
    if (!found) throw new Error(`no surface ${id}`);
    return found;
  }

  private defaults(name: string, input: Record<string, unknown>): unknown {
    switch (name) {
      case 'surface.create': {
        const surface = makeSurface({ ...(input as Partial<SurfaceView>), bindings: [] });
        this.surfaces.push(surface);
        return structuredClone(surface);
      }
      case 'surface.update': {
        const surface = this.surface(input['surfaceId'] as string);
        if (typeof input['enabled'] === 'boolean') surface.enabled = input['enabled'];
        if (typeof input['name'] === 'string') surface.name = input['name'];
        return structuredClone(surface);
      }
      case 'surface.delete': {
        const id = input['surfaceId'] as string;
        this.surfaces = this.surfaces.filter((surface) => surface.id !== id);
        return { surfaceId: id, deleted: true, deletedBindings: 0 };
      }
      case 'binding.applyTemplate': {
        const surface = this.surface(input['surfaceId'] as string);
        const template = BUILT_IN_TEMPLATES.find((t) => t.id === input['templateId']);
        if (!template) throw BeaconError.notFound('no such template');
        const drafts: BindingDraft[] = expandTemplatePreset(template, {
          presetId: input['presetId'] as string | undefined,
          options: input['options'] as Record<string, number> | undefined,
          surfaceId: surface.id,
        });
        const created = drafts.map((draft) => ({ ...draft, id: newId<BindingId>() }));
        surface.bindings = input['replace'] ? created : [...surface.bindings, ...created];
        surface.templateId = template.id;
        return { surfaceId: surface.id, bindings: created };
      }
      case 'binding.update': {
        for (const surface of this.surfaces) {
          const binding = surface.bindings.find((b) => b.id === input['bindingId']);
          if (binding) {
            const { bindingId: _id, ...rest } = input;
            Object.assign(binding, rest);
            return structuredClone(binding);
          }
        }
        throw BeaconError.notFound('no such binding');
      }
      case 'binding.delete': {
        for (const surface of this.surfaces) {
          surface.bindings = surface.bindings.filter((b) => b.id !== input['bindingId']);
        }
        return { bindingId: input['bindingId'], deleted: true };
      }
      case 'surface.learn':
        return { surfaceId: input['surfaceId'], armed: true };
      case 'surface.cancelLearn':
        return { surfaceId: input['surfaceId'], armed: false, wasArmed: true };
      case 'rdm.discover':
        return {
          devices: structuredClone(this.devices.get(input['lineId'] as string) ?? []),
          added: [],
          lost: [],
        };
      default:
        return {};
    }
  }

  readonly client = (): BeaconClient => {
    const base = this.program.client() as unknown as Record<string, unknown> & {
      request: (
        method: string,
        path: string,
        options?: Record<string, unknown>,
      ) => Promise<unknown>;
    };
    const impl = {
      ...base,
      request: (method: string, path: string, options?: Record<string, unknown>) => {
        if (method === 'PUT' && path === '/surfaces/pending/ignore') {
          const body = options?.['body'] as { id: string; name: string; ignored: boolean };
          this.calls.push({ name: 'pending.ignore', input: body });
          const rest = this.pending.ignored.filter((entry) => entry.id !== body.id);
          this.pending.ignored = body.ignored ? [...rest, { id: body.id, name: body.name }] : rest;
          this.pending.consoles = this.pending.consoles.map((c) =>
            c['id'] === body.id ? { ...c, ignored: body.ignored } : c,
          );
          return Promise.resolve(structuredClone(this.pending));
        }
        if (method === 'GET') {
          if (path === '/surfaces') return Promise.resolve(structuredClone(this.surfaces));
          if (path === '/surfaces/pending') return Promise.resolve(structuredClone(this.pending));
          if (path === '/surfaces/ports') return Promise.resolve(structuredClone(this.ports));
          if (path === '/surfaces/templates') {
            return this.templates === null
              ? Promise.reject(BeaconError.notFound('no templates'))
              : Promise.resolve(structuredClone(this.templates));
          }
          if (path === '/rdm/lines') return Promise.resolve(structuredClone(this.lines));
          const devices = /^\/rdm\/lines\/([^/]+)\/devices$/.exec(path);
          if (devices) {
            return Promise.resolve(
              structuredClone(this.devices.get(decodeURIComponent(devices[1] ?? '')) ?? []),
            );
          }
        }
        return base.request(method, path, options);
      },
      command: (def: { name: string }, input: Record<string, unknown>) => {
        this.calls.push({ name: def.name, input });
        const handler = this.handlers.get(def.name);
        try {
          return Promise.resolve(handler ? handler(input) : this.defaults(def.name, input));
        } catch (error) {
          return Promise.reject(error instanceof Error ? error : new Error(String(error)));
        }
      },
    };
    return impl as unknown as BeaconClient;
  };
}

function Gate({ children }: { children: ReactElement }) {
  const auth = useAuth();
  return auth.state.status === 'authenticated' ? children : null;
}

/** Render `ui` as a signed-in Admin against a FakeM7. */
export function renderM7(
  ui: ReactElement,
  options: { fake: FakeM7; role?: Role },
): RenderResult & { queryClient: QueryClient; socket: FakeSocket } {
  const client = options.fake.client();
  const me = makeMe(options.role ?? 'admin', 'Admin');
  (client as unknown as { me: () => Promise<unknown> }).me = () => Promise.resolve(me);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
  const socket = new FakeSocket();
  const result = render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <AuthProvider client={client} createSocket={() => socket.asSocket()}>
          <Gate>{ui}</Gate>
        </AuthProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return Object.assign(result, { queryClient, socket });
}
