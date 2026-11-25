import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentType } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { surfacesPanel } from '../src/panels/surfaces.js';
import { surfaceSetupRequest } from '../src/state/surface-setup.js';
import { PendingConsolesButton } from '../src/workspace/pending-consoles-button.js';
import { FakeM7, renderM7 } from './m7-helpers.js';

const Surfaces = surfacesPanel.component as unknown as ComponentType;

const apc = {
  id: 'apc mini mk2 midi 1',
  name: 'APC mini mk2 MIDI 1',
  inputName: 'APC mini mk2 MIDI 1',
  outputName: 'APC mini mk2 MIDI 1',
  templateId: 'akai-apc-mini-mk2',
  templateName: 'Akai APC mini mk2',
  ignored: false,
};
const unknown = {
  id: 'mystery box',
  name: 'Mystery Box',
  inputName: 'Mystery Box',
  ignored: false,
};

function withPending(consoles: Record<string, unknown>[] = [apc], ignored = []) {
  const fake = new FakeM7();
  fake.pending = { consoles, ignored };
  return fake;
}

afterEach(() => {
  surfaceSetupRequest.take();
});

describe('the alert for consoles waiting to be set up', () => {
  it('shows a bell with a count, and a list with Set up and Dismiss for each device', async () => {
    const user = userEvent.setup();
    renderM7(<PendingConsolesButton onSetUp={() => undefined} />, {
      fake: withPending([apc, unknown]),
    });
    const bell = await screen.findByRole('button', { name: '2 consoles waiting to be set up' });
    expect(bell).toHaveTextContent('2');
    await user.click(bell);
    const list = await screen.findByRole('dialog', { name: 'Plugged in, not set up' });
    expect(within(list).getByText('APC mini mk2 MIDI 1 — not set up')).toBeInTheDocument();
    expect(within(list).getByText('Looks like Akai APC mini mk2.')).toBeInTheDocument();
    expect(within(list).getByText('Mystery Box — not set up')).toBeInTheDocument();
    expect(within(list).getAllByRole('button', { name: /^Set up / })).toHaveLength(2);
    // Escape closes it.
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('Set up goes to the Consoles page with the device and its template ready for the dialog', async () => {
    const user = userEvent.setup();
    const onSetUp = vi.fn();
    renderM7(<PendingConsolesButton onSetUp={onSetUp} />, { fake: withPending() });
    await user.click(await screen.findByRole('button', { name: '1 console waiting to be set up' }));
    await user.click(screen.getByRole('button', { name: 'Set up APC mini mk2 MIDI 1' }));
    expect(onSetUp).toHaveBeenCalledTimes(1);
    expect(surfaceSetupRequest.take()).toEqual({
      name: 'Akai APC mini mk2',
      inputName: 'APC mini mk2 MIDI 1',
      outputName: 'APC mini mk2 MIDI 1',
      templateId: 'akai-apc-mini-mk2',
    });
  });

  it('Dismiss ignores the device and the bell goes when none is left', async () => {
    const user = userEvent.setup();
    const fake = withPending();
    renderM7(<PendingConsolesButton onSetUp={() => undefined} />, { fake });
    await user.click(await screen.findByRole('button', { name: '1 console waiting to be set up' }));
    await user.click(screen.getByRole('button', { name: 'Dismiss APC mini mk2 MIDI 1' }));
    await waitFor(() => expect(screen.queryByTestId('pending-consoles')).toBeNull());
    expect(fake.callsOf('pending.ignore')[0]?.input).toEqual({
      id: apc.id,
      name: apc.name,
      ignored: true,
    });
  });

  it('shows nothing when no device waits, and nothing at all to people who cannot configure', async () => {
    const { unmount } = renderM7(<PendingConsolesButton onSetUp={() => undefined} />, {
      fake: withPending([]),
    });
    await screen.findByTestId('pending-consoles', {}, { timeout: 200 }).catch(() => undefined);
    expect(screen.queryByTestId('pending-consoles')).toBeNull();
    unmount();
    const fake = withPending();
    renderM7(<PendingConsolesButton onSetUp={() => undefined} />, { fake, role: 'operator' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.queryByTestId('pending-consoles')).toBeNull();
  });

  it('follows the server: a device plugged in later appears with a brief toast, no polling', async () => {
    const fake = withPending([]);
    const view = renderM7(<PendingConsolesButton onSetUp={() => undefined} />, { fake });
    await waitFor(() => expect(view.socket.handlers.get('surfaces')?.size ?? 0).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 20));
    act(() => view.socket.emit('surfaces', { type: 'pending', consoles: [apc], ignored: [] }));
    expect(
      await screen.findByRole('button', { name: '1 console waiting to be set up' }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText('APC mini mk2 MIDI 1 is plugged in but not set up yet.'),
    ).toBeInTheDocument();
    // Unplugged again: the bell goes.
    act(() => view.socket.emit('surfaces', { type: 'pending', consoles: [], ignored: [] }));
    await waitFor(() => expect(screen.queryByTestId('pending-consoles')).toBeNull());
  });

  it('does not toast for a device that was already there when the page opened', async () => {
    renderM7(<PendingConsolesButton onSetUp={() => undefined} />, { fake: withPending() });
    await screen.findByTestId('pending-consoles');
    expect(screen.queryByText(/is plugged in but not set up yet/)).toBeNull();
  });
});

describe('the Consoles page', () => {
  it('opens the add-surface dialog prefilled with the device from the alert', async () => {
    const fake = withPending();
    renderM7(<Surfaces />, { fake });
    await screen.findByText(/No control surfaces yet/);
    act(() =>
      surfaceSetupRequest.request({
        name: 'Akai APC mini mk2',
        inputName: 'APC mini mk2 MIDI 1',
        outputName: 'APC mini mk2 MIDI 1',
        templateId: 'akai-apc-mini-mk2',
      }),
    );
    expect(await screen.findByLabelText('MIDI input port')).toHaveValue('APC mini mk2 MIDI 1');
    expect(screen.getByLabelText('MIDI output port')).toHaveValue('APC mini mk2 MIDI 1');
    expect(screen.getByLabelText('Device template')).toHaveValue('akai-apc-mini-mk2');
    expect(screen.getByLabelText('Name')).toHaveValue('Akai APC mini mk2');
  });

  it('lists ignored devices and takes a dismissal back', async () => {
    const user = userEvent.setup();
    const fake = withPending([], [{ id: 'mystery box', name: 'Mystery Box' }] as never);
    renderM7(<Surfaces />, { fake });
    const section = await screen.findByTestId('ignored-devices');
    expect(within(section).getByText('Mystery Box')).toBeInTheDocument();
    expect(within(section).getByText('not plugged in')).toBeInTheDocument();
    await user.click(within(section).getByRole('button', { name: 'Stop ignoring Mystery Box' }));
    await waitFor(() => expect(screen.queryByTestId('ignored-devices')).toBeNull());
    expect(fake.callsOf('pending.ignore')[0]?.input).toMatchObject({
      id: 'mystery box',
      ignored: false,
    });
  });
});
