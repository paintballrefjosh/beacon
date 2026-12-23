import { fixtureProfileSchema, newId } from '@beacon/core';
import type { Fixture, FixtureModeId, FixtureProfileId } from '@beacon/core';
import { screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useEditTarget } from '../src/api/edit-target.js';
import { useProgrammer } from '../src/api/programmer.js';
import { cueClipboard } from '../src/state/cue-clipboard.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { editTarget } from '../src/state/edit-target.js';
import { fixtureClipboard } from '../src/state/fixture-clipboard.js';
import { fixtureSelection } from '../src/state/selection.js';
import { resetShortcutStores } from '../src/state/shortcut-registry.js';
import { GlobalShortcuts } from '../src/state/shortcuts.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';
import { makeFixture } from './rig-fixtures.js';

/** Ctrl+C / Ctrl+V of fixture settings (SPEC §10.2): the keyboard handler and its rules. */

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
      footprint: 2,
      channels: [
        { offset: 0, attribute: 'Dimmer' },
        { offset: 1, attribute: 'ColorAdd_R' },
      ],
    },
  ],
});

const raw = (value: number) => ({ kind: 'raw' as const, value });

function key(init: KeyboardEventInit, target: Element = document.body): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}
const ctrl = (letter: string) => ({
  code: `Key${letter.toUpperCase()}`,
  key: letter,
  ctrlKey: true,
});

interface Rig {
  program: FakeProgram;
  par1: Fixture;
  par2: Fixture;
}

function setup(): Rig {
  const program = new FakeProgram();
  program.rig.profiles = [par];
  const par1 = makeFixture(par, 1);
  const par2 = makeFixture(par, 2);
  program.rig.fixtures = [par1, par2];
  program.cuelists = [
    makeCuelist(1, 'Worship', (id) => [
      makeCue(id, '1', { values: { [par1.id]: { Dimmer: raw(0.5) } } }),
    ]),
  ];
  program.programmer = {
    ...program.programmer,
    values: { [par1.id]: { Dimmer: raw(1), ColorAdd_R: raw(0.25) } },
  };
  program.on('programmer.setValues', (input) => ({
    applied: Object.values(input['values'] as Record<string, object>).reduce(
      (n: number, own) => n + Object.keys(own).length,
      0,
    ),
    skipped: [],
    mode: 'live',
  }));
  return { program, par1, par2 };
}

/** Shows when Live's values and the edit target have arrived. */
function Probe() {
  const buffer = useProgrammer();
  const target = useEditTarget();
  const count = Object.values(buffer?.values ?? {}).reduce(
    (n, own) => n + Object.keys(own).length,
    0,
  );
  return (
    <>
      <span>Live holds {count}</span>
      {target.kind === 'cue' && target.editable ? <span>Target cue</span> : null}
    </>
  );
}

function mount(rig: Rig, extra?: React.ReactNode) {
  return renderProgram(
    <>
      <GlobalShortcuts />
      <button type="button">A button</button>
      <input aria-label="Type here" />
      {extra}
    </>,
    { program: rig.program },
  );
}

beforeEach(() => {
  resetShortcutStores();
  cueFocus.clear();
  cueClipboard.clear();
  fixtureClipboard.clear();
  fixtureSelection.clear();
  editTarget.setLive();
});

describe('Ctrl+C / Ctrl+V of fixture settings', () => {
  it('copies the selected fixtures from Live with a toast, and pastes them into Live', async () => {
    const rig = setup();
    mount(rig, <Probe />);
    await screen.findByText('A button');
    fixtureSelection.set([rig.par1.id]);
    // The programmer arrives with the first fetch.
    await screen.findByText('Live holds 2');
    expect(key(ctrl('c')).defaultPrevented).toBe(true);
    expect(await screen.findByText('Copied 1 fixture (2 values) from Live')).toBeInTheDocument();
    expect(fixtureClipboard.get('user-admin')?.values[rig.par1.id as never]).toEqual({
      Dimmer: raw(1),
      ColorAdd_R: raw(0.25),
    });

    // Paste onto the other fixture of the same profile: one fixture clip follows the selection.
    fixtureSelection.set([rig.par2.id]);
    expect(key(ctrl('v')).defaultPrevented).toBe(true);
    await waitFor(() => expect(rig.program.callsOf('programmer.setValues')).toHaveLength(1));
    expect(rig.program.callsOf('programmer.setValues')[0]?.input).toEqual({
      values: { [rig.par2.id]: { Dimmer: raw(1), ColorAdd_R: raw(0.25) } },
    });
    expect(await screen.findByText('Pasted 2 values into Live')).toBeInTheDocument();
    // Nothing clears or records Live.
    expect(rig.program.callsOf('programmer.clear')).toHaveLength(0);
  });

  it('says so when the selected fixtures hold nothing', async () => {
    const rig = setup();
    mount(rig);
    await screen.findByText('A button');
    fixtureSelection.set([rig.par2.id]);
    key(ctrl('c'));
    expect(
      await screen.findByText('Nothing to copy: the selected fixtures have no values in Live'),
    ).toBeInTheDocument();
    expect(fixtureClipboard.get('user-admin')).toBeNull();
  });

  it('leaves Ctrl+C to the browser with no fixtures selected, and never acts while typing', async () => {
    const rig = setup();
    mount(rig);
    const input = await screen.findByLabelText('Type here');
    expect(key(ctrl('c')).defaultPrevented).toBe(false);
    fixtureSelection.set([rig.par1.id]);
    expect(key(ctrl('c'), input).defaultPrevented).toBe(false);
    expect(key(ctrl('v'), input).defaultPrevented).toBe(false);
    expect(fixtureClipboard.get('user-admin')).toBeNull();
    expect(rig.program.callsOf('programmer.setValues')).toHaveLength(0);
  });

  it('skips a key press another handler already took (room objects, the cue sheet)', async () => {
    const rig = setup();
    mount(rig, <Probe />);
    // With values to copy: else nothing is copied whoever takes the key.
    await screen.findByText('Live holds 2');
    fixtureSelection.set([rig.par1.id]);
    // Like a handler on the element itself: it runs before the global shortcuts on the document.
    window.addEventListener('keydown', (event) => event.preventDefault(), {
      once: true,
      capture: true,
    });
    key(ctrl('c'));
    expect(fixtureClipboard.get('user-admin')).toBeNull();
  });

  it('copies from the plan in Edit layout when no room objects took the key', async () => {
    const rig = setup();
    mount(
      rig,
      <>
        <Probe />
        <div data-layout-active="true" data-testid="layout" tabIndex={0} />
      </>,
    );
    const layout = await screen.findByTestId('layout');
    fixtureSelection.set([rig.par1.id]);
    await screen.findByText('Live holds 2');
    key(ctrl('c'), layout);
    expect(fixtureClipboard.get('user-admin')).not.toBeNull();
  });

  it('pastes into the selected cue with cue.pasteValues, merged', async () => {
    const rig = setup();
    const cue = rig.program.cuelists[0]?.cues[0];
    rig.program.on('cue.pasteValues', () => ({ cues: [cue], applied: 2, skipped: [] }));
    mount(rig, <Probe />);
    await screen.findByText('A button');
    fixtureSelection.set([rig.par1.id]);
    // The programmer arrives with the first fetch: copy once it holds the values.
    await screen.findByText('Live holds 2');
    key(ctrl('c'));
    expect(fixtureClipboard.get('user-admin')).not.toBeNull();
    cueFocus.focusCue(rig.program.cuelists[0]?.id ?? '', cue?.id ?? '');
    editTarget.setCues(rig.program.cuelists[0]?.id ?? '', [cue?.id ?? '']);
    // The cue arrives with its cuelist: paste once the target is ready.
    await screen.findByText('Target cue');
    key(ctrl('v'));
    await waitFor(() => expect(rig.program.callsOf('cue.pasteValues')).toHaveLength(1));
    expect(rig.program.callsOf('cue.pasteValues')[0]?.input).toEqual({
      cueIds: [cue?.id],
      values: { [rig.par1.id]: { Dimmer: raw(1), ColorAdd_R: raw(0.25) } },
    });
  });
});
