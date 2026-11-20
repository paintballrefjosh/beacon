import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { integrationsPanel } from '../src/panels/integrations/integrations-panel.js';
import { ProPresenterConnections } from '../src/panels/integrations/propresenter-connections.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { FakePP, makeConnection, renderPP } from './pp-helpers.js';

const props = {} as PanelProps;
const Integrations = integrationsPanel.component;

async function ready(view: ReturnType<typeof renderPP>) {
  await waitFor(() =>
    expect(view.socket.handlers.get('propresenter')?.size ?? 0).toBeGreaterThan(0),
  );
}

describe('Integrations panel', () => {
  it('is an Admin-level singleton and lists the ProPresenter section', async () => {
    expect(integrationsPanel.id).toBe('integrations');
    expect(integrationsPanel.permission).toBe('surfaces.configure');
    expect(integrationsPanel.singleton).toBe(true);
    const fake = new FakePP();
    renderPP(<Integrations {...props} />, { fake });
    const tab = await screen.findByRole('tab', { name: 'ProPresenter' });
    // Planning Center comes first for Admins (`integrations.manage`); pick ProPresenter.
    fireEvent.click(tab);
    expect(tab).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByText('No ProPresenter connections yet.')).toBeInTheDocument();
  });
});

describe('ProPresenter connections', () => {
  it('renders each connection state with its details', async () => {
    const fake = new FakePP();
    fake.connections = [
      makeConnection({ name: 'Sanctuary' }),
      makeConnection({
        name: 'Overflow',
        port: 50010,
        status: {
          state: 'connected',
          mode: 'poll',
          version: '7.9.0',
          lastEventAt: null,
        },
      }),
      makeConnection({
        name: 'Lobby',
        status: { state: 'error', error: 'connect ECONNREFUSED 10.0.0.9:50001', lastEventAt: null },
      }),
      makeConnection({ name: 'Booth', status: { state: 'connecting', lastEventAt: null } }),
      makeConnection({
        name: 'Spare',
        enabled: false,
        status: { state: 'disabled', lastEventAt: null },
      }),
    ];
    renderPP(<ProPresenterConnections />, { fake });

    const main = await screen.findByTestId('pp-connection-Sanctuary');
    expect(within(main).getByTestId('pp-state')).toHaveTextContent('Connected');
    expect(within(main).getByTestId('pp-mode')).toHaveTextContent('Live updates');
    expect(main).toHaveTextContent('192.168.1.20:50001');
    expect(main).toHaveTextContent('ProPresenter 7.16.0');
    expect(within(main).getByTestId('pp-now')).toHaveTextContent('Amazing Grace · slide 1');
    expect(within(main).getByTestId('pp-last-event')).toHaveTextContent(/^Last change /);

    const poll = screen.getByTestId('pp-connection-Overflow');
    expect(within(poll).getByTestId('pp-mode')).toHaveTextContent('Polling');
    expect(poll).toHaveTextContent('No presentation is active');
    expect(within(poll).getByTestId('pp-last-event')).toHaveTextContent('No slide changes yet');

    const lobby = screen.getByTestId('pp-connection-Lobby');
    expect(within(lobby).getByTestId('pp-state')).toHaveTextContent('Cannot connect');
    expect(within(lobby).getByTestId('pp-error')).toHaveTextContent('connect ECONNREFUSED');
    expect(
      within(screen.getByTestId('pp-connection-Booth')).getByTestId('pp-state'),
    ).toHaveTextContent('Connecting…');
    const spare = screen.getByTestId('pp-connection-Spare');
    expect(within(spare).getByTestId('pp-state')).toHaveTextContent('Turned off');
    expect(within(spare).getByLabelText('Spare is on')).not.toBeChecked();
  });

  it('follows live status events', async () => {
    const fake = new FakePP();
    const booth = makeConnection({
      name: 'Booth',
      status: { state: 'connecting', lastEventAt: null },
    });
    fake.connections = [booth];
    const view = renderPP(<ProPresenterConnections />, { fake });
    const item = await screen.findByTestId('pp-connection-Booth');
    await ready(view);
    act(() =>
      view.socket.emit('propresenter', {
        type: 'status',
        connectionId: booth.id,
        state: 'connected',
        mode: 'stream',
        version: '7.14.1',
        presentation: { uuid: 'u', name: 'How Great Is Our God' },
        slideIndex: 4,
        lastEventAt: '2026-11-20T10:05:00.000Z',
      }),
    );
    await waitFor(() =>
      expect(within(item).getByTestId('pp-state')).toHaveTextContent('Connected'),
    );
    expect(within(item).getByTestId('pp-now')).toHaveTextContent('How Great Is Our God · slide 5');
    expect(item).toHaveTextContent('ProPresenter 7.14.1');

    // Slide changes arrive as `slide` events and move the readout (and the last-change time).
    act(() =>
      view.socket.emit('propresenter', {
        type: 'slide',
        connectionId: booth.id,
        presentation: { uuid: 'u', name: 'How Great Is Our God' },
        slideIndex: 5,
      }),
    );
    await waitFor(() =>
      expect(within(item).getByTestId('pp-now')).toHaveTextContent(
        'How Great Is Our God · slide 6',
      ),
    );
  });

  it('validates the connection form before sending anything', async () => {
    const fake = new FakePP();
    renderPP(<ProPresenterConnections />, { fake });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Add connection' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Settings → Network');
    expect(dialog).toHaveTextContent('Enable Network');

    await user.click(within(dialog).getByRole('button', { name: 'Add connection' }));
    expect(await within(dialog).findAllByText('This is needed.')).toHaveLength(3);

    await user.type(within(dialog).getByLabelText('Name'), 'Sanctuary');
    await user.type(within(dialog).getByLabelText('Host'), 'http://10.0.0.5');
    await user.type(within(dialog).getByLabelText('Port'), '70000');
    expect(
      within(dialog).getByText(/without http:\/\/\.$/, { selector: '[role=alert]' }),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText('The port must be a number from 1 to 65535.'),
    ).toBeInTheDocument();

    await user.clear(within(dialog).getByLabelText('Host'));
    await user.type(within(dialog).getByLabelText('Host'), '10.0.0.5:50001');
    expect(within(dialog).getByText('Put the port in the Port field.')).toBeInTheDocument();
    expect(fake.callsOf('propresenter.create')).toHaveLength(0);
  });

  it('adds a connection, warning about fire-on-connect', async () => {
    const fake = new FakePP();
    renderPP(<ProPresenterConnections />, { fake });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Add connection' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), 'Sanctuary');
    await user.type(within(dialog).getByLabelText('Host'), '192.168.1.20');
    await user.type(within(dialog).getByLabelText('Port'), '50001');

    expect(within(dialog).queryByTestId('fire-on-connect-warning')).not.toBeInTheDocument();
    await user.click(
      within(dialog).getByLabelText('Run the rules for the slide showing when connecting'),
    );
    expect(within(dialog).getByTestId('fire-on-connect-warning')).toHaveTextContent(
      /jump cues in the middle of a service/,
    );
    await user.click(within(dialog).getByLabelText('Poll if live updates are unavailable'));

    await user.click(within(dialog).getByRole('button', { name: 'Add connection' }));
    await waitFor(() => expect(fake.callsOf('propresenter.create')).toHaveLength(1));
    expect(fake.callsOf('propresenter.create')[0]?.input).toEqual({
      name: 'Sanctuary',
      host: '192.168.1.20',
      port: 50001,
      enabled: true,
      pollFallback: false,
      fireOnConnect: true,
    });
    expect(await screen.findByTestId('pp-connection-Sanctuary')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('edits, toggles and deletes a connection', async () => {
    const fake = new FakePP();
    const main = makeConnection({ name: 'Sanctuary' });
    fake.connections = [main];
    renderPP(<ProPresenterConnections />, { fake });
    const user = userEvent.setup();

    await user.click(await screen.findByLabelText('Sanctuary is on'));
    await waitFor(() => expect(fake.callsOf('propresenter.update')).toHaveLength(1));
    expect(fake.callsOf('propresenter.update')[0]?.input).toEqual({
      connectionId: main.id,
      enabled: false,
    });

    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('Host')).toHaveValue('192.168.1.20');
    expect(within(dialog).getByLabelText('Port')).toHaveValue(50001);
    await user.clear(within(dialog).getByLabelText('Port'));
    await user.type(within(dialog).getByLabelText('Port'), '50002');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fake.callsOf('propresenter.update')).toHaveLength(2));
    expect(fake.callsOf('propresenter.update')[1]?.input).toMatchObject({
      connectionId: main.id,
      port: 50002,
      name: 'Sanctuary',
    });

    await user.click(await screen.findByRole('button', { name: 'Delete' }));
    const confirm = await screen.findByRole('dialog');
    expect(confirm).toHaveTextContent('Rules for it are kept');
    await user.click(within(confirm).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(fake.callsOf('propresenter.delete')).toHaveLength(1));
    expect(fake.callsOf('propresenter.delete')[0]?.input).toEqual({ connectionId: main.id });
    expect(await screen.findByText('No ProPresenter connections yet.')).toBeInTheDocument();
  });
});
