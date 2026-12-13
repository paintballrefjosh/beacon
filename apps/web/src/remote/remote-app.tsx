import type { BeaconClient, BeaconSocket } from '@beacon/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { createQueryClient } from '../api/query-client.js';
import { AuthProvider, useAuth } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { LoginScreen } from '../screens/login-screen.js';
import { Button } from '../ui/button.js';
import { ToastProvider } from '../ui/toast.js';
import { installRemoteMeta } from './remote-meta.js';
import { RemoteShell } from './remote-shell.js';
import { RemoteBoundary } from './remote-boundary.js';
import auth from '../screens/auth.module.css';

export interface RemoteAppProps {
  client?: BeaconClient;
  createSocket?: (client: BeaconClient) => BeaconSocket;
}

function RemoteScreens() {
  const { t } = useTranslation();
  const session = useAuth();
  const { state } = session;
  switch (state.status) {
    case 'loading':
      return (
        <main className={auth.page}>
          <p role="status">{t('common.loading')}</p>
        </main>
      );
    case 'error':
      return (
        <main className={auth.page}>
          <div className={auth.card} role="alert">
            <h1>{t('app.name')}</h1>
            <p>{errorMessage(t, state.error)}</p>
            <Button variant="primary" size="touch" onClick={() => void session.refresh()}>
              {t('common.retry')}
            </Button>
          </div>
        </main>
      );
    case 'setup':
      return (
        <main className={auth.page}>
          <div className={auth.card}>
            <h1>{t('app.name')}</h1>
            <p>{t('remote.needsSetup')}</p>
          </div>
        </main>
      );
    case 'anonymous':
      return <LoginScreen />;
    case 'authenticated':
      return <RemoteShell />;
  }
}

/**
 * The phone/tablet remote (`/remote`): the same login and API as the workspace, none of the
 * docking. It is loaded on demand, so the desktop bundle does not carry it.
 */
export function RemoteApp({ client, createSocket }: RemoteAppProps) {
  const { t } = useTranslation();
  useEffect(() => installRemoteMeta(), []);
  const queryClient = useMemo(
    () =>
      createQueryClient({
        queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 5_000 },
        mutations: { retry: false },
      }),
    [],
  );
  return (
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <AuthProvider {...(client ? { client } : {})} {...(createSocket ? { createSocket } : {})}>
          <RemoteBoundary message={t('remote.crashed')} retry={t('common.retry')}>
            <RemoteScreens />
          </RemoteBoundary>
        </AuthProvider>
      </ToastProvider>
    </QueryClientProvider>
  );
}
