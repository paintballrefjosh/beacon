import { BeaconClient } from '@beacon/client';
import type { BeaconSocket, ConnectionState, EventDataFor, LoginInput, Me } from '@beacon/client';
import { BeaconError } from '@beacon/core';
import type { Permission } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { ReactNode } from 'react';
import { actorCan } from '../lib/permissions.js';

export type AuthState =
  | { status: 'loading' }
  | { status: 'error'; error: unknown }
  | { status: 'setup' }
  | { status: 'anonymous'; notice?: 'sessionExpired' | 'loggedOut' }
  | {
      status: 'authenticated';
      me: Me;
      /** Just signed in with a PIN shorter than Admins now need: that length. */
      shortPin?: number;
    };

export interface AuthApi {
  state: AuthState;
  client: BeaconClient;
  /** The live WebSocket while signed in. */
  socket: BeaconSocket | null;
  login(input: LoginInput): Promise<void>;
  setup(input: LoginInput): Promise<void>;
  logout(): Promise<void>;
  /** Re-run the first-run / session check (after "retry" or finishing setup elsewhere). */
  refresh(): Promise<void>;
  /**
   * Re-read `/auth/me` without leaving the workspace: an Admin changed this user's role,
   * permissions or layout lock, and the UI follows at once. A failure keeps the current state.
   */
  refreshMe: () => Promise<void>;
}

const AuthContext = createContext<AuthApi | null>(null);

export interface AuthProviderProps {
  /** The API client; defaults to one for the page's own origin. */
  client?: BeaconClient;
  /** Create the socket for a signed-in session (tests inject a fake). */
  createSocket?: (client: BeaconClient) => BeaconSocket;
  children: ReactNode;
}

/**
 * Owns the sign-in state machine: first-run check, session probe, login/logout and the
 * WebSocket that lives exactly as long as the session. A WebSocket close with code 4401 drops
 * the user back to the login screen.
 */
export function AuthProvider({ client: provided, createSocket, children }: AuthProviderProps) {
  const queryClient = useQueryClient();
  const client = useMemo(() => provided ?? new BeaconClient(), [provided]);
  const [state, setState] = useState<AuthState>({ status: 'loading' });
  const [socket, setSocket] = useState<BeaconSocket | null>(null);
  const createSocketRef = useRef(createSocket);
  createSocketRef.current = createSocket;

  const refresh = useCallback(async () => {
    setState({ status: 'loading' });
    try {
      const { needsSetup } = await client.setupStatus();
      if (needsSetup) {
        setState({ status: 'setup' });
        return;
      }
      try {
        setState({ status: 'authenticated', me: await client.me() });
      } catch (error) {
        if (BeaconError.is(error) && error.code === 'UNAUTHORIZED') {
          setState({ status: 'anonymous' });
        } else throw error;
      }
    } catch (error) {
      setState({ status: 'error', error });
    }
  }, [client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const refreshMe = useCallback(async () => {
    try {
      const me = await client.me();
      setState((current) =>
        current.status === 'authenticated' ? { status: 'authenticated', me } : current,
      );
    } catch {
      // The socket reports a dead session (4401); anything else is retried by the next change.
    }
  }, [client]);

  const authenticated = state.status === 'authenticated';
  useEffect(() => {
    if (!authenticated) return;
    const next = createSocketRef.current?.(client) ?? client.createSocket();
    const offUnauthorized = next.on('unauthorized', () => {
      queryClient.clear();
      setState({ status: 'anonymous', notice: 'sessionExpired' });
    });
    next.connect();
    setSocket(next);
    return () => {
      offUnauthorized();
      next.close();
      setSocket(null);
    };
  }, [authenticated, client, queryClient]);

  const login = useCallback(
    async (input: LoginInput) => {
      let shortPin: number | undefined;
      await client.login(input, { onShortPin: (min) => (shortPin = min) });
      const me = await client.me();
      setState({ status: 'authenticated', me, ...(shortPin ? { shortPin } : {}) });
    },
    [client],
  );

  const setup = useCallback(
    async (input: LoginInput) => {
      await client.setup(input);
      setState({ status: 'authenticated', me: await client.me() });
    },
    [client],
  );

  const logout = useCallback(async () => {
    try {
      await client.logout();
    } finally {
      queryClient.clear();
      setState({ status: 'anonymous', notice: 'loggedOut' });
    }
  }, [client, queryClient]);

  const value = useMemo<AuthApi>(
    () => ({ state, client, socket, login, setup, logout, refresh, refreshMe }),
    [state, client, socket, login, setup, logout, refresh, refreshMe],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthApi {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used inside <AuthProvider>');
  return value;
}

/** The API client (also valid while signed out, for the login and setup calls). */
export function useClient(): BeaconClient {
  return useAuth().client;
}

/** The signed-in identity. Only call under the authenticated workspace. */
export function useMe(): Me {
  const { state } = useAuth();
  if (state.status !== 'authenticated') throw new Error('useMe needs a signed-in session');
  return state.me;
}

/** Does the signed-in actor hold the permission? (`null` always passes.) */
export function useCan(): (permission: Permission | null) => boolean {
  const { state } = useAuth();
  const actor = state.status === 'authenticated' ? state.me.actor : null;
  return useCallback((permission) => (actor ? actorCan(actor, permission) : false), [actor]);
}

const CLOSED_STORE = {
  subscribe: () => () => undefined,
  get: (): ConnectionState => 'closed',
};

/** Live WebSocket connection state. */
export function useConnectionState(): ConnectionState {
  const { socket } = useAuth();
  return useSyncExternalStore(socket ? socket.subscribeState : CLOSED_STORE.subscribe, () =>
    socket ? socket.state : CLOSED_STORE.get(),
  );
}

/**
 * Subscribe to a WebSocket topic while mounted (and while `enabled`). The handler may change on
 * every render; the subscription is only re-made when the topic changes.
 */
export function useTopic<T extends string>(
  topic: T | null,
  handler: (data: EventDataFor<T>) => void,
): void {
  const { socket } = useAuth();
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  useEffect(() => {
    if (!socket || !topic) return;
    return socket.subscribe(topic, (data) => handlerRef.current(data));
  }, [socket, topic]);
}

/**
 * Has an administrator locked this user's layout? The session (`/auth/me`) may carry
 * `layoutLocked: true` (on the response, the user or the actor); a missing flag means
 * unlocked. When locked the workspace hides panel close, drag, Add panel and the layout menus.
 */
export function readLayoutLocked(me: unknown): boolean {
  const flag = (value: unknown): boolean =>
    typeof value === 'object' &&
    value !== null &&
    (value as { layoutLocked?: unknown }).layoutLocked === true;
  if (typeof me !== 'object' || me === null) return false;
  const record = me as { user?: unknown; actor?: unknown };
  return flag(me) || flag(record.user) || flag(record.actor);
}

export function useLayoutLocked(): boolean {
  const { state } = useAuth();
  return state.status === 'authenticated' ? readLayoutLocked(state.me) : false;
}
