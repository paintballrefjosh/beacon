import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { CuelistListItem } from '../src/api/program.js';
import { CuelistMidiDialog } from '../src/panels/cuelist-midi-dialog.js';
import { FakeM7, makeBinding, makeSurface, renderM7 } from './m7-helpers.js';

const cuelist = { id: 'c2', number: 2, name: 'Worship Set' } as CuelistListItem;

describe('MIDI controls of a cuelist', () => {
  it('lists the controls mapped to this cuelist number and learns GO as a surface binding', async () => {
    const fake = new FakeM7();
    const apc = makeSurface({ name: 'APC mini' });
    fake.surfaces = [
      {
        ...apc,
        bindings: [
          makeBinding(apc.id, {
            command: 'cuelist.back',
            args: { cuelistNumber: 2 },
            input: { kind: 'midi-note', channel: 1, number: 7 },
          }),
          // Another cuelist's GO is not this one's.
          makeBinding(apc.id, { command: 'cuelist.go', args: { cuelistNumber: 1 } }),
        ],
      },
    ];
    const view = renderM7(<CuelistMidiDialog cuelist={cuelist} onClose={vi.fn()} />, { fake });
    const user = userEvent.setup();

    const row = (name: string) =>
      screen.getByRole('rowheader', { name }).closest('tr') as HTMLElement;
    await screen.findByRole('rowheader', { name: 'GO' });
    await waitFor(() => expect(within(row('Back')).getByText(/Note 7/)).toBeInTheDocument());
    expect(within(row('GO')).getByText('Not mapped')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Learn GO' }));
    await waitFor(() =>
      expect(fake.callsOf('surface.learn')[0]?.input).toEqual({
        surfaceId: apc.id,
        target: { command: 'cuelist.go', args: { cuelistNumber: 2 }, behavior: 'trigger' },
      }),
    );
    expect(await within(row('GO')).findByRole('status')).toHaveTextContent(
      'Move a control on your device',
    );
    act(() =>
      view.socket.emit('surfaces', {
        type: 'learned',
        surfaceId: apc.id,
        binding: makeBinding(apc.id, { args: { cuelistNumber: 2 } }),
      }),
    );
    await waitFor(() => expect(within(row('GO')).queryByRole('status')).toBeNull());

    await user.click(within(row('Back')).getByRole('button', { name: /^Remove/ }));
    await waitFor(() => expect(fake.callsOf('binding.delete')).toHaveLength(1));
  });

  it('learns the master as a fader', async () => {
    const fake = new FakeM7();
    fake.surfaces = [makeSurface({ name: 'APC mini' })];
    renderM7(<CuelistMidiDialog cuelist={cuelist} onClose={vi.fn()} />, { fake });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Learn Master' }));
    await waitFor(() =>
      expect(fake.callsOf('surface.learn')[0]?.input).toMatchObject({
        target: { command: 'cuelist.setMaster', behavior: 'fader' },
      }),
    );
  });
});
