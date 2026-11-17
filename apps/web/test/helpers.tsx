import type { BeaconClient, BeaconSocket, ConnectionState, Me } from '@beacon/client';
import { DEFAULT_ROLE_PERMISSIONS } from '@beacon/core';
import type { Role } from '@beacon/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { RenderResult } from '@testing-library/react';
import type { ReactElement } from 'react';
import { AuthProvider } from '../src/api/session.js';
import { ToastProvider } from '../src/ui/toast.js';

export function makeMe(role: Role, name = `${role}-user`): Me {
  return {
    actor: {
      kind: 'user',
      id: `user-${role}`,
      displayName: name,
      role,
      permissions: [...DEFAULT_ROLE_PERMISSIONS[role]],
      via: 'ui',
    },
    user: {
      id: `user-${role}` as never,
      name,
      role,
      disabled: false,
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    token: null,
  };
}

/** A scripted socket: tests push events with `emit` and watch `subscriptions`. */
export class FakeSocket {
  state: ConnectionState = 'open';
  readonly handlers = new Map<string, Set<(data: unknown) => void>>();
  readonly stateListeners = new Set<(state: ConnectionState) => void>();
  readonly unauthorized = new Set<() => void>();
  closed = false;

  connect(): void {
    this.state = 'open';
  }
  close(): void {
    this.closed = true;
    this.state = 'closed';
  }
  subscribeState = (listener: () => void): (() => void) => {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  };
  onState(listener: (state: ConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }
  on(event: string, listener: () => void): () => void {
    if (event === 'unauthorized') this.unauthorized.add(listener);
    return () => this.unauthorized.delete(listener);
  }
  subscribe(topic: string, handler: (data: unknown) => void): () => void {
    const set = this.handlers.get(topic) ?? new Set();
    set.add(handler);
    this.handlers.set(topic, set);
    return () => set.delete(handler);
  }
  emit(topic: string, data: unknown): void {
    for (const handler of this.handlers.get(topic) ?? []) handler(data);
  }
  setState(state: ConnectionState): void {
    this.state = state;
    for (const listener of [...this.stateListeners]) listener(state);
  }
  asSocket(): BeaconSocket {
    return this as unknown as BeaconSocket;
  }
}

export function fakeClient(overrides: Partial<Record<keyof BeaconClient, unknown>> = {}) {
  const client = {
    setupStatus: () => Promise.resolve({ needsSetup: false }),
    me: () => Promise.reject(new Error('not signed in')),
    login: () => Promise.resolve(),
    setup: () => Promise.resolve(),
    logout: () => Promise.resolve(),
    ...overrides,
  };
  return client as unknown as BeaconClient;
}

export function renderWithProviders(
  ui: ReactElement,
  options: { client: BeaconClient; socket?: FakeSocket },
): RenderResult {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const socket = options.socket;
  return render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <AuthProvider
          client={options.client}
          {...(socket ? { createSocket: () => socket.asSocket() } : {})}
        >
          {ui}
        </AuthProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}
