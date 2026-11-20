import type { BeaconClient } from '@beacon/client';
import { BeaconError, newId } from '@beacon/core';
import type {
  ProPresenterConnectionId,
  ProPresenterConnectionView,
  ProPresenterPresentationView,
  ProPresenterTrigger,
  ProPresenterTriggerId,
} from '@beacon/core';
import type { RenderResult } from '@testing-library/react';
import type { QueryClient } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { FakeM7, renderM7 } from './m7-helpers.js';
import type { FakeSocket } from './helpers.js';

type Handler = (input: Record<string, unknown>) => unknown;

export function makeConnection(
  fields: Partial<ProPresenterConnectionView> = {},
): ProPresenterConnectionView {
  return {
    id: newId<ProPresenterConnectionId>(),
    name: 'Main',
    host: '192.168.1.20',
    port: 50001,
    enabled: true,
    pollFallback: true,
    fireOnConnect: false,
    status: {
      state: 'connected',
      mode: 'stream',
      version: '7.16.0',
      presentation: { uuid: 'uuid-amazing', name: 'Amazing Grace' },
      slideIndex: 0,
      lastEventAt: '2026-11-20T10:00:00.000Z',
    },
    ...fields,
  };
}

export function makeTrigger(fields: Partial<ProPresenterTrigger> = {}): ProPresenterTrigger {
  return {
    id: newId<ProPresenterTriggerId>(),
    match: { event: 'slide', presentation: { nameEquals: 'Amazing Grace' } },
    action: { kind: 'goCueByIndex', cuelistNumber: 1, offset: 1 },
    enabled: true,
    order: 0,
    ...fields,
  };
}

export const AMAZING_SLIDES: ProPresenterPresentationView = {
  presentation: { uuid: 'uuid-amazing', name: 'Amazing Grace' },
  slideIndex: 0,
  slides: [
    { index: 0, label: 'V1a', group: 'Verse 1', text: 'Amazing grace how sweet the sound' },
    { index: 1, label: 'V1b', group: 'Verse 1', text: 'That saved a wretch like me' },
    { index: 2, label: 'C1', group: 'Chorus', text: 'My chains are gone' },
  ],
};

/**
 * A scripted server for the ProPresenter UI: the `/integrations/propresenter` routes, command
 * handlers that edit the in-memory lists like the server does (every command is recorded), and
 * the programming data (cuelists) of the FakeM7 it wraps.
 */
export class FakePP {
  readonly m7 = new FakeM7();
  connections: ProPresenterConnectionView[] = [];
  triggers: ProPresenterTrigger[] = [];
  /** `GET /integrations/propresenter/{id}/presentation`; an Error answers like the server (409). */
  presentations = new Map<string, ProPresenterPresentationView | Error>();

  constructor() {
    for (const name of [
      'propresenter.create',
      'propresenter.update',
      'propresenter.delete',
      'propresenterTrigger.create',
      'propresenterTrigger.update',
      'propresenterTrigger.delete',
      'propresenterTrigger.reorder',
    ]) {
      this.m7.on(name, (input) => this.handle(name, input));
    }
  }

  get calls() {
    return this.m7.calls;
  }

  callsOf(name: string) {
    return this.m7.callsOf(name);
  }

  on(name: string, handler: Handler): void {
    this.m7.on(name, handler);
  }

  private handle(name: string, input: Record<string, unknown>): unknown {
    switch (name) {
      case 'propresenter.create': {
        const connection = makeConnection({
          ...(input as Partial<ProPresenterConnectionView>),
          status: { state: 'connecting', lastEventAt: null },
        });
        this.connections.push(connection);
        return structuredClone(connection);
      }
      case 'propresenter.update': {
        const connection = this.connections.find((c) => c.id === input['connectionId']);
        if (!connection) throw BeaconError.notFound('no such connection');
        const { connectionId: _id, ...rest } = input;
        Object.assign(connection, rest);
        return structuredClone(connection);
      }
      case 'propresenter.delete':
        this.connections = this.connections.filter((c) => c.id !== input['connectionId']);
        return { connectionId: input['connectionId'], deleted: true };
      case 'propresenterTrigger.create': {
        const trigger = makeTrigger({
          ...(input as Partial<ProPresenterTrigger>),
          enabled: input['enabled'] !== false,
          order: this.triggers.length,
        });
        this.triggers.push(trigger);
        return structuredClone(trigger);
      }
      case 'propresenterTrigger.update': {
        const trigger = this.triggers.find((t) => t.id === input['triggerId']);
        if (!trigger) throw BeaconError.notFound('no such trigger');
        const { triggerId: _id, ...rest } = input;
        const target = trigger as unknown as Record<string, unknown>;
        for (const [key, value] of Object.entries(rest)) {
          if (value === null) delete target[key];
          else target[key] = value;
        }
        return structuredClone(trigger);
      }
      case 'propresenterTrigger.delete':
        this.triggers = this.triggers.filter((t) => t.id !== input['triggerId']);
        return { triggerId: input['triggerId'], deleted: true };
      case 'propresenterTrigger.reorder': {
        const ids = input['triggerIds'] as string[];
        this.triggers = ids.map((id, order) => {
          const trigger = this.triggers.find((t) => t.id === id);
          if (!trigger) throw BeaconError.notFound('no such trigger');
          return { ...trigger, order };
        });
        return structuredClone(this.triggers);
      }
      default:
        return {};
    }
  }

  readonly client = (): BeaconClient => {
    const base = this.m7.client() as unknown as {
      request: (
        method: string,
        path: string,
        options?: Record<string, unknown>,
      ) => Promise<unknown>;
    };
    const baseRequest = base.request.bind(base);
    base.request = (method, path, options) => {
      if (method === 'GET' && path === '/integrations/propresenter') {
        return Promise.resolve(structuredClone(this.connections));
      }
      if (method === 'GET' && path === '/integrations/propresenter/triggers') {
        return Promise.resolve(structuredClone(this.triggers));
      }
      const presentation = /^\/integrations\/propresenter\/([^/]+)\/presentation$/.exec(path);
      if (method === 'GET' && presentation) {
        const found = this.presentations.get(presentation[1] ?? '');
        if (found instanceof Error) return Promise.reject(found);
        if (!found) return Promise.reject(BeaconError.conflict('not connected'));
        return Promise.resolve(structuredClone(found));
      }
      return baseRequest(method, path, options);
    };
    return base as unknown as BeaconClient;
  };
}

/** Render `ui` as a signed-in Admin against a FakePP; `socket` is the live WebSocket. */
export function renderPP(
  ui: ReactElement,
  options: { fake: FakePP },
): RenderResult & { queryClient: QueryClient; socket: FakeSocket } {
  // renderM7 builds its client from the FakeM7; hand it one that also answers the new routes.
  const wrapped = Object.create(options.fake.m7) as FakeM7;
  (wrapped as unknown as { client: () => BeaconClient }).client = options.fake.client;
  return renderM7(ui, { fake: wrapped });
}
