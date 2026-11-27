import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { IDockviewPanelHeaderProps } from 'dockview-react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cueEditorPanel } from '../src/panels/cue-editor.js';
import { cuelistTabsPanel as cueSheetPanel } from '../src/panels/cuelist-tabs.js';
import { cuelistTabsPanel as cuelistsPanel } from '../src/panels/cuelist-tabs.js';
import { PanelOpenerContext } from '../src/panels/open-panel.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { fixtureSelection } from '../src/state/selection.js';
import { PanelTab } from '../src/workspace/panel-host.js';
import { TopBar } from '../src/workspace/top-bar.js';
import type { TopBarProps } from '../src/workspace/top-bar.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';
import { makeFixture, makeProfile } from './rig-helpers.js';
import { raw, reviewedCue } from './review-helpers.js';

const props = {} as PanelProps;
const profile = makeProfile();
const front = makeFixture(profile, { number: 1, name: 'Front 1', universe: 1, address: 10 });

function setup() {
  const program = new FakeProgram();
  program.rig.profiles = [profile];
  program.rig.fixtures = [front];
  program.cuelists = [
    makeCuelist(1, 'Worship Set', (id) => {
      const before = makeCue(id, '5', {
        name: 'Bridge',
        values: { [front.id]: { Dimmer: raw(0.2) } },
      });
      return [
        makeCue(id, '4', { name: 'Verse', values: { [front.id]: { Dimmer: raw(1) } } }),
        {
          ...reviewedCue(
            id,
            '5',
            { name: 'Bridge', values: { [front.id]: { Dimmer: raw(0.8) } } },
            before,
          ),
          id: before.id,
        },
        reviewedCue(id, '6', { name: 'Blue', values: { [front.id]: { Dimmer: raw(0.5) } } }, null),
      ];
    }),
    makeCuelist(2, 'Offering', (id) => [makeCue(id, '1')]),
  ];
  return program;
}

beforeEach(() => {
  cueFocus.clear();
  fixtureSelection.clear();
});

const row = (number: string) => {
  const found = document.querySelector<HTMLElement>(`[role="row"][data-number="${number}"]`);
  if (!found) throw new Error(`no row for cue ${number}`);
  return found;
};

describe('Cue Sheet pending AI cues', () => {
  it('marks pending cues with an AI badge whose tooltip says who and when', async () => {
    renderProgram(<cueSheetPanel.component {...props} />, { program: setup() });
    await screen.findByRole('grid', { name: 'Cues' });
    const badge = within(row('5')).getByTestId('ai-badge');
    expect(badge).toHaveTextContent('AI');
    expect(badge).toHaveAttribute('title', expect.stringContaining('Changed by AI assistant on'));
    expect(badge).toHaveAttribute('title', expect.stringContaining('Waiting for your approval'));
    expect(within(row('6')).getByTestId('ai-badge')).toHaveAttribute(
      'title',
      expect.stringContaining('Recorded by AI assistant on'),
    );
    expect(row('5')).toHaveAttribute('data-pending', 'true');
    // A normal cue has neither the badge nor the buttons.
    expect(within(row('4')).queryByTestId('ai-badge')).toBeNull();
    expect(within(row('4')).queryByRole('button', { name: /Approve/ })).toBeNull();
  });

  it('has inline Approve and Reject on the row that send the review commands', async () => {
    const user = userEvent.setup();
    const program = setup();
    const [, cue5, cue6] = program.cuelists[0]?.cues ?? [];
    renderProgram(<cueSheetPanel.component {...props} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.click(within(row('5')).getByRole('button', { name: 'Approve Cue 5' }));
    await waitFor(() => expect(program.callsOf('cue.approve')).toHaveLength(1));
    expect(program.callsOf('cue.approve')[0]?.input).toEqual({
      cuelistId: program.cuelists[0]?.id,
      cueIds: [cue5?.id],
    });
    // Pressing a button does not select the row (the first cue is the tab's default).
    expect(cueFocus.get().cueId).not.toBe(cue5?.id);

    await user.click(await within(row('6')).findByRole('button', { name: 'Reject Cue 6' }));
    await waitFor(() => expect(program.callsOf('cue.reject')).toHaveLength(1));
    expect(program.callsOf('cue.reject')[0]?.input['cueIds']).toEqual([cue6?.id]);
    // Rejecting a cue the AI created removes it; approving cue 5 cleared its badge.
    await waitFor(() => expect(document.querySelector('[data-number="6"]')).toBeNull());
    expect(within(row('5')).queryByTestId('ai-badge')).toBeNull();
  });

  it('has no review column and no badge when nothing is pending', async () => {
    const program = new FakeProgram();
    program.cuelists = [makeCuelist(1, 'Worship Set', (id) => [makeCue(id, '1', { name: 'A' })])];
    renderProgram(<cueSheetPanel.component {...props} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    expect(screen.queryByTestId('ai-badge')).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'AI review' })).toBeNull();
  });
});

describe('Cue Editor banner on a pending cue', () => {
  function focusCue5(program: FakeProgram) {
    const list = program.cuelists[0];
    cueFocus.focusCue(list?.id ?? '', list?.cues[1]?.id ?? '');
  }
  const dimmer = () => document.querySelector<HTMLElement>('[role="row"][data-attribute="Dimmer"]');

  it('says who changed the cue and has Approve, Reject and Preview', async () => {
    const user = userEvent.setup();
    const program = setup();
    focusCue5(program);
    const open = vi.fn();
    renderProgram(
      <PanelOpenerContext.Provider value={open}>
        <cueEditorPanel.component {...props} />
      </PanelOpenerContext.Provider>,
      { program },
    );
    const banner = await screen.findByRole('region', { name: 'AI change waiting for review' });
    expect(banner).toHaveTextContent('AI assistant changed this cue on');
    await user.click(within(banner).getByRole('button', { name: 'Preview this change' }));
    expect(open).toHaveBeenCalledWith('plan2d');
    await user.click(within(banner).getByRole('button', { name: 'Approve Cue 5' }));
    await waitFor(() => expect(program.callsOf('cue.approve')).toHaveLength(1));
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'AI change waiting for review' })).toBeNull(),
    );
  });

  it('"Show previous" swaps in the values from before, read only, and back', async () => {
    const user = userEvent.setup();
    const program = setup();
    focusCue5(program);
    renderProgram(<cueEditorPanel.component {...props} />, { program });
    await screen.findByRole('region', { name: 'AI change waiting for review' });
    await waitFor(() => expect(dimmer()).toHaveTextContent('80%'));
    expect(
      within(dimmer() as HTMLElement).getByRole('button', { name: /Edit value/ }),
    ).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Show previous' }));
    await waitFor(() => expect(dimmer()).toHaveTextContent('20%'));
    expect(
      within(dimmer() as HTMLElement).getByRole('button', { name: /Edit value/ }),
    ).toBeDisabled();
    expect(screen.getByText(/Showing how it was before/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Show current' }));
    await waitFor(() => expect(dimmer()).toHaveTextContent('80%'));
  });

  it('offers no "Show previous" for a cue the AI created, and no banner for a normal cue', async () => {
    const program = setup();
    const list = program.cuelists[0];
    cueFocus.focusCue(list?.id ?? '', list?.cues[2]?.id ?? '');
    const { unmount } = renderProgram(<cueEditorPanel.component {...props} />, { program });
    const banner = await screen.findByRole('region', { name: 'AI change waiting for review' });
    expect(banner).toHaveTextContent('AI assistant recorded this cue on');
    expect(within(banner).queryByRole('button', { name: /Show previous/ })).toBeNull();
    unmount();

    cueFocus.focusCue(list?.id ?? '', list?.cues[0]?.id ?? '');
    renderProgram(<cueEditorPanel.component {...props} />, { program });
    await screen.findByRole('grid');
    expect(screen.queryByRole('region', { name: 'AI change waiting for review' })).toBeNull();
  });
});

describe('Cuelists panel', () => {
  it('shows how many AI changes wait in each cuelist', async () => {
    renderProgram(<cuelistsPanel.component {...props} />, { program: setup() });
    const badge = await screen.findByTestId('cuelist-ai-badge');
    expect(badge).toHaveTextContent('AI 2');
    expect(badge).toHaveAttribute('title', '2 AI changes waiting for review in this cuelist');
    expect(screen.getAllByTestId('cuelist-ai-badge')).toHaveLength(1);
  });
});

const noop = () => undefined;
const topBarProps: TopBarProps = {
  theme: 'dark',
  onThemeChange: noop,
  onAddPanel: noop,
  layoutNames: [],
  onSaveLayoutAs: noop,
  onSwitchLayout: noop,
  onDeleteLayout: noop,
  onResetLayout: noop,
  onEnablePlacement: null,
  onOpenShortcuts: noop,
};

describe('top bar AI button', () => {
  it('shows "AI: 2 to review" while changes wait and opens the AI Review panel', async () => {
    const user = userEvent.setup();
    const open = vi.fn();
    renderProgram(
      <PanelOpenerContext.Provider value={open}>
        <TopBar {...topBarProps} />
      </PanelOpenerContext.Provider>,
      { program: setup() },
    );
    const button = await screen.findByRole('button', { name: 'AI: 2 to review' });
    await user.click(button);
    expect(open).toHaveBeenCalledWith('aiReview');
  });

  it('is absent when nothing is pending, and for a role that cannot edit cues', async () => {
    const empty = new FakeProgram();
    const { unmount } = renderProgram(<TopBar {...topBarProps} />, { program: empty });
    await screen.findByRole('button', { name: 'Add panel' });
    expect(screen.queryByRole('button', { name: /AI:/ })).toBeNull();
    unmount();

    renderProgram(<TopBar {...topBarProps} />, { program: setup(), role: 'operator' });
    await screen.findByRole('menubar');
    expect(screen.queryByRole('button', { name: /AI:/ })).toBeNull();
  });
});

describe('panel tab badge', () => {
  it('shows the pending count in the AI Review tab only', async () => {
    const tab = (component: string) =>
      ({
        api: {
          component,
          title: component,
          close: vi.fn(),
          onDidTitleChange: () => ({ dispose: () => undefined }),
        },
      }) as unknown as IDockviewPanelHeaderProps;
    renderProgram(
      <>
        <PanelTab {...tab('aiReview')} />
        <PanelTab {...tab('cuelistTabs')} />
      </>,
      { program: setup() },
    );
    const badge = await screen.findByTestId('ai-review-tab-badge');
    expect(badge).toHaveTextContent('2 AI changes to review');
    expect(screen.getAllByTestId('ai-review-tab-badge')).toHaveLength(1);
  });
});
