import type { BeaconClient, BeaconSocket } from '@beacon/client';
import { isNetworkError } from '@beacon/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { createQueryClient } from './api/query-client.js';
import { AuthProvider, useAuth } from './api/session.js';
import { errorMessage } from './lib/errors.js';
import { LoginScreen } from './screens/login-screen.js';
import { SetupScreen } from './screens/setup-screen.js';
import { Button } from './ui/button.js';
import { SplashScreen } from './ui/splash.js';
import { ToastProvider } from './ui/toast.js';
import type { LayoutStore } from './workspace/layout-store.js';
import { Workspace } from './workspace/workspace.js';
import styles from './screens/auth.module.css';

export interface AppProps {
  /** API client override (tests). */
  client?: BeaconClient;
  createSocket?: (client: BeaconClient) => BeaconSocket;
  layoutStore?: LayoutStore;
}

/** How often a server that does not answer is asked again. */
const SERVER_RETRY_MS = 2000;

/** The splash while the server is not there yet; the app comes up by itself once it answers. */
function WaitForServer({ retry }: { retry: () => Promise<void> }) {
  const { t } = useTranslation();
  useEffect(() => {
    const timer = window.setTimeout(() => void retry(), SERVER_RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [retry]);
  return <SplashScreen name={t('app.name')} message={t('splash.waiting')} />;
}

function Screens({ layoutStore }: { layoutStore: LayoutStore | undefined }) {
  const { t } = useTranslation();
  const auth = useAuth();
  const { state } = auth;
  switch (state.status) {
    case 'loading':
      return <SplashScreen name={t('app.name')} message={t('splash.starting')} />;
    case 'error':
      // A server that is not answering yet (it is starting, or restarting) is waited for.
      if (isNetworkError(state.error)) return <WaitForServer retry={() => auth.refresh()} />;
      return (
        <main className={styles.page}>
          <div className={styles.card} role="alert">
            <h1>{t('app.name')}</h1>
            <p>{errorMessage(t, state.error)}</p>
            <Button variant="primary" size="touch" onClick={() => void auth.refresh()}>
              {t('common.retry')}
            </Button>
          </div>
        </main>
      );
    case 'setup':
      return <SetupScreen />;
    case 'anonymous':
      return <LoginScreen />;
    case 'authenticated':
      return <Workspace {...(layoutStore ? { layoutStore } : {})} />;
  }
}

/** The whole app: providers plus the screen for the current sign-in state. */
export function App({ client, createSocket, layoutStore }: AppProps) {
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
          <Screens layoutStore={layoutStore} />
        </AuthProvider>
      </ToastProvider>
    </QueryClientProvider>
  );
}
