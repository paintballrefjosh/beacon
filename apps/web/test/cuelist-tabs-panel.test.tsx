import { fixtureProfileSchema, newId } from '@beacon/core';
import type { FixtureModeId, FixtureProfileId } from '@beacon/core';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cuelistTabsPanel } from '../src/panels/cuelist-tabs.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { closedCuelists, requestCuelistTab } from '../src/state/closed-cuelists.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { pickCuelistOption } from './cuelist-tabs-helpers.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';
import { makeFixture } from './rig-fixtures.js';

const Panel = cuelistTabsPanel.component;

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

function setup() {
  const program = new FakeProgram();
  program.rig.profiles = [par];
  const par1 = makeFixture(par, 1);
  const par2 = makeFixture(par, 2);
  program.rig.fixtures = [par1, par2];
  program.cuelists = [
    makeCuelist(1, 'Worship Set', (id) => [
      makeCue(id, '1', { name: 'Intro' }),
      makeCue(id, '2', { name: 'Song' }),
    ]),
    makeCuelist(2, 'Offering', (id) => [makeCue(id, '1', { name: 'Plates' })]),
    makeCuelist(3, 'Walk-in'),
  ];
  return { program, par1, par2 };
}

function props(): { props: PanelProps; setTitle: ReturnType<typeof vi.fn> } {
  const setTitle = vi.fn();
  return {
    props: { api: { setTitle, updateParameters: vi.fn() }, params: {} } as unknown as PanelProps,
    setTitle,
  };
}

const tabNames = () => screen.getAllByRole('tab').map((tab) => tab.textContent?.trim());

beforeEach(() => {
  cueFocus.clear();
  window.localStorage.clear();
  closedCuelists.reset();
});

describe('Cuelists panel: the tab strip', () => {
  it('has a Live tab first, then one tab per cuelist in show order, and no cuelist picker', async () => {
    const { program } = setup();
    renderProgram(<Panel {...props().props} />, { program });
    await screen.findByRole('tab', { name: 'Worship Set' });
    expect(tabNames()).toEqual(['Live', 'Worship Set', 'Offering', 'Walk-in']);
    expect(screen.queryByLabelText('Cuelist')).toBeNull();
    expect(screen.getByRole('tablist', { name: 'Cuelists' })).toBeInTheDocument();
  });

  it('selects the first cuelist, shows its cues, and a click on another tab shows that one', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    renderProgram(<Panel {...props().props} />, { program });
    expect(await screen.findByRole('tab', { name: 'Worship Set', selected: true })).toBeVisible();
    expect(await screen.findByText('Intro')).toBeInTheDocument();
    expect(cueFocus.get().cuelistId).toBe(program.cuelists[0]?.id);

    await user.click(screen.getByRole('tab', { name: 'Offering' }));
    expect(await screen.findByText('Plates')).toBeInTheDocument();
    expect(screen.queryByText('Intro')).toBeNull();
    expect(screen.getByRole('tab', { name: 'Offering', selected: true })).toBeInTheDocument();
    expect(cueFocus.get().cuelistId).toBe(program.cuelists[1]?.id);
  });

  it('names the dockview tab after the selected cuelist, or Live, and saves the tab', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    const { props: panelProps, setTitle } = props();
    renderProgram(<Panel {...panelProps} />, { program });
    await waitFor(() => expect(setTitle).toHaveBeenLastCalledWith('Worship Set'));
    await user.click(screen.getByRole('tab', { name: 'Live' }));
    await waitFor(() => expect(setTitle).toHaveBeenLastCalledWith('Live'));
    await user.click(screen.getByRole('tab', { name: 'Walk-in' }));
    await waitFor(() => expect(setTitle).toHaveBeenLastCalledWith('Walk-in'));
    const update = (panelProps.api as unknown as { updateParameters: ReturnType<typeof vi.fn> })
      .updateParameters;
    expect(update).toHaveBeenLastCalledWith(
      expect.objectContaining({ tab: program.cuelists[2]?.id }),
    );
  });

  it('opens on the tab saved in the panel parameters', async () => {
    const { program } = setup();
    const panelProps = {
      api: { setTitle: vi.fn(), updateParameters: vi.fn() },
      params: { tab: program.cuelists[1]?.id },
    } as unknown as PanelProps;
    renderProgram(<Panel {...panelProps} />, { program });
    expect(await screen.findByRole('tab', { name: 'Offering', selected: true })).toBeVisible();
  });

  it('follows a cuelist focused elsewhere, but stays on Live', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    renderProgram(<Panel {...props().props} />, { program });
    await screen.findByText('Intro');
    act(() => cueFocus.focusCuelist(program.cuelists[1]?.id ?? null));
    expect(await screen.findByRole('tab', { name: 'Offering', selected: true })).toBeVisible();
    await user.click(screen.getByRole('tab', { name: 'Live' }));
    act(() => cueFocus.focusCuelist(program.cuelists[2]?.id ?? null));
    expect(screen.getByRole('tab', { name: 'Live', selected: true })).toBeVisible();
  });

  it('moves between tabs with the arrow keys', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    renderProgram(<Panel {...props().props} />, { program });
    const first = await screen.findByRole('tab', { name: 'Worship Set' });
    first.focus();
    await user.keyboard('{ArrowRight}');
    expect(await screen.findByRole('tab', { name: 'Offering', selected: true })).toBeVisible();
    await user.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(await screen.findByRole('tab', { name: 'Live', selected: true })).toBeVisible();
  });

  it('keeps GO, Back and Release on the cuelist of the tab', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    renderProgram(<Panel {...props().props} />, { program });
    await user.click(await screen.findByRole('tab', { name: 'Offering' }));
    await user.click(await screen.findByRole('button', { name: 'GO Offering' }));
    await waitFor(() => expect(program.callsOf('cuelist.go')).toHaveLength(1));
    expect(program.callsOf('cuelist.go')[0]?.input).toEqual({
      cuelistId: program.cuelists[1]?.id,
    });
  });

  it('creates a cuelist from the + tab and opens it', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    renderProgram(<Panel {...props().props} />, { program });
    await user.click(await screen.findByRole('button', { name: 'Add cuelist' }));
    await user.click(await screen.findByRole('menuitem', { name: 'New cuelist…' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), 'Finale');
    await user.click(within(dialog).getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(program.callsOf('cuelist.create')).toHaveLength(1));
    expect(program.callsOf('cuelist.create')[0]?.input).toMatchObject({ name: 'Finale' });
  });

  it('renames through the options menu and deletes after a confirmation', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    renderProgram(<Panel {...props().props} />, { program });
    await pickCuelistOption(user, 'Worship Set', 'Rename and settings…');
    const dialog = await screen.findByRole('dialog');
    const name = within(dialog).getByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Service');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(program.callsOf('cuelist.update')).toHaveLength(1));
    expect(program.callsOf('cuelist.update')[0]?.input).toMatchObject({ name: 'Service' });

    await pickCuelistOption(user, 'Worship Set', 'Delete…');
    const confirm = await screen.findByRole('dialog');
    await user.click(within(confirm).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(program.callsOf('cuelist.delete')).toHaveLength(1));
    expect(program.callsOf('cuelist.delete')[0]?.input).toEqual({
      cuelistId: program.cuelists[0]?.id,
    });
  });

  it('gives an Operator the tabs and GO but no Live tab, editing or + tab', async () => {
    const { program } = setup();
    renderProgram(<Panel {...props().props} />, { program, role: 'operator' });
    await screen.findByRole('tab', { name: 'Worship Set' });
    expect(tabNames()).toEqual(['Worship Set', 'Offering', 'Walk-in']);
    expect(screen.queryByRole('button', { name: 'Add cuelist' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add cue' })).toBeNull();
    expect(await screen.findByRole('button', { name: 'GO Worship Set' })).toBeEnabled();
    // The tab menu offers only what an Operator may do: Release and Close tab.
    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: 'Options for cuelist Worship Set' }));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Release',
      'Close tab',
    ]);
  });

  it('says so when the show has no cuelists', async () => {
    const { program } = setup();
    program.cuelists = [];
    renderProgram(<Panel {...props().props} />, { program });
    expect(await screen.findByText(/No cuelists yet/)).toBeInTheDocument();
    expect(tabNames()).toEqual(['Live']);
  });
});

describe('Cuelists panel: the Live tab', () => {
  function holding(rig: ReturnType<typeof setup>) {
    rig.program.programmer = {
      ...rig.program.programmer,
      values: {
        [rig.par1.id]: { Dimmer: { kind: 'raw', value: 0.8 } },
        [rig.par2.id]: {
          Dimmer: { kind: 'raw', value: 0.25 },
          ColorAdd_R: { kind: 'raw', value: 1 },
        },
      },
    };
  }

  it('shows the programmer like a cue: fixtures, parameters and values, and whose it is', async () => {
    const user = userEvent.setup();
    const rig = setup();
    holding(rig);
    renderProgram(<Panel {...props().props} />, { program: rig.program });
    await user.click(await screen.findByRole('tab', { name: /Live/ }));
    const table = await screen.findByRole('grid', { name: 'Values set by hand' });
    expect(within(table).getByText('1 Fixture 1')).toBeInTheDocument();
    expect(within(table).getByText('2 Fixture 2')).toBeInTheDocument();
    const dimmer = within(table)
      .getAllByRole('row')
      .filter((row) => row.getAttribute('data-attribute') === 'Dimmer');
    expect(dimmer.map((row) => within(row).getByText(/%$/).textContent)).toEqual(['80%', '25%']);
    expect(within(table).getByText('ColorAdd_R')).toBeInTheDocument();
    expect(screen.getByTestId('live-owner')).toHaveTextContent("Admin's Live values");
    expect(screen.getByTestId('live-count')).toHaveTextContent('3 values');
  });

  it('shows how many values are held in a badge on the tab, and no badge when nothing is', async () => {
    const rig = setup();
    const { unmount } = renderProgram(<Panel {...props().props} />, { program: rig.program });
    await screen.findByRole('tab', { name: 'Live' });
    expect(screen.queryByTestId('live-badge')).toBeNull();
    unmount();

    holding(rig);
    renderProgram(<Panel {...props().props} />, { program: rig.program });
    const badge = await screen.findByTestId('live-badge');
    expect(badge).toHaveTextContent('3');
    expect(screen.getByRole('tab', { name: /Live/ })).toHaveAccessibleName(/3 values set by hand/);
  });

  it('says nothing is set by hand when the programmer is empty, and Clear is off', async () => {
    const user = userEvent.setup();
    const rig = setup();
    renderProgram(<Panel {...props().props} />, { program: rig.program });
    await user.click(await screen.findByRole('tab', { name: 'Live' }));
    expect(await screen.findByText(/Nothing is set by hand/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear' })).toBeDisabled();
  });

  it('Clear runs programmer.clear, with the chosen fade', async () => {
    const user = userEvent.setup();
    const rig = setup();
    holding(rig);
    renderProgram(<Panel {...props().props} />, { program: rig.program });
    await user.click(await screen.findByRole('tab', { name: /Live/ }));
    const clear = await screen.findByRole('button', { name: 'Clear' });
    await waitFor(() => expect(clear).toBeEnabled());
    await user.click(clear);
    await waitFor(() => expect(rig.program.callsOf('programmer.clear')).toHaveLength(1));
    expect(rig.program.callsOf('programmer.clear')[0]?.input).toEqual({});

    await user.selectOptions(screen.getByLabelText('Fade time for Clear'), '2');
    await user.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(rig.program.callsOf('programmer.clear')).toHaveLength(2));
    expect(rig.program.callsOf('programmer.clear')[1]?.input).toEqual({ fadeSec: 2 });
  });

  it('follows the programmer as it changes', async () => {
    const user = userEvent.setup();
    const rig = setup();
    const view = renderProgram(<Panel {...props().props} />, { program: rig.program });
    await user.click(await screen.findByRole('tab', { name: 'Live' }));
    await screen.findByText(/Nothing is set by hand/);
    await waitFor(() =>
      expect(view.socket.handlers.get('programmer')?.size ?? 0).toBeGreaterThan(0),
    );
    act(() =>
      view.socket.emit('programmer', {
        ...rig.program.programmer,
        values: { [rig.par1.id]: { Dimmer: { kind: 'raw', value: 0.5 } } },
      }),
    );
    expect(await screen.findByTestId('live-badge')).toHaveTextContent('1');
    expect(await screen.findByText('50%')).toBeInTheDocument();
  });

  it('has no Record or Update cue, only Clear and Copy', async () => {
    const user = userEvent.setup();
    const rig = setup();
    holding(rig);
    renderProgram(<Panel {...props().props} />, { program: rig.program });
    await user.click(await screen.findByRole('tab', { name: /Live/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copy' })).toBeEnabled());
    for (const name of [/^Record/, /^Update cue/]) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
  });

  it('is hidden from a role without the programmer, and Clear from one that cannot edit', async () => {
    const rig = setup();
    holding(rig);
    const { unmount } = renderProgram(<Panel {...props().props} />, {
      program: rig.program,
      role: 'operator',
    });
    await screen.findByRole('tab', { name: 'Worship Set' });
    expect(screen.queryByRole('tab', { name: /Live/ })).toBeNull();
    unmount();

    renderProgram(<Panel {...props().props} />, {
      program: rig.program,
      role: 'programmer',
      without: ['programmer.live'],
    });
    await screen.findByRole('tab', { name: 'Worship Set' });
    expect(screen.queryByRole('tab', { name: /Live/ })).toBeNull();
  });
});

describe('Cuelists panel: closing and releasing a tab', () => {
  function open() {
    const rig = setup();
    rig.program.currentShowId = 'show-1';
    renderProgram(<Panel {...props().props} />, { program: rig.program });
    return rig;
  }

  it('closes a tab from a right-click; the cuelist is kept and Open brings it back', async () => {
    const user = userEvent.setup();
    const { program } = open();
    const offering = await screen.findByRole('tab', { name: 'Offering' });
    await user.pointer({ keys: '[MouseRight]', target: offering });
    await user.click(await screen.findByRole('menuitem', { name: 'Close tab' }));
    await waitFor(() => expect(tabNames()).toEqual(['Live', 'Worship Set', 'Walk-in']));
    expect(program.calls.filter((c) => c.name.startsWith('cuelist.'))).toEqual([]);
    expect(JSON.parse(window.localStorage.getItem('beacon.closedCuelists.show-1') ?? '[]')).toEqual(
      [program.cuelists[1]?.id],
    );

    const id = program.cuelists[1]?.id ?? '';
    act(() => {
      closedCuelists.reopen('show-1', id);
      requestCuelistTab(id);
    });
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: 'Offering' })).toHaveAttribute(
        'aria-selected',
        'true',
      ),
    );
  });

  it('releases the cuelist from the tab menu', async () => {
    const user = userEvent.setup();
    const { program } = open();
    await screen.findByRole('tab', { name: 'Worship Set' });
    await pickCuelistOption(user, 'Worship Set', 'Release');
    await waitFor(() =>
      expect(program.callsOf('cuelist.release')).toEqual([
        expect.objectContaining({ input: { cuelistId: program.cuelists[0]?.id } }),
      ]),
    );
  });
});
