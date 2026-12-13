import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PanelOpenerContext } from '../src/panels/open-panel.js';
import { closedCuelists } from '../src/state/closed-cuelists.js';
import { FileMenuDialogs, exportUrl } from '../src/workspace/file-menu.js';
import { readShowFile } from '../src/lib/show-file.js';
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

  const showFile = (venueId: string) => {
    const manifest = new TextEncoder().encode(
      JSON.stringify({
        format: 1,
        show: { id: 's1', name: 'Christmas' },
        venue: { id: venueId, name: 'Hall' },
      }),
    );
    const name = new TextEncoder().encode('manifest.json');
    const header = new DataView(new ArrayBuffer(30));
    header.setUint32(0, 0x04034b50, true);
    header.setUint32(22, manifest.length, true);
    header.setUint16(26, name.length, true);
    return new File([header.buffer, name, manifest], 'christmas.beaconshow');
  };

  it('reads what is in a show file, and knows when it is not one', async () => {
    expect(await readShowFile(showFile('v9'))).toMatchObject({ show: { name: 'Christmas' } });
    expect(await readShowFile(new Blob(['hello']))).toBeNull();
    expect(await readShowFile(new Blob(['x'.repeat(100)]))).toBeNull();
  });

  it('Import show offers the venue that is already here, and uploads the file', async () => {
    const user = userEvent.setup();
    const program = setup();
    const { onClose } = render(program, 'importShow');
    await user.upload(await screen.findByTestId('import-show-file'), showFile('v1'));
    expect(await screen.findByText('Christmas')).toBeInTheDocument();
    await user.click(await screen.findByRole('radio', { name: /Use Hall/ }));
    await user.click(screen.getByRole('button', { name: 'Import' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(program.imports).toEqual([{ venue: 'existing' }]);
    expect(program.callsOf('show.open')).toEqual([]);
  });

  it('Import parts lists what another show holds and imports what is ticked', async () => {
    const user = userEvent.setup();
    const program = setup();
    const source = { showId: 's-other' };
    program.parts = {
      source,
      show: 'Rehearsal',
      venue: 'Chapel',
      sameVenue: false,
      cuelists: [{ id: 'l1', number: 1, name: 'Songs', here: false, cueCount: 12 }],
      presets: [
        { id: 'p1', number: 1, name: 'Warm', category: 'Color', here: false },
        { id: 'p2', number: 2, name: 'Cold', category: 'Color', here: true },
      ],
      groups: [],
      fixtures: { total: 4, missing: ['3 "Par 3"'] },
    };
    program.on('show.importParts', () => ({
      groups: [],
      presets: ['p1', 'p2'],
      cuelists: [],
      cues: 0,
      alongside: 0,
      skippedFixtures: [],
    }));
    const { onClose } = render(program, 'importParts');
    const picker = await screen.findByLabelText('From a show on this computer');
    await user.selectOptions(picker, 'Rehearsal');
    expect(await screen.findByText(/1 of its 4 lights has no match/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import' })).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: 'Presets' }));
    await user.click(screen.getByRole('button', { name: 'Import 2 items' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(program.callsOf('show.importParts')[0]?.input).toEqual({
      source,
      cuelistIds: [],
      presetIds: ['p1', 'p2'],
      groupIds: [],
    });
  });
});
