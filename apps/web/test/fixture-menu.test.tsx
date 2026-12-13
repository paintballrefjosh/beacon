import { fixtureProfileSchema, newId } from '@beacon/core';
import type { Fixture, FixtureModeId, FixtureProfileId } from '@beacon/core';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { useFixtureMenu } from '../src/panels/fixture-menu.js';
import { editTarget } from '../src/state/edit-target.js';
import { fixtureClipboard } from '../src/state/fixture-clipboard.js';
import { fixtureSelection } from '../src/state/selection.js';
import { FakeProgram, makeCue, makeCuelist, makeGroup, renderProgram } from './program-helpers.js';
import { makeFixture } from './rig-fixtures.js';

/** The fixture right-click menu (SPEC §10.2) in a list: items, rules and what they send. */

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
const mover = fixtureProfileSchema.parse({
  id: newId<FixtureProfileId>(),
  manufacturer: 'Acme',
  model: 'Mover',
  shortName: 'Mover',
  source: 'user',
  modes: [
    {
      id: newId<FixtureModeId>(),
      name: 'Std',
      footprint: 3,
      channels: [
        { offset: 0, attribute: 'Dimmer' },
        { offset: 1, attribute: 'Pan', default: 0.5 },
        { offset: 2, attribute: 'Tilt', default: 0.5 },
      ],
    },
  ],
});

const raw = (value: number) => ({ kind: 'raw' as const, value });

interface Rig {
  program: FakeProgram;
  fixtures: Fixture[];
}

function setup(): Rig {
  const program = new FakeProgram();
  program.rig.profiles = [par, mover];
  const fixtures = [
    makeFixture(par, 1),
    makeFixture(par, 2),
    makeFixture(mover, 3),
    makeFixture(par, 4),
  ];
  program.rig.fixtures = fixtures;
  program.on('programmer.setValues', (input) => ({
    applied: Object.values(input['values'] as Record<string, object>).reduce(
      (n: number, own) => n + Object.keys(own).length,
      0,
    ),
    skipped: [],
    mode: 'live',
  }));
  program.on('programmer.clear', () => ({ cleared: 1 }));
  program.on('programmer.setAttribute', () => ({ applied: 1, skipped: [], mode: 'live' }));
  program.on('programmer.highlight', (input) => ({ highlight: input['on'] }));
  program.on('selection.set', (input) => ({
    selection: input['fixtureIds'] ?? [],
    stepping: null,
  }));
  return { program, fixtures };
}

/** A few "rows" that open the menu, like a list does. */
function Harness(props: { ids: string[] }) {
  const menu = useFixtureMenu();
  return (
    <>
      {props.ids.map((id, index) => (
        <button
          key={id}
          type="button"
          data-testid={`row-${index + 1}`}
          onContextMenu={menu.onContextMenu(id)}
          onKeyDown={(event) => void menu.onKeyDown(event, event.currentTarget, id)}
        >
          Row {index + 1}
        </button>
      ))}
      {menu.menu}
    </>
  );
}

function mount(rig: Rig, role: 'admin' | 'operator' = 'admin') {
  return renderProgram(<Harness ids={rig.fixtures.map((f) => f.id)} />, {
    program: rig.program,
    role,
  });
}

const item = (name: RegExp | string) => screen.findByRole('menuitem', { name });

beforeEach(() => {
  fixtureClipboard.clear();
  fixtureSelection.clear();
  editTarget.setLive();
});

describe('opening', () => {
  it('selects an unselected fixture first, and shows how many fixtures it acts on', async () => {
    const rig = setup();
    mount(rig);
    fixtureSelection.set([rig.fixtures[0]?.id ?? '']);
    fireEvent.contextMenu(await screen.findByTestId('row-3'));
    expect(await screen.findByRole('menu', { name: 'Fixtures' })).toBeInTheDocument();
    expect(fixtureSelection.get()).toEqual([rig.fixtures[2]?.id]);
    expect(screen.getByText('1 fixture')).toBeInTheDocument();
  });

  it('keeps the selection when the fixture is already in it, and counts all of it', async () => {
    const rig = setup();
    mount(rig);
    fixtureSelection.set(rig.fixtures.slice(0, 3).map((f) => f.id));
    fireEvent.contextMenu(await screen.findByTestId('row-2'));
    expect(await screen.findByText('3 fixtures')).toBeInTheDocument();
    expect(fixtureSelection.get()).toHaveLength(3);
  });

  it('opens from the context-menu key for the focused row', async () => {
    const user = userEvent.setup();
    const rig = setup();
    mount(rig);
    (await screen.findByTestId('row-2')).focus();
    await user.keyboard('{ContextMenu}');
    expect(await screen.findByRole('menu', { name: 'Fixtures' })).toBeInTheDocument();
    expect(fixtureSelection.get()).toEqual([rig.fixtures[1]?.id]);
  });

  it('opens with Shift+F10 too', async () => {
    const user = userEvent.setup();
    const rig = setup();
    mount(rig);
    (await screen.findByTestId('row-1')).focus();
    await user.keyboard('{Shift>}{F10}{/Shift}');
    expect(await screen.findByRole('menu', { name: 'Fixtures' })).toBeInTheDocument();
  });
});

describe('who sees what', () => {
  it('an operator gets Select and Fixture details only', async () => {
    const rig = setup();
    mount(rig, 'operator');
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    const menu = await screen.findByRole('menu', { name: 'Fixtures' });
    const names = within(menu)
      .getAllByRole('menuitem')
      .map((m) => m.textContent);
    expect(names).toEqual(['Select▸', 'Fixture details…']);
  });

  it('a programmer sees every group of items, with the shortcuts', async () => {
    const rig = setup();
    mount(rig);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    const menu = await screen.findByRole('menu', { name: 'Fixtures' });
    const names = within(menu)
      .getAllByRole('menuitem')
      .map((m) => m.getAttribute('data-id'));
    expect(names).toEqual([
      'copy',
      'paste',
      'pasteSpecial',
      'release',
      'home',
      'fan',
      'highlight',
      'createGroup',
      'addToGroup',
      'removeFromGroup',
      'recordPreset',
      'select',
      'fixtureDetails',
    ]);
    expect(within(menu).getByRole('menuitem', { name: /Copy settings/ })).toHaveTextContent(
      'Ctrl+C',
    );
  });

  it('disables Paste with the reason when nothing was copied', async () => {
    const rig = setup();
    mount(rig);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    const paste = await item('PasteCtrl+V');
    expect(paste).toHaveAttribute('aria-disabled', 'true');
    expect(paste).toHaveAttribute('title', 'Nothing to paste yet: copy fixture settings first.');
  });

  it('disables changes to a cue while Show Lock is on', async () => {
    const rig = setup();
    rig.program.showLocked = true;
    const list = makeCuelist(1, 'Worship', (id) => [
      makeCue(id, '1', { values: { [rig.fixtures[0]?.id ?? '']: { Dimmer: raw(1) } } }),
    ]);
    rig.program.cuelists = [list];
    mount(rig);
    editTarget.setCues(list.id, [list.cues[0]?.id ?? '']);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    const home = await item('Home');
    await waitFor(() => expect(home).toHaveAttribute('aria-disabled', 'true'));
    expect(home).toHaveAttribute('title', 'Show Lock is on: cues cannot be changed.');
  });
});

describe('actions on Live', () => {
  it('Home ▸ Intensity sets every selected fixtures dimmer to its default', async () => {
    const user = userEvent.setup();
    const rig = setup();
    mount(rig);
    fixtureSelection.set([rig.fixtures[0]?.id ?? '', rig.fixtures[2]?.id ?? '']);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    await user.click(await item('Home'));
    await user.click(await item('Intensity'));
    await waitFor(() => expect(rig.program.callsOf('programmer.setValues')).toHaveLength(1));
    expect(rig.program.callsOf('programmer.setValues')[0]?.input).toEqual({
      values: {
        [rig.fixtures[0]?.id ?? '']: { Dimmer: raw(0) },
        [rig.fixtures[2]?.id ?? '']: { Dimmer: raw(0) },
      },
    });
    expect(await screen.findByText(/Sent 2 fixtures home \(intensity\) in Live/)).toBeVisible();
  });

  it('Home ▸ All sends intensity, color and position home in one command', async () => {
    const user = userEvent.setup();
    const rig = setup();
    mount(rig);
    fixtureSelection.set([rig.fixtures[0]?.id ?? '', rig.fixtures[2]?.id ?? '']);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    await user.click(await item('Home'));
    await user.click(await item('All'));
    await waitFor(() => expect(rig.program.callsOf('programmer.setValues')).toHaveLength(1));
    const values = rig.program.callsOf('programmer.setValues')[0]?.input['values'] as Record<
      string,
      Record<string, unknown>
    >;
    expect(values[rig.fixtures[0]?.id ?? '']).toEqual({
      Dimmer: raw(0),
      Color: { kind: 'color', color: { r: 1, g: 1, b: 1, whiteBoost: true } },
    });
    expect(values[rig.fixtures[2]?.id ?? '']).toEqual({
      Dimmer: raw(0),
      Pan: raw(0.5),
      Tilt: raw(0.5),
    });
  });

  it('Release takes only the selected fixtures values back from Live', async () => {
    const user = userEvent.setup();
    const rig = setup();
    const [a, b] = [rig.fixtures[0]?.id ?? '', rig.fixtures[1]?.id ?? ''];
    rig.program.programmer = {
      ...rig.program.programmer,
      values: { [a]: { Dimmer: raw(1) }, [b]: { Dimmer: raw(0.5) } },
    };
    mount(rig);
    fixtureSelection.set([a]);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    await user.click(await item('Release'));
    await waitFor(() => expect(rig.program.callsOf('programmer.clear')).toHaveLength(1));
    // What Live held on the other fixture is put back.
    await waitFor(() => expect(rig.program.callsOf('programmer.setAttribute')).toHaveLength(1));
    expect(rig.program.callsOf('programmer.setAttribute')[0]?.input).toEqual({
      fixtureIds: [b],
      attribute: 'Dimmer',
      value: raw(0.5),
    });
    expect(await screen.findByText('Released 1 fixture from Live')).toBeVisible();
  });

  it('Release says so when Live holds nothing on the selection', async () => {
    const user = userEvent.setup();
    const rig = setup();
    mount(rig);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    await user.click(await item('Release'));
    expect(
      await screen.findByText('Nothing to release: the selected fixtures have no values in Live'),
    ).toBeVisible();
    expect(rig.program.callsOf('programmer.clear')).toHaveLength(0);
  });

  it('Highlight toggles the programmers highlight', async () => {
    const user = userEvent.setup();
    const rig = setup();
    mount(rig);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    await user.click(await item('Highlight'));
    await waitFor(() => expect(rig.program.callsOf('programmer.highlight')).toHaveLength(1));
    expect(rig.program.callsOf('programmer.highlight')[0]?.input).toEqual({ on: true });
  });
});

describe('actions on a cue', () => {
  function withCue(rig: Rig) {
    const [a, b] = [rig.fixtures[0]?.id ?? '', rig.fixtures[1]?.id ?? ''];
    const list = makeCuelist(1, 'Worship', (id) => [
      makeCue(id, '1', {
        values: {
          [a]: { Dimmer: raw(1), ColorAdd_R: raw(0.5) },
          [b]: { Dimmer: raw(0.4) },
        },
      }),
    ]);
    rig.program.cuelists = [list];
    const cue = list.cues[0];
    rig.program.on('cue.setValues', () => ({ cue, applied: [a], skipped: [] }));
    rig.program.on('cue.pasteValues', () => ({ cues: [cue], applied: 2, skipped: [] }));
    return { list, cue, a, b };
  }

  it('Release removes the selected fixtures values from the cue with cue.setValues', async () => {
    const user = userEvent.setup();
    const rig = setup();
    const { list, cue, a } = withCue(rig);
    mount(rig);
    editTarget.setCues(list.id, [cue?.id ?? '']);
    fixtureSelection.set([a]);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    // The cue arrives with its cuelist: the menu item is usable once it did.
    await waitFor(async () =>
      expect(await item('Release')).not.toHaveAttribute('aria-disabled', 'true'),
    );
    await user.click(await item('Release'));
    await waitFor(() => expect(rig.program.callsOf('cue.setValues')).toHaveLength(1));
    const input = rig.program.callsOf('cue.setValues')[0]?.input;
    expect(input?.['cueId']).toBe(cue?.id);
    expect(input?.['fixtureIds']).toEqual([a]);
    expect([...((input?.['release'] as string[]) ?? [])].sort()).toEqual(['ColorAdd_R', 'Dimmer']);
    // Nothing went to Live.
    expect(rig.program.callsOf('programmer.clear')).toHaveLength(0);
  });

  it('Home ▸ Intensity is one cue.pasteValues, and never touches Live', async () => {
    const user = userEvent.setup();
    const rig = setup();
    const { list, cue, a, b } = withCue(rig);
    mount(rig);
    editTarget.setCues(list.id, [cue?.id ?? '']);
    fixtureSelection.set([a, b]);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    await waitFor(async () =>
      expect(await item('Home')).not.toHaveAttribute('aria-disabled', 'true'),
    );
    await user.click(await item('Home'));
    await user.click(await item('Intensity'));
    await waitFor(() => expect(rig.program.callsOf('cue.pasteValues')).toHaveLength(1));
    expect(rig.program.callsOf('cue.pasteValues')[0]?.input).toEqual({
      cueIds: [cue?.id],
      values: { [a]: { Dimmer: raw(0) }, [b]: { Dimmer: raw(0) } },
    });
    expect(rig.program.callsOf('programmer.setValues')).toHaveLength(0);
    expect(await screen.findByText(/Sent 2 fixtures home \(intensity\) in Cue 1/)).toBeVisible();
  });
});

describe('Fan', () => {
  const ids = (rig: Rig) => rig.fixtures.map((f) => f.id);

  it('is disabled with one fixture selected, with the reason', async () => {
    const rig = setup();
    mount(rig);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    const fan = await item('Fan…');
    expect(fan).toHaveAttribute('aria-disabled', 'true');
    expect(fan).toHaveAttribute('title', 'Select at least two fixtures first.');
  });

  it('fans intensity over the selection in one programmer.setValues, with a preview', async () => {
    const user = userEvent.setup();
    const rig = setup();
    mount(rig);
    const [a, b, , d] = ids(rig);
    fixtureSelection.set([d ?? '', a ?? '', b ?? '']);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    await user.click(await item('Fan…'));
    const dialog = await screen.findByRole('dialog', { name: 'Fan' });
    // Intensity first; 0 to 100 percent, linear, in selection order (4, 1, 2).
    const preview = within(dialog).getByTestId('fan-preview');
    expect(
      within(preview)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['4 · Fixture 40%', '1 · Fixture 150%', '2 · Fixture 2100%']);
    await user.click(within(dialog).getByRole('radio', { name: /From center/ }));
    expect(
      within(preview)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['4 · Fixture 4100%', '1 · Fixture 10%', '2 · Fixture 2100%']);
    await user.click(within(dialog).getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(rig.program.callsOf('programmer.setValues')).toHaveLength(1));
    expect(rig.program.callsOf('programmer.setValues')[0]?.input).toEqual({
      values: {
        [d ?? '']: { Dimmer: raw(1) },
        [a ?? '']: { Dimmer: raw(0) },
        [b ?? '']: { Dimmer: raw(1) },
      },
    });
    expect(await screen.findByText(/Fanned intensity across 3 fixtures in Live/)).toBeVisible();
  });

  it('fans color between two colors', async () => {
    const user = userEvent.setup();
    const rig = setup();
    mount(rig);
    const [a, b] = ids(rig);
    fixtureSelection.set([a ?? '', b ?? '']);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    await user.click(await item('Fan…'));
    const dialog = await screen.findByRole('dialog', { name: 'Fan' });
    await user.selectOptions(within(dialog).getByRole('combobox'), 'Color');
    await user.click(within(dialog).getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(rig.program.callsOf('programmer.setValues')).toHaveLength(1));
    const values = rig.program.callsOf('programmer.setValues')[0]?.input['values'] as Record<
      string,
      Record<string, { kind: string; color: { r: number; b: number } }>
    >;
    expect(values[a ?? '']?.['Color']?.color).toMatchObject({ r: 1, b: 0 });
    expect(values[b ?? '']?.['Color']?.color).toMatchObject({ r: 0, b: 1 });
  });

  it('into a cue it is one cue.pasteValues and never touches Live', async () => {
    const user = userEvent.setup();
    const rig = setup();
    const [a, b] = ids(rig);
    const list = makeCuelist(1, 'Worship', (id) => [
      makeCue(id, '1', { values: { [a ?? '']: { Dimmer: raw(1) } } }),
    ]);
    rig.program.cuelists = [list];
    const cue = list.cues[0];
    rig.program.on('cue.pasteValues', () => ({ cues: [cue], applied: 2, skipped: [] }));
    mount(rig);
    editTarget.setCues(list.id, [cue?.id ?? '']);
    fixtureSelection.set([a ?? '', b ?? '']);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    await waitFor(async () =>
      expect(await item('Fan…')).not.toHaveAttribute('aria-disabled', 'true'),
    );
    await user.click(await item('Fan…'));
    const dialog = await screen.findByRole('dialog', { name: 'Fan' });
    await user.click(within(dialog).getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(rig.program.callsOf('cue.pasteValues')).toHaveLength(1));
    expect(rig.program.callsOf('cue.pasteValues')[0]?.input).toEqual({
      cueIds: [cue?.id],
      values: { [a ?? '']: { Dimmer: raw(0) }, [b ?? '']: { Dimmer: raw(1) } },
    });
    expect(rig.program.callsOf('programmer.setValues')).toHaveLength(0);
  });

  it('fans pan in degrees when the profiles state the travel', async () => {
    const user = userEvent.setup();
    const rig = setup();
    const heads = fixtureProfileSchema.parse({
      id: newId<FixtureProfileId>(),
      manufacturer: 'Acme',
      model: 'Head',
      shortName: 'Head',
      source: 'user',
      physical: { panRangeDeg: 540, tiltRangeDeg: 270 },
      modes: [
        {
          id: newId<FixtureModeId>(),
          name: 'Std',
          footprint: 2,
          channels: [
            { offset: 0, attribute: 'Pan' },
            { offset: 1, attribute: 'Tilt' },
          ],
        },
      ],
    });
    rig.program.rig.profiles = [heads];
    rig.program.rig.fixtures = [makeFixture(heads, 1), makeFixture(heads, 2)];
    rig.fixtures = rig.program.rig.fixtures;
    mount(rig);
    const [a, b] = ids(rig);
    fixtureSelection.set([a ?? '', b ?? '']);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    await user.click(await item('Fan…'));
    const dialog = await screen.findByRole('dialog', { name: 'Fan' });
    expect(within(dialog).getByRole('combobox')).toHaveValue('Pan');
    // -90 to 90 degrees from the center of 540 degrees of travel.
    expect(within(dialog).getByTestId('fan-preview')).toHaveTextContent('-90°');
    await user.click(within(dialog).getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(rig.program.callsOf('programmer.setValues')).toHaveLength(1));
    const values = rig.program.callsOf('programmer.setValues')[0]?.input['values'] as Record<
      string,
      Record<string, { value: number }>
    >;
    expect(values[a ?? '']?.['Pan']?.value).toBeCloseTo(0.5 - 90 / 540, 9);
    expect(values[b ?? '']?.['Pan']?.value).toBeCloseTo(0.5 + 90 / 540, 9);
  });
});

describe('paste', () => {
  const colorOnly = (rig: Rig) => {
    const [a, b] = [rig.fixtures[0]?.id ?? '', rig.fixtures[1]?.id ?? ''];
    fixtureClipboard.set('user-admin', {
      values: {
        [a]: {
          Dimmer: raw(1),
          ColorAdd_R: raw(0.5),
          Color: { kind: 'color', color: { r: 1, g: 0, b: 0, whiteBoost: false } },
        },
      } as never,
      effects: [],
      fixtureIds: [a],
      profiles: { [a]: par.id },
      exact: false,
      source: { kind: 'live' },
    });
    fixtureSelection.set([b]);
  };

  it('Paste puts the clip into Live with the same toast as Ctrl+V', async () => {
    const user = userEvent.setup();
    const rig = setup();
    colorOnly(rig);
    mount(rig);
    fireEvent.contextMenu(await screen.findByTestId('row-2'));
    await user.click(await item('PasteCtrl+V'));
    await waitFor(() => expect(rig.program.callsOf('programmer.setValues')).toHaveLength(1));
    expect(await screen.findByText('Pasted 3 values into Live')).toBeVisible();
  });

  it('Paste special with only Color ticked pastes just the color', async () => {
    const user = userEvent.setup();
    const rig = setup();
    colorOnly(rig);
    mount(rig);
    fireEvent.contextMenu(await screen.findByTestId('row-2'));
    await user.click(await item('Paste special…'));
    const dialog = await screen.findByRole('dialog', { name: 'Paste Special' });
    await user.click(within(dialog).getByRole('button', { name: 'Select none' }));
    await user.click(within(dialog).getByRole('checkbox', { name: 'Color' }));
    await user.click(within(dialog).getByRole('button', { name: 'Paste' }));
    await waitFor(() => expect(rig.program.callsOf('programmer.setValues')).toHaveLength(1));
    expect(rig.program.callsOf('programmer.setValues')[0]?.input).toEqual({
      values: {
        [rig.fixtures[1]?.id ?? '']: {
          ColorAdd_R: raw(0.5),
          Color: { kind: 'color', color: { r: 1, g: 0, b: 0, whiteBoost: false } },
        },
      },
    });
  });
});

describe('groups', () => {
  function withGroups(rig: Rig) {
    const [a, b, c] = rig.fixtures.map((f) => f.id);
    rig.program.groups = [
      makeGroup(1, 'Front', [a, b] as never),
      makeGroup(2, 'Back', [c] as never),
      makeGroup(3, 'All pars', [a, b, rig.fixtures[3]?.id] as never),
    ];
    rig.program.on('group.update', (input) => ({
      ...rig.program.groups.find((g) => g.id === input['groupId']),
      members: input['members'],
    }));
  }

  it('Add to group appends the selection in order and skips fixtures already in it', async () => {
    const user = userEvent.setup();
    const rig = setup();
    withGroups(rig);
    mount(rig);
    const [a, , c] = rig.fixtures.map((f) => f.id);
    fixtureSelection.set([c, a] as never);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    await user.click(await item('Add to group'));
    await user.click(await item('1 · Front'));
    await waitFor(() => expect(rig.program.callsOf('group.update')).toHaveLength(1));
    expect(rig.program.callsOf('group.update')[0]?.input).toEqual({
      groupId: rig.program.groups[0]?.id,
      members: [a, rig.fixtures[1]?.id, c].map((fixtureId) => ({ fixtureId })),
    });
    expect(await screen.findByText('Added 1 fixture to Front')).toBeVisible();
  });

  it('Remove from group lists only groups that hold a selected fixture', async () => {
    const user = userEvent.setup();
    const rig = setup();
    withGroups(rig);
    mount(rig);
    fixtureSelection.set([rig.fixtures[2]?.id ?? '']);
    fireEvent.contextMenu(await screen.findByTestId('row-3'));
    await user.click(await item('Remove from group'));
    expect(await item('2 · Back')).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: '1 · Front' })).not.toBeInTheDocument();
    await user.click(await item('2 · Back'));
    await waitFor(() => expect(rig.program.callsOf('group.update')).toHaveLength(1));
    expect(rig.program.callsOf('group.update')[0]?.input).toEqual({
      groupId: rig.program.groups[1]?.id,
      members: [],
    });
  });

  it("with nested groups the menu acts on a group's own fixtures only", async () => {
    const user = userEvent.setup();
    const rig = setup();
    withGroups(rig);
    const [a, b, c] = rig.fixtures.map((f) => f.id);
    const front = rig.program.groups[0];
    // "Wide" holds fixture c directly and the group Front (fixtures a and b).
    rig.program.groups = [
      ...rig.program.groups,
      {
        ...makeGroup(4, 'Wide', [c] as never),
        members: [{ fixtureId: c }, { groupId: front?.id }],
      } as never,
    ];
    mount(rig);
    // Fixture a is only inside Front, which is inside Wide: Wide does not list it itself.
    fixtureSelection.set([a ?? '']);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    await user.click(await item('Remove from group'));
    expect(await item('1 · Front')).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: '4 · Wide' })).not.toBeInTheDocument();
    await user.keyboard('{Escape}{Escape}');
    // Adding a to Wide appends it as a fixture member after the group, keeping the group.
    fixtureSelection.set([a ?? '']);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    await user.click(await item('Add to group'));
    await user.click(await item('4 · Wide'));
    await waitFor(() => expect(rig.program.callsOf('group.update')).toHaveLength(1));
    expect(rig.program.callsOf('group.update')[0]?.input).toEqual({
      groupId: rig.program.groups[3]?.id,
      members: [{ fixtureId: c }, { groupId: front?.id }, { fixtureId: a }],
    });
    expect(b).toBeDefined();
  });

  it('Create group opens the Create group dialog for the selection', async () => {
    const user = userEvent.setup();
    const rig = setup();
    mount(rig);
    fixtureSelection.set(rig.fixtures.slice(0, 3).map((f) => f.id));
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    await user.click(await item('Create group…'));
    await screen.findByRole('dialog', { name: 'Create group' });
    expect(screen.getByText('Create a group from the 3 selected fixtures.')).toBeVisible();
  });
});

describe('Select', () => {
  it('Odd keeps the 1st, 3rd, ... of the selection order', async () => {
    const user = userEvent.setup();
    const rig = setup();
    mount(rig);
    const ids = [3, 0, 1, 2].map((i) => rig.fixtures[i]?.id ?? '');
    fixtureSelection.set(ids);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    await user.click(await item('Select'));
    await user.click(await item('Odd'));
    expect(fixtureSelection.get()).toEqual([ids[0], ids[2]]);
  });

  it('Same type adds the other fixtures with the same profile', async () => {
    const user = userEvent.setup();
    const rig = setup();
    mount(rig);
    fixtureSelection.set([rig.fixtures[1]?.id ?? '']);
    fireEvent.contextMenu(await screen.findByTestId('row-2'));
    await user.click(await item('Select'));
    await user.click(await item('Same type'));
    expect(fixtureSelection.get()).toEqual([
      rig.fixtures[1]?.id,
      rig.fixtures[0]?.id,
      rig.fixtures[3]?.id,
    ]);
  });

  it('Invert selects every other fixture; Clear empties the selection', async () => {
    const user = userEvent.setup();
    const rig = setup();
    mount(rig);
    fixtureSelection.set([rig.fixtures[0]?.id ?? '']);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    await user.click(await item('Select'));
    await user.click(await item('Invert selection'));
    expect(fixtureSelection.get()).toEqual(rig.fixtures.slice(1).map((f) => f.id));
    fireEvent.contextMenu(await screen.findByTestId('row-2'));
    await user.click(await item('Select'));
    await user.click(await item('Clear selection'));
    expect(fixtureSelection.get()).toEqual([]);
  });

  it('Odd is disabled for a single fixture, with the reason', async () => {
    const user = userEvent.setup();
    const rig = setup();
    mount(rig);
    fireEvent.contextMenu(await screen.findByTestId('row-1'));
    await user.click(await item('Select'));
    const odd = await item('Odd');
    expect(odd).toHaveAttribute('aria-disabled', 'true');
    expect(odd).toHaveAttribute('title', 'Select at least two fixtures first.');
  });
});
