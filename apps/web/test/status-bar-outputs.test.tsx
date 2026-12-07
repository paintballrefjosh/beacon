import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { PanelOpenerContext } from '../src/panels/open-panel.js';
import { StatusBar } from '../src/workspace/status-bar.js';
import { FakeProgram, renderProgram } from './program-helpers.js';

const stats = (extra: Record<string, unknown>) => ({
  at: '2026-11-26T09:00:00.000Z',
  engine: 'real',
  running: true,
  frameRateHz: 44,
  p99JitterMs: 0.4,
  outputs: 2,
  sendErrors: 0,
  ...extra,
});

const BOTH = {
  outputArtnetCount: 1,
  outputArtnetState: 'sending',
  outputArtnetFps: 44,
  outputArtnetPps: 88,
  outputArtnetError: null,
  outputSacnCount: 1,
  outputSacnState: 'error',
  outputSacnFps: null,
  outputSacnPps: null,
  outputSacnError: 'ENETUNREACH',
};

async function renderBar(role: 'admin' | 'programmer' | 'operator', layoutLocked = false) {
  const opened = vi.fn();
  const view = renderProgram(
    <PanelOpenerContext.Provider value={opened}>
      <StatusBar />
    </PanelOpenerContext.Provider>,
    { program: new FakeProgram(), role, layoutLocked },
  );
  await screen.findByText('Connected');
  // Under load the bar may subscribe after the first render: an event sent before that is lost.
  await waitFor(() =>
    expect(view.socket.handlers.get('engine.stats')?.size ?? 0).toBeGreaterThan(0),
  );
  return { view, opened };
}

describe('Status bar outputs', () => {
  it('shows each configured output with its rate, or why it is not sending', async () => {
    const { view } = await renderBar('admin');
    act(() => view.socket.emit('engine.stats', stats(BOTH)));
    const group = await screen.findByRole('group', { name: 'Outputs' });
    const artnet = within(group).getByTestId('output-artnet');
    expect(artnet).toHaveAttribute('data-state', 'sending');
    expect(artnet).toHaveTextContent('Art-Net');
    expect(artnet).toHaveTextContent('44 fps');
    expect(artnet).toHaveAccessibleName(
      'Art-Net: sending, 44 frames per second, 88 packets per second.',
    );
    const sacn = within(group).getByTestId('output-sacn');
    expect(sacn).toHaveAttribute('data-state', 'error');
    // Color is never the only signal: an error says so, and the tooltip says what failed.
    expect(sacn).toHaveTextContent('Error');
    expect(sacn).toHaveAttribute('title', expect.stringContaining('ENETUNREACH'));
    // Only what is configured is shown, in the order USB, Art-Net, sACN.
    expect(within(group).queryByTestId('output-usb')).toBeNull();
    expect(
      within(group)
        .getAllByTestId(/^output-/)
        .map((el) => el.dataset['testid']),
    ).toEqual(['output-artnet', 'output-sacn']);
  });

  it('says idle in words, and shows USB without a rate', async () => {
    const { view } = await renderBar('admin');
    act(() =>
      view.socket.emit(
        'engine.stats',
        stats({
          outputUsbCount: 1,
          outputUsbState: 'sending',
          outputUsbFps: null,
          outputUsbPps: null,
          outputUsbError: null,
          outputSacnCount: 1,
          outputSacnState: 'idle',
        }),
      ),
    );
    const usb = await screen.findByTestId('output-usb');
    expect(usb).toHaveTextContent('USB DMX');
    expect(usb).toHaveTextContent('Sending');
    expect(screen.getByTestId('output-sacn')).toHaveTextContent('Idle');
  });

  it('falls back to the single output health when the server reports no per-output status', async () => {
    const { view } = await renderBar('admin');
    act(() => view.socket.emit('engine.stats', stats({})));
    await waitFor(() => expect(screen.getByText(/Output running/)).toBeInTheDocument());
    expect(screen.queryByTestId('output-status')).toBeNull();
  });

  it('is a button that opens the Output Monitor for a user without output rights', async () => {
    const user = userEvent.setup();
    const { view, opened } = await renderBar('programmer');
    act(() => view.socket.emit('engine.stats', stats(BOTH)));
    const artnet = await screen.findByRole('button', { name: /Art-Net: sending/ });
    expect(artnet).toHaveAttribute('title', expect.stringContaining('open the output monitor'));
    await user.click(artnet);
    expect(opened).toHaveBeenCalledWith('outputMonitor');
  });

  it('is a plain readout, not a control, when the layout is locked', async () => {
    const { view } = await renderBar('operator', true);
    act(() => view.socket.emit('engine.stats', stats(BOTH)));
    const artnet = await screen.findByTestId('output-artnet');
    expect(artnet.tagName).toBe('SPAN');
    expect(screen.queryByRole('button', { name: /Art-Net/ })).toBeNull();
  });
});
