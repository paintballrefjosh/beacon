import { effectInstanceSchema, newId } from '@beacon/core';
import type { EffectId, EffectInstance } from '@beacon/core';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { cueEditorPanel } from '../src/panels/cue-editor.js';
import { cuelistTabsPanel as cueSheetPanel } from '../src/panels/cuelist-tabs.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { fixtureSelection } from '../src/state/selection.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';
import { makeFixture, makeProfile } from './rig-helpers.js';

const CueEditorPanel = cueEditorPanel.component;
const CueSheetPanel = cueSheetPanel.component;
const panelProps = {} as PanelProps;

const profile = makeProfile();
const fixture = makeFixture(profile, { number: 1, name: 'Front 1', universe: 1, address: 10 });

function effect(name: string, kind: 'waveform' | 'color-chase' = 'waveform'): EffectInstance {
  return effectInstanceSchema.parse({
    id: newId<EffectId>(),
    name,
    targets: { fixtureIds: [fixture.id] },
    kind,
    attributes: kind === 'color-chase' ? 'Color' : 'Intensity',
    ...(kind === 'color-chase'
      ? {
          colors: [
            { r: 1, g: 0, b: 0, w: 0 },
            { r: 0, g: 0, b: 1, w: 0 },
          ],
        }
      : { waveform: 'sine' }),
    rate: { mode: 'tempo', multiplier: 2 },
    size: 1,
    offset: 0,
    mode: kind === 'color-chase' ? 'absolute' : 'relative',
    phase: { start: 0, spreadDeg: 360 },
    grouping: { blocks: 1, wings: 1, direction: 'forward' },
  });
}

/** Cue 1 records "Pulse" and "Chase"; cue 2 (tracking) carries them; cue 3 stops "Pulse". */
function setup() {
  const program = new FakeProgram();
  program.rig.profiles = [profile];
  program.rig.fixtures = [fixture];
  const pulse = effect('Pulse');
  const chase = effect('Chase', 'color-chase');
  program.cuelists = [
    makeCuelist(1, 'Worship Set', (id) => [
      makeCue(id, '1', { name: 'Intro', mode: 'tracking', effects: [pulse, chase] }),
      makeCue(id, '2', { name: 'Song', mode: 'tracking' }),
      makeCue(id, '3', {
        name: 'Bridge',
        mode: 'tracking',
        ...({ stopEffects: [pulse.id] } as object),
      }),
      makeCue(id, '4', { name: 'Plain', mode: 'blocked' }),
    ]),
  ];
  const cues = program.cuelists[0]?.cues ?? [];
  return { program, pulse, chase, cues };
}

beforeEach(() => {
  cueFocus.clear();
  fixtureSelection.clear();
});

const focus = (program: FakeProgram, index: number) =>
  cueFocus.focusCue(program.cuelists[0]?.id ?? '', program.cuelists[0]?.cues[index]?.id ?? '');

describe('Cue Editor: effects', () => {
  it('lists the effects a cue records', async () => {
    const { program } = setup();
    focus(program, 0);
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    const list = await screen.findByRole('list', { name: 'Effects of this cue' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((item) => item.getAttribute('data-state'))).toEqual(['recorded', 'recorded']);
    expect(within(list).getByText('Pulse')).toBeVisible();
    expect(within(list).getByText('Waveform · 2× beat')).toBeVisible();
    expect(within(list).getByText('Colour chase · 2× beat')).toBeVisible();
  });

  it('shows the effects a tracking cue carries from an earlier one', async () => {
    const { program } = setup();
    focus(program, 1);
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    const list = await screen.findByRole('list', { name: 'Effects of this cue' });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((i) => i.getAttribute('data-state')),
    ).toEqual(['tracked', 'tracked']);
    expect(within(list).getAllByText('Tracked from 1')).toHaveLength(2);
  });

  it('shows an effect the cue stops, and hides inherited ones in a blocked cue', async () => {
    const { program } = setup();
    focus(program, 2);
    const view = renderProgram(<CueEditorPanel {...panelProps} />, { program });
    const list = await screen.findByRole('list', { name: 'Effects of this cue' });
    const states = within(list)
      .getAllByRole('listitem')
      .map((item) => item.getAttribute('data-state'));
    expect(states.sort()).toEqual(['stopped', 'tracked']);
    expect(within(list).getByText('Stopped here')).toBeVisible();
    view.unmount();

    cueFocus.clear();
    focus(program, 3);
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    await screen.findByRole('heading', { name: /Cue 4/ });
    expect(screen.queryByRole('list', { name: 'Effects of this cue' })).toBeNull();
  });

  it('removes a recorded effect from the cue', async () => {
    const user = userEvent.setup();
    const { program, pulse, chase, cues } = setup();
    focus(program, 0);
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    await user.click(
      await screen.findByRole('button', { name: 'Remove effect Pulse from this cue' }),
    );
    await waitFor(() => expect(program.callsOf('cue.update')).toHaveLength(1));
    const input = program.callsOf('cue.update')[0]?.input as {
      cueId: string;
      effects: EffectInstance[];
    };
    expect(input.cueId).toBe(cues[0]?.id);
    expect(input.effects.map((e) => e.id)).toEqual([chase.id]);
    expect(input.effects.map((e) => e.id)).not.toContain(pulse.id);
  });

  it('stops a tracked effect in a tracking cue', async () => {
    const user = userEvent.setup();
    const { program, pulse, cues } = setup();
    focus(program, 1);
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('button', { name: 'Stop effect Pulse in this cue' }));
    await waitFor(() => expect(program.callsOf('cue.update')).toHaveLength(1));
    expect(program.callsOf('cue.update')[0]?.input).toEqual({
      cueId: cues[1]?.id,
      stopEffects: [pulse.id],
    });
  });

  it('resumes a stopped effect', async () => {
    const user = userEvent.setup();
    const { program, cues } = setup();
    focus(program, 2);
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    await user.click(
      await screen.findByRole('button', { name: 'Resume effect Pulse in this cue' }),
    );
    await waitFor(() => expect(program.callsOf('cue.update')).toHaveLength(1));
    expect(program.callsOf('cue.update')[0]?.input).toEqual({
      cueId: cues[2]?.id,
      stopEffects: [],
    });
  });

  it('offers no changes without edit permission', async () => {
    const { program } = setup();
    focus(program, 1);
    renderProgram(<CueEditorPanel {...panelProps} />, { program, role: 'operator' });
    expect(
      await screen.findByRole('button', { name: 'Stop effect Pulse in this cue' }),
    ).toBeDisabled();
  });
});

describe('Cue Sheet: FX column', () => {
  it('shows how many effects a cue records and how many it stops', async () => {
    const { program } = setup();
    renderProgram(<CueSheetPanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await waitFor(() =>
      expect(screen.getAllByRole('columnheader', { name: 'FX' })).toHaveLength(1),
    );
    const cells = [...document.querySelectorAll<HTMLElement>('[data-col="fx"]')];
    expect(cells.map((c) => c.getAttribute('data-fx'))).toEqual(['2', '0', '0', '0']);
    expect(cells[0]).toHaveTextContent('FX 2');
    expect(cells[1]).toHaveTextContent('');
    expect(cells[2]).toHaveTextContent('stops 1');
  });
});
