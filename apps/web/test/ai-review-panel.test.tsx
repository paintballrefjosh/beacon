import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiReviewTabBadge, aiReviewPanel } from '../src/panels/ai-review.js';
import { PanelOpenerContext } from '../src/panels/open-panel.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { planPreviewRequest } from '../src/state/plan-preview-request.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';
import { makeFixture, makeProfile } from './rig-helpers.js';
import { raw, reviewedCue } from './review-helpers.js';

const AiReviewPanel = aiReviewPanel.component;
const panelProps = {} as PanelProps;

const profile = makeProfile();
const mk = (number: number, name: string) =>
  makeFixture(profile, { number, name, universe: 1, address: number * 10, modeIndex: 1 });
const front1 = mk(1, 'Front 1');
const front2 = mk(2, 'Front 2');

function setup() {
  const program = new FakeProgram();
  program.rig.profiles = [profile];
  program.rig.fixtures = [front1, front2];
  program.cuelists = [
    makeCuelist(1, 'Worship Set', (id) => {
      const before = makeCue(id, '5', {
        name: 'Bridge',
        values: { [front1.id]: { Dimmer: raw(0.2) } },
      });
      return [
        makeCue(id, '4', { name: 'Verse' }),
        // An AI changed cue 5: dimmer 20% -> 80%, plus a new color and a renamed cue.
        {
          ...reviewedCue(
            id,
            '5',
            {
              name: 'Bridge (warmer)',
              values: { [front1.id]: { Dimmer: raw(0.8), ColorAdd_R: raw(1) } },
            },
            before,
          ),
          id: before.id,
        },
        // An AI created cue 6.
        reviewedCue(
          id,
          '6',
          {
            name: 'Quiet blue',
            values: { [front1.id]: { Dimmer: raw(1) }, [front2.id]: { ColorAdd_R: raw(0.5) } },
          },
          null,
        ),
      ];
    }),
    makeCuelist(2, 'Offering', (id) => [
      reviewedCue(id, '1', { name: 'Plates', values: { [front2.id]: { Dimmer: raw(0.6) } } }, null),
    ]),
  ];
  return program;
}

beforeEach(() => {
  cueFocus.clear();
  planPreviewRequest.clear();
});
afterEach(() => {
  planPreviewRequest.clear();
});

const itemButton = (cue: string) =>
  document.querySelector<HTMLElement>(
    `ul[aria-label="AI changes waiting for review"] [data-cue="${cue}"]`,
  );

describe('AI Review panel', () => {
  it('lists pending AI changes with cue, cuelist, AI name and new/changed kind', async () => {
    renderProgram(<AiReviewPanel {...panelProps} />, { program: setup() });
    const list = await screen.findByRole('list', { name: 'AI changes waiting for review' });
    expect(within(list).getAllByRole('button')).toHaveLength(3);
    expect(screen.getByRole('status')).toHaveTextContent('3 AI changes to review');
    const changed = itemButton('5');
    expect(changed).toHaveTextContent('Changed cue');
    expect(changed).toHaveTextContent('Bridge (warmer)');
    expect(changed).toHaveTextContent('1 Worship Set');
    expect(changed).toHaveTextContent('AI assistant');
    expect(itemButton('6')).toHaveTextContent('New cue');
    expect(itemButton('1')).toHaveTextContent('2 Offering');
    // A cue nobody reviews is not listed.
    expect(itemButton('4')).toBeNull();
  });

  it('shows an empty state that explains how AI changes show up', async () => {
    const program = new FakeProgram();
    program.cuelists = [makeCuelist(1, 'Worship Set', (id) => [makeCue(id, '1')])];
    renderProgram(<AiReviewPanel {...panelProps} />, { program });
    const empty = await screen.findByTestId('review-empty');
    expect(empty).toHaveTextContent('Nothing to review');
    expect(empty).toHaveTextContent(/When an AI assistant records or changes a cue/);
    expect(screen.getByRole('button', { name: /Approve all/ })).toBeDisabled();
  });

  it('selecting an item focuses its cue for the Cue Sheet, Cue Editor and plan', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<AiReviewPanel {...panelProps} />, { program });
    await screen.findByRole('list', { name: 'AI changes waiting for review' });
    const cue6 = program.cuelists[0]?.cues[2];
    await user.click(itemButton('6') as HTMLElement);
    expect(cueFocus.get()).toEqual({ cuelistId: program.cuelists[0]?.id, cueId: cue6?.id });
    expect(itemButton('6')).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows before and after per fixture attribute for a changed cue', async () => {
    const user = userEvent.setup();
    renderProgram(<AiReviewPanel {...panelProps} />, { program: setup() });
    await screen.findByRole('list', { name: 'AI changes waiting for review' });
    await user.click(itemButton('5') as HTMLElement);
    const diff = await screen.findByTestId('review-diff');
    await within(diff).findByText(/changed this cue/);
    const dimmer = diff.querySelector<HTMLElement>('tr[data-attribute="Dimmer"]');
    expect(dimmer).toHaveTextContent('1 Front 1');
    expect(dimmer?.querySelector('[data-column="before"]')).toHaveTextContent('20%');
    expect(dimmer?.querySelector('[data-column="after"]')).toHaveTextContent('80%');
    const added = diff.querySelector<HTMLElement>('tr[data-attribute="ColorAdd_R"]');
    expect(added).toHaveAttribute('data-kind', 'added');
    expect(added?.querySelector('[data-column="before"]')).toHaveTextContent('—');
    // The rename is a changed setting.
    const name = diff.querySelector<HTMLElement>('tr[data-field="name"]');
    expect(name).toHaveTextContent('Bridge');
    expect(name).toHaveTextContent('Bridge (warmer)');
  });

  it('shows the full look of a new cue', async () => {
    const user = userEvent.setup();
    renderProgram(<AiReviewPanel {...panelProps} />, { program: setup() });
    await screen.findByRole('list', { name: 'AI changes waiting for review' });
    await user.click(itemButton('6') as HTMLElement);
    const diff = await screen.findByTestId('review-diff');
    await within(diff).findByText(/created this cue/);
    expect(within(diff).queryByRole('columnheader', { name: 'Before' })).not.toBeInTheDocument();
    expect(diff.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(diff).toHaveTextContent('100%');
    expect(diff).toHaveTextContent('50%');
  });

  it('Approve sends cue.approve for that cue and removes it from the list', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<AiReviewPanel {...panelProps} />, { program });
    await screen.findByRole('list', { name: 'AI changes waiting for review' });
    await user.click(itemButton('6') as HTMLElement);
    await user.click(await screen.findByRole('button', { name: 'Approve Cue 6' }));
    await waitFor(() => expect(program.callsOf('cue.approve')).toHaveLength(1));
    expect(program.callsOf('cue.approve')[0]?.input).toEqual({
      cuelistId: program.cuelists[0]?.id,
      cueIds: [program.cuelists[0]?.cues[2]?.id],
    });
    await waitFor(() => expect(itemButton('6')).toBeNull());
    expect(await screen.findByText('Approved Cue 6.')).toBeInTheDocument();
  });

  it('Reject sends cue.reject and says what happened to a new and a changed cue', async () => {
    const user = userEvent.setup();
    const program = setup();
    const [cue5, cue6] = [program.cuelists[0]?.cues[1]?.id, program.cuelists[0]?.cues[2]?.id];
    renderProgram(<AiReviewPanel {...panelProps} />, { program });
    await screen.findByRole('list', { name: 'AI changes waiting for review' });
    await user.click(itemButton('5') as HTMLElement);
    await user.click(await screen.findByRole('button', { name: 'Reject Cue 5' }));
    expect(
      await screen.findByText(/Rejected Cue 5: it is back the way it was/),
    ).toBeInTheDocument();
    await user.click(itemButton('6') as HTMLElement);
    await user.click(await screen.findByRole('button', { name: 'Reject Cue 6' }));
    expect(await screen.findByText(/Rejected Cue 6: the new cue was deleted/)).toBeInTheDocument();
    expect(program.callsOf('cue.reject').map((c) => c.input['cueIds'])).toEqual([[cue5], [cue6]]);
  });

  it('shows a failed verdict as an error and keeps the item', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('cue.approve', () => {
      throw new Error('Show Lock is on');
    });
    renderProgram(<AiReviewPanel {...panelProps} />, { program });
    await screen.findByRole('list', { name: 'AI changes waiting for review' });
    await user.click(await screen.findByRole('button', { name: 'Approve Cue 5' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(itemButton('5')).not.toBeNull();
  });

  it('Approve all asks first, then sends one command per cuelist', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<AiReviewPanel {...panelProps} />, { program });
    await screen.findByRole('list', { name: 'AI changes waiting for review' });
    await user.click(screen.getByRole('button', { name: 'Approve all (3)' }));
    const dialog = await screen.findByRole('dialog', { name: 'Approve all 3 AI changes?' });
    expect(program.callsOf('cue.approve')).toHaveLength(0);

    // Cancel: nothing is sent.
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(program.callsOf('cue.approve')).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Approve all (3)' }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Approve all' }),
    );
    await waitFor(() => expect(program.callsOf('cue.approve')).toHaveLength(2));
    const [first, second] = program.callsOf('cue.approve');
    expect(first?.input['cueIds']).toHaveLength(2);
    expect(second?.input['cueIds']).toHaveLength(1);
    expect(await screen.findByTestId('review-empty')).toBeInTheDocument();
  });

  it('"Preview this change" focuses the cue, asks the plan for Preview and opens it', async () => {
    const user = userEvent.setup();
    const program = setup();
    const open = vi.fn();
    renderProgram(
      <PanelOpenerContext.Provider value={open}>
        <AiReviewPanel {...panelProps} />
      </PanelOpenerContext.Provider>,
      { program },
    );
    await screen.findByRole('list', { name: 'AI changes waiting for review' });
    await user.click(itemButton('6') as HTMLElement);
    await user.click(await screen.findByRole('button', { name: 'Preview this change' }));
    expect(open).toHaveBeenCalledWith('plan2d');
    expect(cueFocus.get().cueId).toBe(program.cuelists[0]?.cues[2]?.id);
    expect(planPreviewRequest.get()).toEqual({
      cuelistId: program.cuelists[0]?.id,
      cueId: program.cuelists[0]?.cues[2]?.id,
    });
    // Previewing is a read: no command was sent.
    expect(program.calls).toHaveLength(0);
  });

  it('follows a pending cue focused in the Cue Sheet', async () => {
    const program = setup();
    renderProgram(<AiReviewPanel {...panelProps} />, { program });
    await screen.findByRole('list', { name: 'AI changes waiting for review' });
    cueFocus.focusCue(program.cuelists[1]?.id ?? '', program.cuelists[1]?.cues[0]?.id ?? '');
    await waitFor(() => expect(itemButton('1')).toHaveAttribute('aria-pressed', 'true'));
  });
});

describe('AI Review tab badge', () => {
  it('shows the pending count and nothing when there is none', async () => {
    const { unmount } = renderProgram(<AiReviewTabBadge />, { program: setup() });
    expect(await screen.findByTestId('ai-review-tab-badge')).toHaveTextContent('3');
    unmount();

    const program = new FakeProgram();
    program.cuelists = [makeCuelist(1, 'Worship Set', (id) => [makeCue(id, '1')])];
    renderProgram(<AiReviewTabBadge />, { program });
    await waitFor(() => expect(program.playbackPolls).toBeGreaterThanOrEqual(0));
    expect(screen.queryByTestId('ai-review-tab-badge')).not.toBeInTheDocument();
  });
});
