import type { CueRecord, CuelistWithCues } from '@beacon/core';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { servicePanel } from '../src/panels/service.js';
import { stripAround } from '../src/panels/service.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';

const ServicePanel = servicePanel.component;
const panelProps = {} as PanelProps;

function setup() {
  const program = new FakeProgram();
  const worship = makeCuelist(
    1,
    'Worship Set',
    (id) => [
      makeCue(id, '1', { name: 'Welcome' }),
      makeCue(id, '2', { name: 'Song One', notes: 'Pastor walks on at the second chorus' }),
      makeCue(id, '3', {
        name: 'Song Two',
        notes: 'Haze on, band moves forward',
        values: {
          f1: { ColorRGB: { kind: 'color', color: { r: 1, g: 0, b: 0, whiteBoost: false } } },
          f2: { ColorRGB: { kind: 'color', color: { r: 1, g: 0, b: 0, whiteBoost: false } } },
          f3: { ColorRGB: { kind: 'color', color: { r: 0, g: 0, b: 1, whiteBoost: false } } },
        } as CueRecord['values'],
      }),
      makeCue(id, '4', { name: 'Message' }),
      makeCue(id, '5', { name: 'Closing' }),
    ],
    { masterLevel: 0.8 },
  );
  const offering = makeCuelist(2, 'Offering', (id) => [makeCue(id, '1', { name: 'Plates' })]);
  const house = makeCuelist(1000, 'House', (id) => [makeCue(id, '1', { name: 'House Lights' })]);
  program.cuelists = [house, offering, worship];
  return { program, worship, offering, house };
}

function event(list: CuelistWithCues, index: number | null, extra: Record<string, unknown> = {}) {
  const cue = index === null ? undefined : list.cues[index];
  const next = list.cues[(index ?? -1) + 1];
  return {
    cuelistId: list.id,
    activeCue: cue?.number ?? null,
    progress: 1,
    activeCueId: cue?.id ?? null,
    activeCueName: cue?.name ?? null,
    nextCue: next?.number ?? null,
    master: list.masterLevel,
    releasing: false,
    pendingTriggerSec: null,
    programVersion: 1,
    ...extra,
  };
}

beforeEach(() => cueFocus.clear());

/** Wait for the cuelists and the first `GET /playback`, so a pushed event is newer than both. */
const settled = async () => {
  await waitFor(() => expect(screen.getByRole('button', { name: 'GO' })).toBeEnabled());
  await act(() => new Promise((resolve) => setTimeout(resolve, 40)));
};

const hold = async (button: HTMLElement, ms = 1100) => {
  await waitFor(() => expect(button).toBeEnabled()); // connected
  fireEvent.pointerDown(button, { button: 0 });
  await act(() => new Promise((resolve) => setTimeout(resolve, ms)));
};

describe('Service panel', () => {
  it('defaults to the lowest-numbered non-House cuelist and offers the others', async () => {
    const { program, worship } = setup();
    renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
    const picker = await screen.findByRole('radiogroup', { name: 'Service cuelist' });
    const options = within(picker).getAllByRole('radio');
    expect(options.map((o) => o.textContent)).toEqual(['1Worship Set', '2Offering']);
    expect(options[0]).toHaveAttribute('aria-checked', 'true');
    // The shortcuts act on the focused cuelist: it follows the service cuelist.
    await waitFor(() => expect(cueFocus.get().cuelistId).toBe(worship.id));
  });

  it('remembers the cuelist the volunteer picked', async () => {
    const user = userEvent.setup();
    const { program, offering } = setup();
    const first = renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
    await user.click(await screen.findByRole('radio', { name: /Offering/ }));
    expect(screen.getByRole('radio', { name: /Offering/ })).toHaveAttribute('aria-checked', 'true');
    expect(cueFocus.get().cuelistId).toBe(offering.id);
    first.unmount();
    renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
    expect(await screen.findByRole('radio', { name: /Offering/ })).toHaveAttribute(
      'aria-checked',
      'true',
    );
  });

  it('runs GO and Back on the service cuelist', async () => {
    const user = userEvent.setup();
    const { program, worship } = setup();
    renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
    await user.click(await screen.findByRole('button', { name: 'GO' }));
    await user.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(program.calls).toHaveLength(2));
    expect(program.calls).toEqual([
      { name: 'cuelist.go', input: { cuelistId: worship.id } },
      { name: 'cuelist.back', input: { cuelistId: worship.id } },
    ]);
  });

  it('pauses and resumes the service cuelist, only while there is something to pause', async () => {
    const user = userEvent.setup();
    const { program, worship, offering } = setup();
    const view = renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
    await settled();
    const emit = (extra: Record<string, unknown>, list = worship) =>
      act(() => view.socket.emit('playback', event(list, 0, extra)));
    const button = (name: string) => screen.getByRole('button', { name });
    // Not running, then running with the fade done: nothing moves, so nothing to pause.
    expect(button('Pause')).toBeDisabled();
    emit({});
    await screen.findByText('Running');
    expect(button('Pause')).toBeDisabled();
    // Another cuelist fading does not count.
    emit({ progress: 0.5 }, offering);
    expect(button('Pause')).toBeDisabled();
    // A follow that is waiting, and a release, can be paused.
    emit({ pendingTriggerSec: 3 });
    await waitFor(() => expect(button('Pause')).toBeEnabled());
    emit({ releasing: true, progress: 0.3 });
    await screen.findByText('Releasing…');
    expect(button('Pause')).toBeEnabled();
    emit({ progress: 0.4 });
    await screen.findByText('Fading 40%');
    expect(button('Pause')).toHaveAttribute('aria-pressed', 'false');
    await user.click(button('Pause'));
    await waitFor(() => expect(program.calls).toHaveLength(1));

    emit({ progress: 0.4, paused: true });
    expect(await screen.findByText('Paused')).toBeInTheDocument();
    expect(button('Resume')).toHaveAttribute('aria-pressed', 'true');
    await user.click(button('Resume'));
    await waitFor(() => expect(program.calls).toHaveLength(2));
    expect(program.calls).toEqual([
      { name: 'cuelist.pause', input: { cuelistId: worship.id } },
      { name: 'cuelist.pause', input: { cuelistId: worship.id } },
    ]);
  });

  it('keeps Pause off for a role that cannot run playback', async () => {
    const { program, worship } = setup();
    const view = renderProgram(<ServicePanel {...panelProps} />, {
      program,
      role: 'operator',
      without: ['playback.run'],
    });
    await screen.findByText('You do not have permission to run playback.');
    await act(() => new Promise((resolve) => setTimeout(resolve, 40)));
    act(() => view.socket.emit('playback', event(worship, 0, { progress: 0.4 })));
    await screen.findByText('Fading 40%');
    expect(screen.getByRole('button', { name: 'Pause' })).toBeDisabled();
  });

  it('shows the current cue with its notes, the next cue and the cues around it', async () => {
    const { program, worship } = setup();
    const view = renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
    await settled();
    act(() => view.socket.emit('playback', event(worship, 1)));
    await waitFor(() =>
      expect(document.querySelector('[data-role="current"]')).toHaveTextContent('2Song One'),
    );
    expect(screen.getByText('Pastor walks on at the second chorus')).toBeInTheDocument();
    const next = document.querySelector('[data-role="next"]') as HTMLElement;
    expect(next).toHaveTextContent('3');
    expect(next).toHaveTextContent('Song Two');
    // The next cue's notes and a small look preview: one swatch per distinct color.
    expect(screen.getByText('Haze on, band moves forward')).toBeInTheDocument();
    const look = screen.getByRole('list', { name: 'Next look: 2 colors' });
    expect(
      within(look)
        .getAllByRole('listitem')
        .map((li) => li.getAttribute('data-color')),
    ).toEqual(['#ff0000', '#0000ff']);
    const strip = screen.getByRole('list', { name: 'Cues around the current one' });
    // previous 1, current, next 3
    expect(
      within(strip)
        .getAllByRole('listitem')
        .map((li) => li.getAttribute('data-state')),
    ).toEqual(['previous', 'current', 'next', 'upcoming', 'upcoming']);
    expect(screen.getByRole('progressbar', { name: 'Fade progress' })).toHaveAttribute(
      'aria-valuenow',
      '100',
    );
  });

  it('shows fade progress and the follow countdown', async () => {
    const { program, worship } = setup();
    const view = renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
    await settled();
    act(() =>
      view.socket.emit('playback', event(worship, 0, { progress: 0.42, pendingTriggerSec: 2.5 })),
    );
    expect(await screen.findByText('Fading 42%')).toBeInTheDocument();
    expect(screen.getByText('Next cue fires in 2.5 s')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Fade progress' })).toHaveAttribute(
      'aria-valuenow',
      '42',
    );
  });

  it('has no editing controls', async () => {
    const { program } = setup();
    renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
    await screen.findByRole('button', { name: 'GO' });
    for (const name of [/record/i, /edit/i, /delete/i, /rename/i, /patch/i]) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
  });

  it('sends the cuelist master and Grand Master', async () => {
    const user = userEvent.setup();
    const { program, worship } = setup();
    renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
    const grand = await screen.findByRole('slider', { name: 'Grand Master' });
    grand.focus();
    await user.keyboard('{Home}');
    await waitFor(() => expect(program.callsOf('master.grand.set')).toHaveLength(1));
    expect(program.callsOf('master.grand.set')[0]?.input).toEqual({ level: 0 });
    const master = screen.getByRole('slider', { name: 'Worship Set master' });
    expect(master).toHaveAttribute('aria-valuenow', '80');
    master.focus();
    await user.keyboard('{End}');
    await waitFor(() => expect(program.callsOf('cuelist.setMaster')).toHaveLength(1));
    expect(program.callsOf('cuelist.setMaster')[0]?.input).toEqual({
      cuelistId: worship.id,
      level: 1,
    });
  });

  it('toggles blackout with a clear active state', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
    await user.click(await screen.findByRole('button', { name: 'Blackout' }));
    await waitFor(() => expect(program.callsOf('master.blackout.toggle')).toHaveLength(1));
    expect(program.callsOf('master.blackout.toggle')[0]?.input).toEqual({ on: true });
    const on = screen.getByRole('button', { name: /BLACKOUT ON/ });
    expect(on).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/BLACKOUT: all output/)).toBeInTheDocument();
  });

  it('shows a blackout that is already on', async () => {
    const { program } = setup();
    program.playback = { ...program['idlePlayback'](), blackout: true };
    renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
    expect(await screen.findByText(/BLACKOUT: all output/)).toBeInTheDocument();
  });

  describe('Restore House Look', () => {
    it('does nothing on a quick tap and explains how to use it', async () => {
      const { program } = setup();
      renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
      const button = await screen.findByRole('button', { name: /Restore House Look/ });
      await waitFor(() => expect(button).toBeEnabled()); // connected
      fireEvent.pointerDown(button, { button: 0 });
      fireEvent.pointerUp(button);
      expect(await screen.findByText('Press and hold for 1 second')).toHaveAttribute(
        'data-emphasis',
        'true',
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(program.callsOf('playback.restoreHouseLook')).toHaveLength(0);
    });

    it('fires after a 1 second hold and not before', async () => {
      const { program } = setup();
      program.on('playback.restoreHouseLook', () => ({ cuelistId: 'c', cueId: 'q' }));
      renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
      const button = await screen.findByRole('button', { name: /Restore House Look/ });
      await waitFor(() => expect(button).toBeEnabled()); // connected
      fireEvent.pointerDown(button, { button: 0 });
      await act(() => new Promise((resolve) => setTimeout(resolve, 500)));
      expect(program.callsOf('playback.restoreHouseLook')).toHaveLength(0);
      fireEvent.pointerUp(button);
      await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
      expect(program.callsOf('playback.restoreHouseLook')).toHaveLength(0); // let go early
      await hold(button);
      await waitFor(() => expect(program.callsOf('playback.restoreHouseLook')).toHaveLength(1));
      expect(program.callsOf('playback.restoreHouseLook')[0]?.input).toEqual({});
      expect(await screen.findByText('House look restored.')).toBeInTheDocument();
    });

    it('asks for confirmation instead when playback.confirmRestoreHouse is on', async () => {
      const user = userEvent.setup();
      const { program } = setup();
      program.settings = { 'playback.confirmRestoreHouse': true };
      renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
      await screen.findByText('Asks you to confirm first');
      await user.click(screen.getByRole('button', { name: /Restore House Look/ }));
      const dialog = await screen.findByRole('dialog', { name: 'Restore the house look?' });
      expect(program.callsOf('playback.restoreHouseLook')).toHaveLength(0);
      await user.click(within(dialog).getByRole('button', { name: 'Restore House Look' }));
      await waitFor(() => expect(program.callsOf('playback.restoreHouseLook')).toHaveLength(1));
    });

    it('reports a server that does not know the command', async () => {
      const { program } = setup();
      program.on('playback.restoreHouseLook', () => {
        throw new Error('Unknown command');
      });
      renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
      await hold(await screen.findByRole('button', { name: /Restore House Look/ }));
      expect(await screen.findByRole('alert')).toBeInTheDocument();
    });
  });

  describe('Release All', () => {
    it('asks first by default', async () => {
      const user = userEvent.setup();
      const { program } = setup();
      renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
      await user.click(await screen.findByRole('button', { name: 'Release all' }));
      expect(program.callsOf('cuelist.releaseAll')).toHaveLength(0);
      const dialog = await screen
        .findByRole('alertdialog')
        .catch(() => screen.findByRole('dialog'));
      await user.click(within(dialog).getByRole('button', { name: 'Release all' }));
      await waitFor(() => expect(program.callsOf('cuelist.releaseAll')).toHaveLength(1));
    });

    it('runs at once when playback.confirmReleaseAll is off', async () => {
      const user = userEvent.setup();
      const { program } = setup();
      program.settings = { 'playback.confirmReleaseAll': false };
      renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
      // Wait until the setting has been read: the button then acts without a dialog.
      await waitFor(async () => {
        await user.click(screen.getByRole('button', { name: 'Release all' }));
        expect(program.callsOf('cuelist.releaseAll').length).toBeGreaterThan(0);
      });
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  describe('Show Lock', () => {
    it('shows the state and toggles it for users who may', async () => {
      const user = userEvent.setup();
      const { program } = setup();
      renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
      const toggle = await screen.findByRole('button', { name: 'Show unlocked' });
      expect(toggle).toHaveAttribute('aria-pressed', 'false');
      await user.click(toggle);
      await waitFor(() => expect(program.callsOf('show.lock')).toHaveLength(1));
    });

    it('shows a locked show', async () => {
      const { program } = setup();
      program.showLocked = true;
      renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
      expect(await screen.findByRole('button', { name: 'Show locked' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
    });
  });

  describe('connection', () => {
    it('disables GO with a reason and shows a big banner when the server connection is lost', async () => {
      const { program } = setup();
      const view = renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
      await waitFor(() => expect(screen.getByRole('button', { name: 'GO' })).toBeEnabled());
      act(() => view.socket.setState('closed'));
      const banner = await screen.findByTestId('service-offline');
      expect(banner).toHaveAttribute('role', 'alert');
      expect(banner).toHaveTextContent('Connection to the server lost');
      expect(screen.getByRole('button', { name: 'GO' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Blackout' })).toBeDisabled();
      expect(screen.getByRole('button', { name: /Restore House Look/ })).toBeDisabled();
      expect(screen.getByText(/GO is off until the connection is back/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'GO' })).toHaveAccessibleDescription(
        /GO is off until the connection is back/,
      );
      // Back again: controls return.
      act(() => view.socket.setState('open'));
      await waitFor(() => expect(screen.getByRole('button', { name: 'GO' })).toBeEnabled());
      expect(screen.queryByTestId('service-offline')).toBeNull();
    });

    it('says so while it is still reconnecting', async () => {
      const { program } = setup();
      const view = renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
      await screen.findByRole('button', { name: 'GO' });
      act(() => view.socket.setState('reconnecting'));
      expect(await screen.findByText(/Trying to reconnect/)).toBeInTheDocument();
    });
  });

  it('disables playback with a reason for a user without playback.run', async () => {
    const { program } = setup();
    renderProgram(<ServicePanel {...panelProps} />, {
      program,
      role: 'operator',
      without: ['playback.run'],
    });
    expect(
      await screen.findByText('You do not have permission to run playback.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'GO' })).toBeDisabled();
    expect(screen.getByRole('slider', { name: 'Grand Master' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('says so when there are no cuelists', async () => {
    const program = new FakeProgram();
    renderProgram(<ServicePanel {...panelProps} />, { program, role: 'operator' });
    expect(await screen.findByText(/No cuelists yet/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'GO' })).toBeDisabled();
    expect(screen.getByText('No cuelist selected.')).toBeInTheDocument();
  });
});

describe('stripAround', () => {
  const cues = ['1', '2', '3', '4', '5', '6'].map((n) => ({ id: `id${n}`, number: n, name: n }));

  it('shows previous 1, current and next 3', () => {
    const strip = stripAround(cues, 'id3', '3', '4');
    expect(strip.map((c) => `${c.number}:${c.state}`)).toEqual([
      '2:previous',
      '3:current',
      '4:next',
      '5:upcoming',
      '6:upcoming',
    ]);
  });

  it('starts at the first cue when nothing runs', () => {
    const strip = stripAround(cues, null, null, '1');
    expect(strip.map((c) => `${c.number}:${c.state}`)).toEqual([
      '1:next',
      '2:upcoming',
      '3:upcoming',
      '4:upcoming',
    ]);
  });

  it('has no previous cue at the start', () => {
    expect(stripAround(cues, 'id1', '1', '2')[0]?.state).toBe('current');
  });
});
