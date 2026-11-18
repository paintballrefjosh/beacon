import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  TOKEN_PLACEHOLDER,
  mcpUrl,
  remoteCommand,
  remoteConfig,
  stdioConfig,
} from '../src/lib/mcp-config.js';
import { adminTokensPanel } from '../src/panels/admin-tokens.js';
import { ConnectAiDialog } from '../src/panels/connect-ai-dialog.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { FakeProgram, renderProgram } from './program-helpers.js';

const ORIGIN = 'http://beacon.local:8080';
const SECRET = 'bcn_live_s3cr3t_value';

describe('MCP config snippets', () => {
  it('builds the endpoint and both client configs with a placeholder token', () => {
    expect(mcpUrl(`${ORIGIN}/`)).toBe('http://beacon.local:8080/mcp');
    const remote = JSON.parse(remoteConfig(ORIGIN)) as {
      mcpServers: { beacon: { type: string; url: string; headers: Record<string, string> } };
    };
    expect(remote.mcpServers.beacon).toEqual({
      type: 'http',
      url: 'http://beacon.local:8080/mcp',
      headers: { Authorization: `Bearer ${TOKEN_PLACEHOLDER}` },
    });
    const stdio = JSON.parse(stdioConfig(ORIGIN)) as {
      mcpServers: { beacon: { command: string; args: string[] } };
    };
    expect(stdio.mcpServers.beacon).toEqual({
      command: 'npx',
      args: ['@beacon/mcp', '--url', ORIGIN, '--token', TOKEN_PLACEHOLDER],
    });
    expect(remoteCommand(ORIGIN)).toBe(
      `claude mcp add --transport http beacon ${ORIGIN}/mcp --header "Authorization: Bearer ${TOKEN_PLACEHOLDER}"`,
    );
  });

  it('puts a given token in every form', () => {
    expect(remoteConfig(ORIGIN, SECRET)).toContain(`Bearer ${SECRET}`);
    expect(stdioConfig(ORIGIN, SECRET)).toContain(SECRET);
    expect(remoteCommand(ORIGIN, SECRET)).toContain(SECRET);
  });
});

function setup(settings: Record<string, unknown> = { 'mcp.enabled': true }) {
  const program = new FakeProgram();
  program.adminSettings = settings;
  program.on('token.create', (input) => ({
    token: {
      id: 'tok-1',
      name: input['name'],
      role: input['role'],
      createdAt: '2026-03-01T10:00:00.000Z',
    },
    secret: SECRET,
  }));
  return program;
}

const dialog = () => screen.findByRole('dialog', { name: 'Connect an AI assistant' });

describe('Connect an AI assistant dialog', () => {
  it('explains MCP in plain words and shows the address and both configs with placeholders', async () => {
    renderProgram(<ConnectAiDialog open onOpenChange={() => undefined} origin={ORIGIN} />, {
      program: setup(),
    });
    const box = await dialog();
    expect(box).toHaveTextContent(/MCP \(Model Context Protocol\)/);
    expect(box).toHaveTextContent('Programmer (recommended)');

    expect(within(box).getByLabelText("Beacon's MCP address")).toHaveTextContent(
      'http://beacon.local:8080/mcp',
    );
    const remote = within(box).getByLabelText('For AI apps that connect to a web address');
    expect(remote).toHaveTextContent('"url": "http://beacon.local:8080/mcp"');
    expect(remote).toHaveTextContent(`"Authorization": "Bearer ${TOKEN_PLACEHOLDER}"`);
    const stdio = within(box).getByLabelText('For AI apps that only start local programs');
    expect(stdio).toHaveTextContent('"command": "npx"');
    expect(stdio).toHaveTextContent('@beacon/mcp');
    expect(stdio).toHaveTextContent('--url');
    expect(stdio).toHaveTextContent(ORIGIN);
    expect(stdio).toHaveTextContent(TOKEN_PLACEHOLDER);

    // The safety notes are there, and no secret exists yet.
    expect(box).toHaveTextContent(/works "blind"/);
    expect(box).toHaveTextContent(/wait for your approval/);
    expect(box).toHaveTextContent(/Show Lock stops AI changes/);
    expect(screen.queryByTestId('connect-secret')).toBeNull();
    expect(box).not.toHaveTextContent(SECRET);
  });

  it('creates a token (Programmer by default) and fills its secret into the snippets', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<ConnectAiDialog open onOpenChange={() => undefined} origin={ORIGIN} />, {
      program,
    });
    const box = await dialog();
    await user.click(within(box).getByRole('button', { name: 'Create token' }));
    await waitFor(() => expect(program.callsOf('token.create')).toHaveLength(1));
    expect(program.callsOf('token.create')[0]?.input).toEqual({
      name: 'AI assistant',
      role: 'programmer',
    });
    expect(await within(box).findByTestId('connect-secret')).toHaveTextContent(SECRET);
    expect(within(box).getByRole('alert')).toHaveTextContent(/shown only once/);
    expect(
      within(box).getByLabelText('For AI apps that connect to a web address'),
    ).toHaveTextContent(`Bearer ${SECRET}`);
    expect(
      within(box).getByLabelText('For AI apps that only start local programs'),
    ).toHaveTextContent(SECRET);
    expect(box).not.toHaveTextContent(TOKEN_PLACEHOLDER);
  });

  it('forgets the secret when the dialog is closed', async () => {
    const user = userEvent.setup();
    const program = setup();
    function Host() {
      return <ConnectAiDialog open onOpenChange={() => undefined} origin={ORIGIN} />;
    }
    const { unmount } = renderProgram(<Host />, { program });
    const box = await dialog();
    await user.click(within(box).getByRole('button', { name: 'Create token' }));
    await within(box).findByTestId('connect-secret');
    await user.click(within(box).getByRole('button', { name: 'Close' }));
    unmount();
    renderProgram(<Host />, { program });
    const again = await dialog();
    expect(again).not.toHaveTextContent(SECRET);
    expect(again).toHaveTextContent(TOKEN_PLACEHOLDER);
  });

  it('warns when the Admin role is chosen', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<ConnectAiDialog open onOpenChange={() => undefined} origin={ORIGIN} />, {
      program,
    });
    const box = await dialog();
    expect(within(box).queryByText(/Careful: an Admin token/)).toBeNull();
    await user.selectOptions(within(box).getByLabelText('What it may do'), 'admin');
    expect(await within(box).findByRole('alert')).toHaveTextContent(/Careful: an Admin token/);
    await user.click(within(box).getByRole('button', { name: 'Create token' }));
    await waitFor(() => expect(program.callsOf('token.create')).toHaveLength(1));
    expect(program.callsOf('token.create')[0]?.input).toMatchObject({ role: 'admin' });
  });

  it('copies a snippet to the clipboard', async () => {
    const user = userEvent.setup();
    renderProgram(<ConnectAiDialog open onOpenChange={() => undefined} origin={ORIGIN} />, {
      program: setup(),
    });
    const box = await dialog();
    await user.click(within(box).getByRole('button', { name: 'Copy the local program setup' }));
    expect(await navigator.clipboard.readText()).toBe(stdioConfig(ORIGIN));
    expect(await screen.findByText('Copied.')).toBeInTheDocument();
  });

  it('shows the enabled state and lets an Admin switch AI connections off and on', async () => {
    const user = userEvent.setup();
    const program = setup({ 'mcp.enabled': false });
    renderProgram(<ConnectAiDialog open onOpenChange={() => undefined} origin={ORIGIN} />, {
      program,
    });
    const box = await dialog();
    const toggle = await within(box).findByRole('checkbox', {
      name: 'Allow AI assistants to connect',
    });
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).not.toBeChecked();
    expect(box).toHaveTextContent(/AI connections are switched off/);
    await user.click(toggle);
    await waitFor(() => expect(program.callsOf('settings.update')).toHaveLength(1));
    expect(program.callsOf('settings.update')[0]?.input).toEqual({ 'mcp.enabled': true });
  });

  it('has no switch for a user without system.settings, and no token form without integrations.manage', async () => {
    renderProgram(<ConnectAiDialog open onOpenChange={() => undefined} origin={ORIGIN} />, {
      program: setup(),
      role: 'programmer',
    });
    const box = await dialog();
    expect(within(box).queryByRole('checkbox')).toBeNull();
    expect(within(box).queryByRole('button', { name: 'Create token' })).toBeNull();
    expect(box).toHaveTextContent(/Ask an Admin to create a token/);
  });
});

describe('API tokens panel', () => {
  it('opens the Connect an AI assistant dialog from its toolbar', async () => {
    const user = userEvent.setup();
    const Panel = adminTokensPanel.component;
    renderProgram(<Panel {...({} as PanelProps)} />, { program: setup() });
    await user.click(await screen.findByRole('button', { name: 'Connect an AI assistant…' }));
    expect(await dialog()).toBeInTheDocument();
  });
});
