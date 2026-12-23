import { BeaconError } from '@beacon/core';
import { act, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { App } from '../src/app.js';
import { SplashScreen } from '../src/ui/splash.js';
import { FakeSocket, fakeClient, makeMe } from './helpers.js';

/** The error a client makes when the server does not answer (`isNetworkError`). */
const networkError = () =>
  new BeaconError('INTERNAL', 'Network error', { details: { network: true } });

describe('Splash screen', () => {
  it('shows the name and what is happening', () => {
    render(<SplashScreen name="Beacon" message="Starting Beacon…" />);
    expect(screen.getByTestId('splash')).toHaveTextContent('Beacon');
    expect(screen.getByRole('status')).toHaveTextContent('Starting Beacon…');
  });

  it('is shown while Beacon finds out who is signed in', async () => {
    let answer: (value: { needsSetup: boolean }) => void = () => undefined;
    const client = fakeClient({
      setupStatus: () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    });
    render(<App client={client} />);
    expect(screen.getByTestId('splash')).toHaveTextContent('Starting Beacon…');
    await act(async () => {
      answer({ needsSetup: true });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByTestId('splash')).toBeNull());
  });

  it('waits for a server that is not there yet, and comes up when it answers', async () => {
    let up = false;
    const client = fakeClient({
      setupStatus: () =>
        up ? Promise.resolve({ needsSetup: false }) : Promise.reject(networkError()),
      me: () => Promise.resolve(makeMe('admin')),
    });
    // Signed in, the app opens its live connection.
    const socket = new FakeSocket();
    render(<App client={client} createSocket={() => socket.asSocket()} />);
    expect(await screen.findByText('Waiting for the Beacon server…')).toBeVisible();
    up = true;
    await waitFor(() => expect(screen.queryByText('Waiting for the Beacon server…')).toBeNull(), {
      timeout: 5000,
    });
  });

  it('shows other errors with a Retry button, not the splash', async () => {
    const client = fakeClient({
      setupStatus: () => Promise.reject(new BeaconError('INTERNAL', 'Something broke')),
    });
    render(<App client={client} />);
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeVisible();
    expect(screen.queryByTestId('splash')).toBeNull();
  });
});
