import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PanelOpenerContext } from '../src/panels/open-panel.js';
import { closedCuelists } from '../src/state/closed-cuelists.js';
import { FileMenuDialogs, exportUrl } from '../src/workspace/file-menu.js';
import type { FileDialog } from '../src/workspace/file-menu.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';

const show = (id: string, name: string) => ({
  id,
  name,
  venueId: 'v1',
  settings: { tempoBpm: 120 },
  createdAt: '2026-03-01T10:00:00.000Z',
  updatedAt: '2026-03-01T10:00:00.000Z',
});

function setup() {
  const program = new FakeProgram();
  program.shows = [show('s-open', 'Sunday'), show('s-other', 'Rehearsal')];
  program.venues = [{ id: 'v1', name: 'Hall', createdAt: '2026-03-01T10:00:00.000Z' }];
  program.currentShowId = 's-open';
  program.on('show.open', (input) =>
    program.shows.find((s) => (s as { id: string }).id === input['showId']),
  );
  return program;
}

function render(program: FakeProgram, dialog: FileDialog, opener = vi.fn()) {
  const onClose = vi.fn();
  renderProgram(
    <PanelOpenerContext.Provider value={opener}>
      <FileMenuDialogs dialog={dialog} onClose={onClose} />
    </PanelOpenerContext.Provider>,
    { program },
  );
  return { onClose, opener };
}

beforeEach(() => {
  window.localStorage.clear();
  closedCuelists.reset();
});

describe('File menu', () => {
  it('Save takes a named snapshot of the open show', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('snapshot.create', (input) => ({ id: 'snap', name: input['name'] }));
    render(program, 'save');
    await user.type(await screen.findByLabelText('Snapshot name (optional)'), 'Before rehearsal');
    await user.click(screen.getByRole('button', { name: 'Save snapshot' }));
    await waitFor(() =>
      expect(program.callsOf('snapshot.create')).toEqual([
        expect.objectContaining({ input: { name: 'Before rehearsal' } }),
      ]),
    );
  });

  it('Save As copies the open show under a new name and opens the copy', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('show.duplicate', (input) => {
      const copy = show('s-copy', String(input['name']));
      program.shows.push(copy);
      return copy;
    });
    render(program, 'saveAs');
    const name = await screen.findByLabelText('Name of the new show');
    await waitFor(() => expect(name).toHaveValue('Sunday (copy)'));
    await user.clear(name);
    await user.type(name, 'Easter');
    await user.click(screen.getByRole('button', { name: 'Save and open' }));
    await waitFor(() =>
      expect(program.callsOf('show.open')).toEqual([
        expect.objectContaining({ input: { showId: 's-copy' } }),
      ]),
    );
    expect(program.callsOf('show.duplicate')[0]?.input).toEqual({
      showId: 's-open',
      name: 'Easter',
    });
  });

  it('Open show opens the picked show; the open one cannot be picked again', async () => {
    const user = userEvent.setup();
    const program = setup();
    render(program, 'openShow');
    await user.click(await screen.findByRole('button', { name: /^Sunday/ }));
    expect(screen.getByRole('button', { name: 'Open' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: /^Rehearsal/ }));
    await user.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() =>
      expect(program.callsOf('show.open')).toEqual([
        expect.objectContaining({ input: { showId: 's-other' } }),
      ]),
    );
  });

  it('Open cuelist reopens a closed tab and opens the Cuelists panel', async () => {
    const user = userEvent.setup();
    const program = setup();
    const list = makeCuelist(1, 'Worship Set', (id) => [makeCue(id, '1')]);
    program.cuelists = [list];
    closedCuelists.close('s-open', list.id);
    const { opener, onClose } = render(program, 'openCuelist');
    const choice = await screen.findByRole('button', { name: /Worship Set/ });
    expect(choice).toHaveTextContent('Tab closed');
    await user.click(choice);
    expect(closedCuelists.get('s-open')).toEqual([]);
    expect(opener).toHaveBeenCalledWith('cuelistTabs');
    expect(onClose).toHaveBeenCalled();
  });

  it('exports through the show export route', () => {
    expect(exportUrl('s-open')).toBe('/api/v1/shows/s-open/export');
  });
});
