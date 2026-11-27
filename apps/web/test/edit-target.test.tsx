import { fixtureProfileSchema, newId, venuePlanSchema } from '@beacon/core';
import type { FixtureModeId, FixtureProfileId } from '@beacon/core';
import { act, fireEvent, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cueEditFromProgrammerCall,
  cueEditValues,
  mergeCueEditCalls,
} from '../src/lib/edit-target.js';
import { cuelistTabsPanel } from '../src/panels/cuelist-tabs.js';
import { fixtureInspectorPanel } from '../src/panels/fixture-inspector.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { plan2dPanel } from '../src/panels/plan2d.js';
import { programmerPanel } from '../src/panels/programmer.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { editTarget, resolveEditTarget, useEditTargetState } from '../src/state/edit-target.js';
import { fixtureSelection } from '../src/state/selection.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';
import { makeFixture } from './rig-fixtures.js';

// ---- the store --------------------------------------------------------------------------------

describe('edit target store', () => {
  beforeEach(() => editTarget.reset());

  it('resolves what the Cuelists panel has selected', () => {
    expect(resolveEditTarget({ kind: 'live' })).toEqual({ kind: 'live' });
    expect(resolveEditTarget({ kind: 'cues', cuelistId: 'L', cueIds: [] })).toEqual({
      kind: 'live',
    });
    expect(resolveEditTarget({ kind: 'cues', cuelistId: 'L', cueIds: ['a'] })).toEqual({
      kind: 'cue',
      cuelistId: 'L',
      cueId: 'a',
    });
    expect(resolveEditTarget({ kind: 'cues', cuelistId: 'L', cueIds: ['a', 'b', 'c'] })).toEqual({
      kind: 'many',
      cuelistId: 'L',
      count: 3,
    });
    // "Back to Live" wins over whatever is selected.
    expect(resolveEditTarget({ kind: 'cues', cuelistId: 'L', cueIds: ['a'] }, true)).toEqual({
      kind: 'live',
    });
  });

  it('starts on Live, follows the selected cue and goes back when the tab goes', () => {
    expect(editTarget.get()).toEqual({ kind: 'live' });
    editTarget.setCues('L', ['a']);
    expect(editTarget.get()).toEqual({ kind: 'cue', cuelistId: 'L', cueId: 'a' });
    editTarget.setCues('L', ['a', 'b']);
    expect(editTarget.get()).toMatchObject({ kind: 'many', count: 2 });
    editTarget.setCues('L', []);
    expect(editTarget.get()).toEqual({ kind: 'live' });
    editTarget.setCues('L', ['b']);
    editTarget.setLive();
    expect(editTarget.get()).toEqual({ kind: 'live' });
  });

  it('a closed tab only clears its own selection', () => {
    editTarget.setCues('L2', ['x']);
    editTarget.clearCues('L1');
    expect(editTarget.get()).toMatchObject({ kind: 'cue', cueId: 'x' });
    editTarget.clearCues('L2');
    expect(editTarget.get()).toEqual({ kind: 'live' });
  });

  it('Back to Live lasts until another cue is chosen', () => {
    const listener = vi.fn();
    editTarget.setCues('L', ['a']);
    editTarget.subscribe(listener);
    editTarget.backToLive();
    expect(editTarget.get()).toEqual({ kind: 'live' });
    expect(editTarget.liveRequests()).toBe(1);
    // The same selection published again does not end it ...
    editTarget.setCues('L', ['a']);
    expect(editTarget.get()).toEqual({ kind: 'live' });
    // ... choosing another cue does.
    editTarget.setCues('L', ['b']);
    expect(editTarget.get()).toEqual({ kind: 'cue', cuelistId: 'L', cueId: 'b' });
    expect(listener).toHaveBeenCalled();
  });

  it('re-renders hook users only when the target changes', () => {
    let renders = 0;
    const { result } = renderHook(() => {
      renders++;
      return useEditTargetState();
    });
    expect(result.current.kind).toBe('live');
    act(() => editTarget.setCues('L', ['a']));
    expect(result.current.kind).toBe('cue');
    const before = renders;
    act(() => editTarget.setCues('L', ['a']));
    expect(renders).toBe(before);
  });
});

// ---- pure helpers -----------------------------------------------------------------------------

const raw = (value: number) => ({ kind: 'raw' as const, value });
const red = { kind: 'color' as const, color: { r: 1, g: 0, b: 0, whiteBoost: false } };

describe('cue edit helpers', () => {
  const list = makeCuelist(1, 'Set', (id) => [
    makeCue(id, '1', {
      mode: 'blocked',
      values: { f1: { Dimmer: raw(1), Pan: raw(0.3) } } as never,
    }),
    makeCue(id, '2', {
      mode: 'tracking',
      values: { f1: { Dimmer: raw(0.5) }, f2: { Dimmer: raw(1) } } as never,
    }),
  ]);

  it('shows a blocked cue as it is and a tracking cue with what it tracks', () => {
    const [one, two] = list.cues;
    expect(cueEditValues(list, one?.id ?? '')).toEqual({ f1: { Dimmer: raw(1), Pan: raw(0.3) } });
    expect(cueEditValues(list, two?.id ?? '')).toEqual({
      f1: { Dimmer: raw(0.5), Pan: raw(0.3) },
      f2: { Dimmer: raw(1) },
    });
    expect(cueEditValues(list, 'missing')).toBeUndefined();
  });

  it('turns the programmer commands of the controls into cue edits', () => {
    expect(
      cueEditFromProgrammerCall('programmer.setIntensity', { fixtureIds: ['f1'], level: 0.4 }, {}),
    ).toEqual([{ fixtureIds: ['f1'], set: { Dimmer: raw(0.4) } }]);
    expect(
      cueEditFromProgrammerCall(
        'programmer.setColor',
        { fixtureIds: ['f1'], color: red.color },
        {},
      ),
    ).toEqual([{ fixtureIds: ['f1'], set: { Color: red } }]);
    expect(
      cueEditFromProgrammerCall(
        'programmer.setAttribute',
        { fixtureIds: ['f1'], attribute: 'Pan', value: { kind: 'capability', id: 'x' } },
        {},
      ),
    ).toEqual([{ fixtureIds: ['f1'], set: { Pan: { kind: 'capability', id: 'x' } } }]);
    expect(
      cueEditFromProgrammerCall(
        'programmer.applyPreset',
        { fixtureIds: ['f1'], presetId: 'p' },
        {},
        () => 'Color',
      ),
    ).toEqual([{ fixtureIds: ['f1'], set: { Preset_Color: { kind: 'preset', presetId: 'p' } } }]);
    expect(cueEditFromProgrammerCall('programmer.clear', {}, {})).toBeNull();
    expect(cueEditFromProgrammerCall('programmer.highlight', { on: true }, {})).toBeNull();
  });

  it('turns a relative change into absolute values from what the cue shows', () => {
    const shown = { f1: { Dimmer: raw(0.5) }, f2: { Dimmer: raw(0.2) } } as never;
    const calls = cueEditFromProgrammerCall(
      'programmer.setAttribute',
      {
        fixtureIds: ['f1', 'f2', 'f3'],
        attribute: 'Dimmer',
        value: { kind: 'relative', delta: 0.1 },
      },
      shown,
    );
    expect(calls).toEqual([
      { fixtureIds: ['f1'], set: { Dimmer: raw(0.6) } },
      { fixtureIds: ['f2'], set: { Dimmer: raw(0.30000000000000004) } },
      { fixtureIds: ['f3'], set: { Dimmer: raw(0.1) } },
    ]);
  });

  it('merges edits made in the same moment so one gesture is one edit', () => {
    expect(
      mergeCueEditCalls([
        { fixtureIds: ['a', 'b'], set: { Pan: raw(0.1) } },
        { fixtureIds: ['b', 'a'], set: { Tilt: raw(0.2) } },
        { fixtureIds: ['c'], release: ['Dimmer'] },
        { fixtureIds: ['c'], release: ['Dimmer', 'Color'] },
      ]),
    ).toEqual([
      { fixtureIds: ['a', 'b'], set: { Pan: raw(0.1), Tilt: raw(0.2) } },
      { fixtureIds: ['c'], release: ['Dimmer', 'Color'] },
    ]);
  });
});

// ---- the panels together ----------------------------------------------------------------------

const par = fixtureProfileSchema.parse({
  id: newId<FixtureProfileId>(),
  manufacturer: 'Acme',
  model: 'Par',
  shortName: 'Par',
  source: 'user',
  modes: [
    {
      id: newId<FixtureModeId>(),
      name: 'Std',
      footprint: 4,
      channels: ['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B'].map((attribute, offset) => ({
        offset,
        attribute,
      })),
    },
  ],
});

beforeAll(() => {
  const context = new Proxy(
    {},
    { get: (_target, key) => (key === 'canvas' ? {} : () => ({ width: 10 })), set: () => true },
  );
  HTMLCanvasElement.prototype.getContext = (() => context) as never;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

const CuePanel = cuelistTabsPanel.component;
const PlanPanel = plan2dPanel.component;
const ProgrammerPanel = programmerPanel.component;
const InspectorPanel = fixtureInspectorPanel.component;
const panelProps = {} as PanelProps;

function setup() {
  const program = new FakeProgram();
  program.rig.profiles = [par];
  const f1 = makeFixture(par, 1, { name: 'Front L', position: { x: -2, y: 3, z: 5 } });
  const f2 = makeFixture(par, 2, { name: 'Front R', position: { x: 2, y: 3, z: 5 } });
  program.rig.fixtures = [f1, f2];
  program.cuelists = [
    makeCuelist(1, 'Worship Set', (id) => [
      makeCue(id, '1', { name: 'Intro', values: { [f1.id]: { Dimmer: raw(0.2) } } }),
      makeCue(id, '5', {
        name: 'Bridge',
        values: { [f1.id]: { Dimmer: raw(1), ColorAdd_R: raw(1) } },
      }),
      makeCue(id, '6', { name: 'Close' }),
    ]),
  ];
  const original = program.client;
  (program as unknown as { client: () => unknown }).client = () => {
    const client = original() as unknown as {
      request: (m: string, p: string, o?: unknown) => Promise<unknown>;
    };
    const request = client.request;
    client.request = (method, path, options) => {
      if (path === '/plan') return Promise.resolve(venuePlanSchema.parse({}));
      if (/\/state$/.test(path)) {
        return Promise.resolve({
          programVersion: 1,
          merged: 'none',
          cuelistId: program.cuelists[0]?.id,
          cueId: 'x',
          cueNumber: '5',
          cueIndex: 1,
          look: {},
          released: [],
          held: {},
          slotValues: {},
          heldSlotValues: {},
          fixtures: [],
          diagnostics: [],
        });
      }
      return request(method, path, options);
    };
    return client;
  };
  const ui = (
    <>
      <CuePanel {...panelProps} />
      <PlanPanel {...panelProps} />
      <ProgrammerPanel {...panelProps} />
      <InspectorPanel {...panelProps} />
    </>
  );
  return { program, f1, f2, ui };
}

beforeEach(() => {
  cueFocus.clear();
  fixtureSelection.clear();
  editTarget.reset();
});

const row = (number: string) => {
  const found = document.querySelector<HTMLElement>(`[role="row"][data-number="${number}"]`);
  if (!found) throw new Error(`no row for cue ${number}`);
  return found;
};
const bannerTexts = () => screen.getAllByTestId('edit-target-text').map((node) => node.textContent);
const swatch = (name: string) =>
  within(screen.getByRole('group', { name: /swatches/ })).getByRole('button', { name });
const planView = () => screen.getByTestId('plan-view-label');
const cueCalls = (program: FakeProgram) => program.callsOf('cue.setValues');
const programmerCalls = (program: FakeProgram) =>
  program.calls.filter((c) => c.name.startsWith('programmer.'));

describe('editing the selected cue from the Programmer', () => {
  it('on the Live tab the controls edit the programmer, as before', async () => {
    const user = userEvent.setup();
    const { program, f1, ui } = setup();
    renderProgram(ui, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.click(screen.getByRole('tab', { name: /Live/ }));
    await waitFor(() => expect(screen.queryByRole('grid', { name: 'Cues' })).toBeNull());
    act(() => fixtureSelection.set([f1.id]));
    expect(new Set(bannerTexts())).toEqual(new Set(['Live']));
    expect(screen.queryByTestId('edit-target-back')).not.toBeInTheDocument();
    await screen.findByRole('region', { name: 'Color' });
    fireEvent.click(swatch('Red'));
    await waitFor(() => expect(program.callsOf('programmer.setColor')).toHaveLength(1));
    expect(cueCalls(program)).toHaveLength(0);
    // The plan shows the stage: nothing else is being shown.
    expect(planView()).toHaveAttribute('data-state', 'stage');
  });

  it('a cuelist tab with no cue selected selects its first cue and edits go into it', async () => {
    const { program, f1, ui } = setup();
    renderProgram(ui, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    act(() => fixtureSelection.set([f1.id]));
    await waitFor(() =>
      expect(new Set(bannerTexts())).toEqual(new Set(['Editing Cue 1 · Worship Set (not live)'])),
    );
    expect(screen.getByTestId('edits-to')).toHaveTextContent('→ Cue 1');
    expect(screen.getByTestId('edits-to')).toHaveAttribute('data-kind', 'cue');
    expect(row('1')).toHaveAttribute('aria-selected', 'true');
    await screen.findByRole('region', { name: 'Color' });
    fireEvent.click(swatch('Red'));
    await waitFor(() => expect(cueCalls(program)).toHaveLength(1));
    expect(cueCalls(program)[0]?.input['cueId']).toBe(program.cuelists[0]?.cues[0]?.id);
    expect(program.callsOf('programmer.setColor')).toHaveLength(0);
  });

  it('keeps a cue that is already focused, and leaves an empty cuelist on Live', async () => {
    const { program, f1, ui } = setup();
    const list = program.cuelists[0];
    cueFocus.focusCue(list?.id ?? '', list?.cues[1]?.id ?? '');
    const first = renderProgram(ui, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    act(() => fixtureSelection.set([f1.id]));
    await waitFor(() =>
      expect(new Set(bannerTexts())).toEqual(new Set(['Editing Cue 5 · Worship Set (not live)'])),
    );
    first.unmount();

    editTarget.reset();
    cueFocus.clear();
    const empty = setup();
    empty.program.cuelists = [makeCuelist(1, 'Empty', () => [])];
    renderProgram(empty.ui, { program: empty.program });
    fireEvent.click(await screen.findByRole('tab', { name: /Empty/ }));
    await screen.findByText('This cuelist has no cues yet.');
    act(() => fixtureSelection.set([empty.f1.id]));
    expect(new Set(bannerTexts())).toEqual(new Set(['Live']));
  });

  it('a selected cue takes the edits, the plan previews it and the programmer stays untouched', async () => {
    const { program, f1, f2, ui } = setup();
    renderProgram(ui, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    act(() => fixtureSelection.set([f1.id, f2.id]));
    fireEvent.click(row('5'));
    await waitFor(() =>
      expect(new Set(bannerTexts())).toEqual(new Set(['Editing Cue 5 · Worship Set (not live)'])),
    );
    expect(screen.getByTestId('edits-to')).toHaveTextContent('→ Cue 5');
    // The plan shows that cue by itself, and says it is not on stage.
    await waitFor(() => expect(planView()).toHaveAttribute('data-state', 'cue'));
    expect(planView()).toHaveTextContent('not on stage');

    fireEvent.click(swatch('Red'));
    await waitFor(() => expect(cueCalls(program)).toHaveLength(1));
    expect(cueCalls(program)[0]?.input).toMatchObject({
      cueId: program.cuelists[0]?.cues[1]?.id,
      fixtureIds: [f1.id, f2.id],
      set: { Color: { kind: 'color', color: { r: 1, g: 0, b: 0 } } },
    });
    expect(programmerCalls(program)).toHaveLength(0);

    // Intensity quick level goes into the cue too.
    fireEvent.click(screen.getByRole('button', { name: 'Intensity 50 percent' }));
    await waitFor(() => expect(cueCalls(program)).toHaveLength(2));
    expect(cueCalls(program)[1]?.input).toMatchObject({ set: { Dimmer: raw(0.5) } });
    expect(programmerCalls(program)).toHaveLength(0);
  });

  it('the Programmer panel edits the cue too, shows its values and removes one', async () => {
    const { program, f1, ui } = setup();
    renderProgram(ui, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    act(() => fixtureSelection.set([f1.id]));
    fireEvent.click(row('5'));
    await screen.findAllByText('Editing Cue 5 · Worship Set (not live)');

    const intensity = await screen.findByRole('region', { name: 'Intensity' });
    // The cue's own value, not the programmer's (which is empty).
    expect(within(intensity).getByText('In cue')).toBeInTheDocument();
    const field = within(intensity).getByRole('textbox', { name: 'Intensity in percent' });
    await waitFor(() => expect(field).toHaveValue('100'));
    fireEvent.click(within(intensity).getByRole('button', { name: 'Intensity 25 percent' }));
    await waitFor(() => expect(cueCalls(program)).toHaveLength(1));
    expect(cueCalls(program)[0]?.input).toMatchObject({ set: { Dimmer: raw(0.25) } });
    // The typed value goes to the cue too (Enter applies it).
    fireEvent.change(field, { target: { value: '40' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    fireEvent.blur(field);
    await waitFor(() => expect(cueCalls(program)).toHaveLength(2));
    expect(cueCalls(program)[1]?.input).toMatchObject({ set: { Dimmer: raw(0.4) } });

    fireEvent.click(
      within(intensity).getByRole('button', { name: 'Remove Intensity from the cue' }),
    );
    await waitFor(() => expect(cueCalls(program)).toHaveLength(3));
    expect(cueCalls(program)[2]?.input).toEqual({
      cueId: program.cuelists[0]?.cues[1]?.id,
      fixtureIds: [f1.id],
      release: ['Dimmer'],
    });
    expect(programmerCalls(program)).toHaveLength(0);
  });

  it('the Inspector lists the cue values and releases one', async () => {
    const { program, f1, ui } = setup();
    renderProgram(ui, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    act(() => fixtureSelection.set([f1.id]));
    fireEvent.click(row('5'));
    const values = await screen.findByTestId('inspector-values');
    expect(within(values).getByText('Values this cue holds')).toBeInTheDocument();
    expect(values.querySelectorAll('li')).toHaveLength(2);
    fireEvent.click(
      within(values).getByRole('button', { name: 'Remove ColorAdd_R (1) from the cue' }),
    );
    await waitFor(() => expect(cueCalls(program)).toHaveLength(1));
    expect(cueCalls(program)[0]?.input).toMatchObject({
      fixtureIds: [f1.id],
      release: ['ColorAdd_R'],
    });
  });

  it('several selected cues edit nothing and say so', async () => {
    const { program, f1, ui } = setup();
    renderProgram(ui, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    act(() => fixtureSelection.set([f1.id]));
    fireEvent.click(row('1'));
    fireEvent.click(row('6'), { ctrlKey: true });
    await waitFor(() =>
      expect(new Set(bannerTexts())).toEqual(new Set(['Select one cue to edit it'])),
    );
    expect(screen.getByTestId('edits-to')).toHaveTextContent('Select one cue to edit it');
    expect(swatch('Red')).toBeDisabled();
    fireEvent.click(swatch('Red'));
    expect(cueCalls(program)).toHaveLength(0);
    expect(programmerCalls(program)).toHaveLength(0);
  });

  it('says LIVE when the cue is the running one', async () => {
    const { program, f1, ui } = setup();
    const { socket } = renderProgram(ui, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    act(() => fixtureSelection.set([f1.id]));
    const list = program.cuelists[0];
    const cue = list?.cues[1];
    fireEvent.click(row('5'));
    await screen.findAllByText('Editing Cue 5 · Worship Set (not live)');
    act(() =>
      socket.emit('playback', {
        cuelistId: list?.id,
        activeCue: '5',
        progress: 1,
        activeCueId: cue?.id,
        activeCueName: 'Bridge',
        nextCue: '6',
        master: 1,
        releasing: false,
        pendingTriggerSec: null,
        programVersion: 1,
      }),
    );
    await waitFor(() => expect(new Set(bannerTexts())).toEqual(new Set(['Editing Cue 5 · LIVE'])));
    expect(screen.getAllByTestId('edit-target-banner')[0]).toHaveAttribute('data-cue-live', 'true');
  });

  it('Back to Live returns to the programmer and brings the Live tab forward', async () => {
    const { program, f1, ui } = setup();
    renderProgram(ui, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    act(() => fixtureSelection.set([f1.id]));
    fireEvent.click(row('5'));
    await screen.findAllByText('Editing Cue 5 · Worship Set (not live)');
    fireEvent.click(screen.getAllByTestId('edit-target-back')[0] as HTMLElement);
    await waitFor(() => expect(new Set(bannerTexts())).toEqual(new Set(['Live'])));
    expect(screen.getByRole('tab', { name: /Live/, selected: true })).toBeInTheDocument();
    expect(screen.getByTestId('edits-to')).toHaveTextContent('→ Live');
    fireEvent.click(swatch('Red'));
    await waitFor(() => expect(program.callsOf('programmer.setColor')).toHaveLength(1));
    expect(cueCalls(program)).toHaveLength(0);
    // The plan goes back to the stage by itself.
    await waitFor(() => expect(planView()).toHaveAttribute('data-state', 'stage'));
  });

  it('switching to another cue edits that cue, nothing is carried over', async () => {
    const { program, f1, ui } = setup();
    renderProgram(ui, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    act(() => fixtureSelection.set([f1.id]));
    fireEvent.click(row('5'));
    await screen.findAllByText('Editing Cue 5 · Worship Set (not live)');
    fireEvent.click(swatch('Red'));
    await waitFor(() => expect(cueCalls(program)).toHaveLength(1));
    fireEvent.click(row('6'));
    await screen.findAllByText('Editing Cue 6 · Worship Set (not live)');
    fireEvent.click(swatch('Blue'));
    await waitFor(() => expect(cueCalls(program)).toHaveLength(2));
    const [first, second] = cueCalls(program);
    expect(first?.input['cueId']).toBe(program.cuelists[0]?.cues[1]?.id);
    expect(second?.input['cueId']).toBe(program.cuelists[0]?.cues[2]?.id);
  });
});

describe('who may edit a cue', () => {
  it('shows the preview but no editing controls to someone who cannot program', async () => {
    const { program, f1, ui } = setup();
    renderProgram(ui, { program, role: 'operator' });
    await screen.findByRole('grid', { name: 'Cues' });
    act(() => fixtureSelection.set([f1.id]));
    fireEvent.click(row('5'));
    await waitFor(() =>
      expect(screen.getAllByTestId('edit-target-text')[0]).toHaveTextContent(
        'Editing Cue 5 · Worship Set (not live)',
      ),
    );
    expect(screen.getAllByText('You can look but not edit').length).toBeGreaterThan(0);
    await waitFor(() => expect(planView()).toHaveAttribute('data-state', 'cue'));
  });

  it('Show Lock keeps the cue as it is', async () => {
    const { program, f1, ui } = setup();
    program.showLocked = true;
    renderProgram(ui, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    act(() => fixtureSelection.set([f1.id]));
    fireEvent.click(row('5'));
    await screen.findAllByText('Show Lock is on: cues cannot be changed');
    expect(swatch('Red')).toBeDisabled();
    fireEvent.click(swatch('Red'));
    expect(cueCalls(program)).toHaveLength(0);
  });
});

// ---- Live is holding the selected fixtures ----------------------------------------------------

describe('the Live-is-holding warning in Fixture Controls', () => {
  /** `setup()` with Live holding Dimmer on Front L and Color on Front R. */
  const withLive = () => {
    const made = setup();
    made.program.programmer.values = {
      [made.f1.id]: { Dimmer: raw(0.8) },
      [made.f2.id]: { ColorAdd_R: raw(1) },
    };
    return made;
  };

  it('names the held fixtures and values, and releases only those from Live', async () => {
    const { program, f1, f2, ui } = withLive();
    renderProgram(ui, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    act(() => fixtureSelection.set([f1.id, f2.id]));
    // The tab opens on its first cue: Live holds both fixtures, so the card is already there,
    // and it names that cue until another one is picked.
    expect(await screen.findByTestId('live-holds-card')).toHaveTextContent('Changes to Cue 1');
    fireEvent.click(row('5'));
    const card = await screen.findByTestId('live-holds-card');
    expect(card).toHaveTextContent(
      "Live is holding all 2 selected fixtures (intensity, color). Changes to Cue 5 won't show on these until Live lets go.",
    );
    fireEvent.click(within(card).getByRole('button', { name: 'Release from Live' }));
    // The server only clears everything: it is cleared, and what is not released is put back.
    await waitFor(() => expect(program.callsOf('programmer.clear')).toHaveLength(1));
    expect(program.callsOf('programmer.setAttribute')).toHaveLength(0);
    expect(cueCalls(program)).toHaveLength(0);
  });

  it('counts only the selected fixtures Live holds, and keeps what it does not release', async () => {
    const { program, f1, f2, ui } = withLive();
    program.programmer.values = {
      [f1.id]: { Dimmer: raw(0.8) },
      [f2.id]: { Dimmer: raw(0.4) },
    };
    renderProgram(ui, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    // Only Front L is selected: its release leaves Front R's value in Live.
    act(() => fixtureSelection.set([f1.id]));
    fireEvent.click(row('5'));
    const card = await screen.findByTestId('live-holds-card');
    expect(card).toHaveTextContent('Live is holding the selected fixture (intensity).');
    expect(card).toHaveTextContent("won't show on it until Live lets go");
    fireEvent.click(within(card).getByRole('button', { name: 'Release from Live' }));
    await waitFor(() => expect(program.callsOf('programmer.setAttribute')).toHaveLength(1));
    expect(program.callsOf('programmer.setAttribute')[0]?.input).toMatchObject({
      fixtureIds: [f2.id],
      attribute: 'Dimmer',
    });
  });

  it('says "1 of 2" when only some of the selected fixtures are held', async () => {
    const { program, f1, f2, ui } = withLive();
    program.programmer.values = { [f1.id]: { Dimmer: raw(0.8) } };
    renderProgram(ui, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    act(() => fixtureSelection.set([f1.id, f2.id]));
    fireEvent.click(row('5'));
    expect(await screen.findByTestId('live-holds-card')).toHaveTextContent(
      'Live is holding 1 of 2 selected fixtures (intensity).',
    );
  });

  it('is not shown for fixtures Live does not hold, or for Live itself', async () => {
    const { program, f1, f2, ui } = withLive();
    program.programmer.values = { [f2.id]: { Dimmer: raw(0.8) } };
    renderProgram(ui, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    act(() => fixtureSelection.set([f1.id]));
    fireEvent.click(row('5'));
    await screen.findAllByText('Editing Cue 5 · Worship Set (not live)');
    expect(screen.queryByTestId('live-holds-card')).not.toBeInTheDocument();
    // Now a fixture Live does hold.
    act(() => fixtureSelection.set([f2.id]));
    expect(await screen.findByTestId('live-holds-card')).toBeInTheDocument();
    // Back to Live: the edits go to Live, which holds them itself.
    act(() => editTarget.backToLive());
    await waitFor(() => expect(screen.queryByTestId('live-holds-card')).not.toBeInTheDocument());
  });

  it('is not shown while the buffer is blind: staged values are not on the output', async () => {
    const { program, f1, ui } = withLive();
    program.programmer.mode = 'blind';
    renderProgram(ui, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    act(() => fixtureSelection.set([f1.id]));
    fireEvent.click(row('5'));
    await screen.findAllByText('Editing Cue 5 · Worship Set (not live)');
    expect(screen.queryByTestId('live-holds-card')).not.toBeInTheDocument();
  });
});
