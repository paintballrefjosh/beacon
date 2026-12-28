import { defaultOutputConfig } from '@beacon/core';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { guideOutputConfig } from '../src/lib/guide-outputs.js';
import { pageRequests } from '../src/workspace/page-request.js';
import { SetupGuide } from '../src/workspace/setup-guide.js';
import { setupGuideState } from '../src/workspace/setup-guide-state.js';
import { GuideFlashTest } from '../src/workspace/setup-guide-fixtures.js';
import { FakeProgram, renderProgram } from './program-helpers.js';
import { makeFixture, makeProfile } from './rig-fixtures.js';

const at = '2026-03-01T10:00:00.000Z';
const show = {
  id: 's1',
  name: 'Sunday',
  venueId: 'v1',
  settings: {},
  createdAt: at,
  updatedAt: at,
};

function setup() {
  const program = new FakeProgram();
  program.adminSettings = { 'network.host': '127.0.0.1' };
  program.on('venue.create', (input) => ({ id: 'v1', name: input['name'] }));
  program.on('show.create', () => show);
  program.on('show.open', () => show);
  program.on('user.create', (input) => ({ id: 'u2', name: input['name'] }));
  return program;
}

const next = () => screen.getByRole('button', { name: 'Next' });
const onStep = (step: string) =>
  waitFor(() => expect(screen.getByTestId('setup-guide')).toHaveAttribute('data-step', step));

describe('setup guide', () => {
  beforeEach(() => window.localStorage.clear());

  it('sets up a show, the outputs, network access and an operator', async () => {
    const user = userEvent.setup();
    const program = setup();
    const onClose = vi.fn();
    const pages: unknown[] = [];
    const stop = pageRequests.subscribe((request) => pages.push(request.page));
    renderProgram(<SetupGuide open onClose={onClose} />, { program });

    expect(await screen.findByRole('button', { name: 'Next' })).toBeDisabled();
    await user.type(screen.getByLabelText('Venue name'), 'Main Hall');
    await user.click(next());
    await onStep('lights');
    expect(program.callsOf('venue.create')[0]?.input).toMatchObject({ name: 'Main Hall' });
    expect(program.callsOf('show.create')[0]?.input).toMatchObject({ venueId: 'v1' });
    expect(program.callsOf('show.open')[0]?.input).toEqual({ showId: 's1' });

    await user.click(screen.getByRole('radio', { name: /Art-Net/ }));
    await user.click(next());
    await onStep('fixtures');
    expect(program.outputs.universes[0]?.outputs[0]?.protocol).toBe('artnet');

    await user.click(next());
    await onStep('test');
    await user.click(next());
    await onStep('network');
    await user.click(screen.getByRole('radio', { name: /Phones, tablets/ }));
    await user.click(next());
    await onStep('people');
    expect(program.adminSettings['network.host']).toBe('0.0.0.0');

    await user.type(screen.getByLabelText('Name'), 'Sam');
    expect(next()).toBeDisabled();
    await user.type(screen.getByLabelText('PIN'), '2468');
    await user.click(next());
    await onStep('done');
    expect(program.callsOf('user.create')[0]?.input).toEqual({
      name: 'Sam',
      role: 'operator',
      pin: '2468',
    });
    expect(screen.getByRole('status')).toHaveTextContent(/Restart Beacon/);
    await user.click(screen.getByRole('button', { name: 'Go to the Patch page' }));
    expect(onClose).toHaveBeenCalled();
    expect(pages).toEqual(['patch']);
    stop();
  });

  it('leaves the keyboard in a field used right after a new step opens', async () => {
    // A busy computer draws the next frame late; the heading must not take the keyboard back then.
    const frame = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((run) => window.setTimeout(() => run(performance.now()), 90));
    try {
      const user = userEvent.setup({ delay: 20 });
      const program = setup();
      renderProgram(<SetupGuide open onClose={vi.fn()} />, { program });
      await user.click(await screen.findByRole('radio', { name: /Not now/ }));
      for (const step of ['lights', 'fixtures', 'test', 'network', 'people']) {
        await user.click(next());
        await onStep(step);
        expect(screen.getByRole('heading', { level: 3 })).toHaveFocus();
      }
      await user.type(screen.getByLabelText('Name'), 'Sam');
      expect(screen.getByLabelText('Name')).toHaveValue('Sam');
    } finally {
      frame.mockRestore();
    }
  });

  it('can be skipped through without changing anything', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<SetupGuide open onClose={vi.fn()} />, { program });
    await user.click(await screen.findByRole('radio', { name: /Not now/ }));
    for (const step of ['lights', 'fixtures', 'test', 'network', 'people', 'done']) {
      await user.click(next());
      await onStep(step);
    }
    expect(program.calls).toEqual([]);
    expect(program.outputs).toEqual(defaultOutputConfig());
  });

  it('does not make a second venue when a step has to be tried again', async () => {
    const user = userEvent.setup();
    const program = setup();
    let fail = true;
    program.on('show.create', () => {
      if (fail) throw new Error('no');
      return show;
    });
    renderProgram(<SetupGuide open onClose={vi.fn()} />, { program });
    await user.type(await screen.findByLabelText('Venue name'), 'Main Hall');
    await user.click(next());
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    fail = false;
    await user.click(next());
    await onStep('lights');
    expect(program.callsOf('venue.create')).toHaveLength(1);
  });

  it('flashes each light in turn and lists the ones that stayed dark', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.currentShowId = 's1';
    const par = makeProfile(['Dimmer']);
    program.rig.profiles = [par];
    const first = makeFixture(par, 1, { patch: { universe: 1, address: 1 } });
    const second = makeFixture(par, 2, { patch: { universe: 1, address: 2 } });
    program.rig.fixtures = [second, first];
    renderProgram(<GuideFlashTest hasShow />, { program });

    await user.click(await screen.findByRole('button', { name: 'Start flashing' }));
    await waitFor(() =>
      expect(program.callsOf('selection.set').at(-1)?.input).toEqual({ fixtureIds: [first.id] }),
    );
    await waitFor(() =>
      expect(program.callsOf('programmer.highlight')[0]?.input).toEqual({ on: true }),
    );
    await user.click(screen.getByRole('button', { name: 'It flashes' }));
    await waitFor(() =>
      expect(program.callsOf('selection.set').at(-1)?.input).toEqual({ fixtureIds: [second.id] }),
    );
    await user.click(screen.getByRole('button', { name: 'Nothing happens' }));
    expect(await screen.findByText('These did not flash:')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    await waitFor(() =>
      expect(program.callsOf('programmer.highlight').at(-1)?.input).toEqual({ on: false }),
    );
  });

  it('remembers that it still has to be shown until it is closed', () => {
    expect(setupGuideState.isPending()).toBe(false);
    setupGuideState.markPending();
    expect(setupGuideState.isPending()).toBe(true);
    setupGuideState.clear();
    expect(setupGuideState.isPending()).toBe(false);
  });
});

describe('guideOutputConfig', () => {
  it('switches the network universes, or sets up one USB line', () => {
    const current = defaultOutputConfig();
    const artnet = guideOutputConfig(current, 'artnet');
    expect(artnet.universes).toHaveLength(16);
    expect(artnet.universes.every((u) => u.outputs[0]?.protocol === 'artnet')).toBe(true);
    const usb = guideOutputConfig(artnet, 'usb');
    expect(usb.universes).toMatchObject([{ universe: 1, outputs: [{ protocol: 'enttec' }] }]);
    expect(guideOutputConfig(usb, 'sacn').universes).toHaveLength(16);
  });
});
