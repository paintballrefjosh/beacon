import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { proPresenterPanel } from '../src/panels/propresenter.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { makeCue, makeCuelist } from './program-helpers.js';
import { AMAZING_SLIDES, FakePP, makeConnection, makeTrigger, renderPP } from './pp-helpers.js';

const props = {} as PanelProps;
const Panel = proPresenterPanel.component;

function fakeWithShow(): FakePP {
  const fake = new FakePP();
  fake.m7.program.cuelists = [
    makeCuelist(1, 'Worship', (id) => ['1', '2', '3', '4', '5'].map((n) => makeCue(id, n))),
    makeCuelist(2, 'Sermon'),
  ];
  return fake;
}

async function ready(view: ReturnType<typeof renderPP>) {
  await waitFor(() =>
    expect(view.socket.handlers.get('propresenter')?.size ?? 0).toBeGreaterThan(0),
  );
}

function emit(view: ReturnType<typeof renderPP>, data: unknown) {
  act(() => view.socket.emit('propresenter', data));
}

async function openAddRule(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Add rule' }));
  return screen.findByRole('dialog');
}

describe('ProPresenter triggers panel', () => {
  it('is a program-level singleton panel', () => {
    expect(proPresenterPanel.id).toBe('propresenter');
    expect(proPresenterPanel.permission).toBe('program.edit');
    expect(proPresenterPanel.singleton).toBe(true);
  });

  it('lists the rules in plain language, in order', async () => {
    const fake = fakeWithShow();
    fake.connections = [makeConnection({ name: 'Sanctuary' })];
    const follow = makeTrigger({ order: 0 });
    const jump = makeTrigger({
      order: 1,
      name: 'Chorus lights',
      connectionId: fake.connections[0]?.id as never,
      match: {
        event: 'slide',
        presentation: { nameEquals: 'Amazing Grace' },
        slide: { index: 2 },
      },
      action: {
        kind: 'command',
        command: 'cuelist.jump',
        args: { cuelistNumber: 1, cueNumber: '4' },
      },
      continue: true,
    });
    fake.triggers = [follow, jump];
    renderPP(<Panel {...props} />, { fake });

    expect(await screen.findByTestId(`summary-${follow.id}`)).toHaveTextContent(
      'When Amazing Grace goes to any slide → follow the slides in Worship (slide 1 → cue 1, slide 2 → cue 2 …)',
    );
    expect(screen.getByTestId(`summary-${jump.id}`)).toHaveTextContent(
      'When Amazing Grace goes to slide 3 (on Sanctuary) → GO cue 4 in Worship',
    );
    // The names are bold.
    const bold = within(screen.getByTestId(`summary-${jump.id}`)).getAllByText(
      (_text, element) => element?.tagName === 'STRONG',
    );
    expect(bold.map((element) => element.textContent)).toEqual([
      'Amazing Grace',
      'slide 3',
      'Sanctuary',
      '4',
      'Worship',
    ]);
    expect(screen.getByText('Chorus lights')).toBeInTheDocument();
    const items = screen
      .getAllByRole('listitem')
      .filter((li) => li.dataset['testid']?.startsWith('rule-'));
    expect(items.map((li) => li.dataset['testid'])).toEqual([
      `rule-${follow.id}`,
      `rule-${jump.id}`,
    ]);
    expect(screen.getByLabelText('Rule 2 continues to the next rules')).toBeChecked();
  });

  it('shows an empty hint and works without a connection', async () => {
    const fake = fakeWithShow();
    renderPP(<Panel {...props} />, { fake });
    expect(await screen.findByText(/No rules yet/)).toBeInTheDocument();
    expect(screen.getByText(/No ProPresenter connection yet/)).toBeInTheDocument();
  });

  it('shows when a rule last fired, and in red why it failed', async () => {
    const fake = fakeWithShow();
    fake.connections = [makeConnection()];
    const rule = makeTrigger();
    fake.triggers = [rule];
    const view = renderPP(<Panel {...props} />, { fake });
    const indicator = await screen.findByTestId(`fired-${rule.id}`);
    expect(indicator).toHaveAttribute('data-state', 'none');
    expect(indicator).toHaveTextContent('Has not fired yet');
    await ready(view);

    emit(view, {
      type: 'fired',
      connectionId: fake.connections[0]?.id,
      triggerId: rule.id,
      command: 'cuelist.jump',
      ok: true,
    });
    await waitFor(() => expect(indicator).toHaveAttribute('data-state', 'ok'));
    expect(indicator).toHaveTextContent(/^Fired /);

    emit(view, {
      type: 'fired',
      connectionId: fake.connections[0]?.id,
      triggerId: rule.id,
      command: 'cuelist.jump',
      ok: false,
      error: 'SHOW_LOCKED',
    });
    await waitFor(() => expect(indicator).toHaveAttribute('data-state', 'failed'));
    expect(indicator).toHaveAttribute('role', 'alert');
    expect(indicator).toHaveTextContent(/Failed .*Show Lock is on/);

    emit(view, {
      type: 'fired',
      connectionId: fake.connections[0]?.id,
      triggerId: rule.id,
      command: 'master.grand.set',
      ok: false,
      error: 'FORBIDDEN',
    });
    await waitFor(() => expect(indicator).toHaveTextContent(/Not allowed/));
  });

  it('moves a rule down and sends the new order', async () => {
    const fake = fakeWithShow();
    const first = makeTrigger({ order: 0, name: 'First' });
    const second = makeTrigger({
      order: 1,
      name: 'Second',
      match: { event: 'presentation', presentation: { nameContains: 'x' } },
      action: { kind: 'command', command: 'cuelist.go', args: { cuelistNumber: 1 } },
    });
    fake.triggers = [first, second];
    renderPP(<Panel {...props} />, { fake });
    const user = userEvent.setup();
    const row = await screen.findByTestId(`rule-${first.id}`);
    expect(within(row).getByRole('button', { name: 'Move rule up' })).toBeDisabled();
    await user.click(within(row).getByRole('button', { name: 'Move rule down' }));
    await waitFor(() => expect(fake.callsOf('propresenterTrigger.reorder')).toHaveLength(1));
    expect(fake.callsOf('propresenterTrigger.reorder')[0]?.input).toEqual({
      triggerIds: [second.id, first.id],
    });
    await waitFor(() => {
      const ids = screen
        .getAllByRole('listitem')
        .map((li) => li.dataset['testid'])
        .filter((id) => id?.startsWith('rule-'));
      expect(ids).toEqual([`rule-${second.id}`, `rule-${first.id}`]);
    });
  });

  it('turns a rule off, sets continue and deletes it after confirming', async () => {
    const fake = fakeWithShow();
    const rule = makeTrigger();
    fake.triggers = [rule];
    renderPP(<Panel {...props} />, { fake });
    const user = userEvent.setup();
    await screen.findByTestId(`rule-${rule.id}`);

    await user.click(screen.getByLabelText('Rule 1 is on'));
    await waitFor(() => expect(fake.callsOf('propresenterTrigger.update')).toHaveLength(1));
    expect(fake.callsOf('propresenterTrigger.update')[0]?.input).toEqual({
      triggerId: rule.id,
      enabled: false,
    });
    await waitFor(() =>
      expect(screen.getByTestId(`rule-${rule.id}`)).toHaveAttribute('data-enabled', 'false'),
    );

    await user.click(screen.getByLabelText('Rule 1 continues to the next rules'));
    await waitFor(() => expect(fake.callsOf('propresenterTrigger.update')).toHaveLength(2));
    expect(fake.callsOf('propresenterTrigger.update')[1]?.input).toEqual({
      triggerId: rule.id,
      continue: true,
    });

    await user.click(screen.getByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    expect(fake.callsOf('propresenterTrigger.delete')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(fake.callsOf('propresenterTrigger.delete')).toHaveLength(1));
    expect(fake.callsOf('propresenterTrigger.delete')[0]?.input).toEqual({ triggerId: rule.id });
    expect(await screen.findByText(/No rules yet/)).toBeInTheDocument();
  });
});

describe('live monitor', () => {
  it('follows status and slide events', async () => {
    const fake = fakeWithShow();
    const main = makeConnection({ name: 'Sanctuary' });
    const off = makeConnection({
      name: 'Lobby',
      status: { state: 'error', error: 'connect ECONNREFUSED', lastEventAt: null },
    });
    fake.connections = [main, off];
    const view = renderPP(<Panel {...props} />, { fake });

    const now = await screen.findByTestId('monitor-now-Sanctuary');
    expect(now).toHaveTextContent('Amazing Grace · slide 1');
    const lobby = screen.getByTestId('monitor-Lobby');
    expect(lobby).toHaveTextContent('Cannot connect');
    expect(lobby).toHaveTextContent('connect ECONNREFUSED');
    expect(
      within(lobby).getByRole('button', { name: 'Create rule from current slide' }),
    ).toBeDisabled();
    await ready(view);

    // The server sends `slide` events (not a status) for each slide change.
    emit(view, {
      type: 'slide',
      connectionId: main.id,
      presentation: { uuid: 'uuid-amazing', name: 'Amazing Grace' },
      slideIndex: 2,
      slide: { label: 'C1', group: 'Chorus', text: 'My chains are gone' },
    });
    await waitFor(() => expect(now).toHaveTextContent('Amazing Grace · slide 3'));
    expect(screen.getByTestId('monitor-Sanctuary')).toHaveTextContent(
      'Chorus · C1 · My chains are gone',
    );

    // Another song on screen: the old slide's details go away.
    emit(view, {
      type: 'status',
      connectionId: main.id,
      state: 'connected',
      mode: 'stream',
      presentation: { uuid: 'uuid-how-great', name: 'How Great Is Our God' },
      slideIndex: 0,
      lastEventAt: '2026-11-20T10:02:00.000Z',
    });
    await waitFor(() => expect(now).toHaveTextContent('How Great Is Our God · slide 1'));
    expect(screen.getByTestId('monitor-Sanctuary')).not.toHaveTextContent('My chains are gone');
  });

  it('creates a rule from the current slide', async () => {
    const fake = fakeWithShow();
    const main = makeConnection({
      name: 'Sanctuary',
      status: {
        state: 'connected',
        mode: 'stream',
        presentation: { uuid: 'uuid-amazing', name: 'Amazing Grace' },
        slideIndex: 2,
        lastEventAt: null,
      },
    });
    fake.connections = [main];
    fake.presentations.set(main.id, AMAZING_SLIDES);
    renderPP(<Panel {...props} />, { fake });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Create rule from current slide' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('Presentation name')).toHaveValue('Amazing Grace');
    expect(within(dialog).getByLabelText('Slide number')).toHaveValue(3);
    expect(within(dialog).getByRole('radio', { name: 'Run an action' })).toBeChecked();
    await waitFor(() =>
      expect(within(dialog).getByTestId('rule-sentence')).toHaveTextContent(
        '→ GO the next cue in Worship',
      ),
    );
  });
});

describe('last fired survives the panel being closed', () => {
  it('keeps the indicator when the panel is opened again', async () => {
    const fake = fakeWithShow();
    fake.connections = [makeConnection()];
    const rule = makeTrigger();
    fake.triggers = [rule];
    const view = renderPP(<Panel {...props} />, { fake });
    await screen.findByTestId(`fired-${rule.id}`);
    await ready(view);
    emit(view, {
      type: 'fired',
      connectionId: fake.connections[0]?.id,
      triggerId: rule.id,
      command: 'cuelist.jump',
      ok: true,
    });
    await waitFor(() =>
      expect(screen.getByTestId(`fired-${rule.id}`)).toHaveAttribute('data-state', 'ok'),
    );
    view.unmount();
    renderPP(<Panel {...props} />, { fake });
    expect(await screen.findByTestId(`fired-${rule.id}`)).toHaveAttribute('data-state', 'ok');
  });
});

describe('rule editor', () => {
  it('follows slides -> cues for the current presentation (offset 1 by default)', async () => {
    const fake = fakeWithShow();
    const main = makeConnection();
    fake.connections = [main];
    renderPP(<Panel {...props} />, { fake });
    const user = userEvent.setup();
    const dialog = await openAddRule(user);

    expect(within(dialog).getByRole('radio', { name: 'Follow slides → cues' })).toBeChecked();
    await user.click(
      within(dialog).getByRole('button', { name: 'Use the current presentation: Amazing Grace' }),
    );
    await waitFor(() => expect(within(dialog).getByLabelText('Cuelist')).toHaveValue('1'));
    expect(within(dialog).getByLabelText('Offset')).toHaveValue(1);
    expect(within(dialog).getByTestId('offset-preview')).toHaveTextContent(
      'slide 1 → cue 1, slide 2 → cue 2, slide 3 → cue 3 …',
    );
    expect(within(dialog).getByTestId('rule-sentence')).toHaveTextContent(
      'When Amazing Grace goes to any slide → follow the slides in Worship',
    );

    await user.clear(within(dialog).getByLabelText('Offset'));
    await user.type(within(dialog).getByLabelText('Offset'), '0');
    expect(within(dialog).getByTestId('offset-preview')).toHaveTextContent(
      'slide 1 → no cue, slide 2 → cue 1, slide 3 → cue 2',
    );
    await user.clear(within(dialog).getByLabelText('Offset'));
    await user.type(within(dialog).getByLabelText('Offset'), '1');

    await user.click(within(dialog).getByRole('button', { name: 'Add rule' }));
    await waitFor(() => expect(fake.callsOf('propresenterTrigger.create')).toHaveLength(1));
    expect(fake.callsOf('propresenterTrigger.create')[0]?.input).toEqual({
      match: { event: 'slide', presentation: { nameEquals: 'Amazing Grace' } },
      action: { kind: 'goCueByIndex', cuelistNumber: 1, offset: 1 },
      enabled: true,
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await screen.findByTestId(/^summary-/)).toHaveTextContent(
      'When Amazing Grace goes to any slide → follow the slides in Worship',
    );
  });

  it('picks a slide from the live presentation and runs a jump action', async () => {
    const fake = fakeWithShow();
    const main = makeConnection();
    fake.connections = [main];
    fake.presentations.set(main.id, AMAZING_SLIDES);
    renderPP(<Panel {...props} />, { fake });
    const user = userEvent.setup();
    const dialog = await openAddRule(user);

    await user.click(
      within(dialog).getByRole('button', { name: 'Use the current presentation: Amazing Grace' }),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Pick from the current slides' }));
    const picker = await within(dialog).findByTestId('slide-picker');
    const row = await within(picker).findByTestId('slide-3');
    expect(row).toHaveTextContent('Chorus');
    expect(row).toHaveTextContent('C1');
    expect(row).toHaveTextContent('My chains are gone');
    await user.click(within(row).getByRole('button', { name: 'Use slide 3' }));
    expect(within(dialog).getByLabelText('Slide number')).toHaveValue(3);

    await user.click(within(dialog).getByRole('radio', { name: 'Run an action' }));
    await user.selectOptions(within(dialog).getByLabelText('What should it do?'), 'jump');
    await user.clear(within(dialog).getByLabelText('Cue number'));
    await user.type(within(dialog).getByLabelText('Cue number'), '4');
    expect(within(dialog).getByTestId('rule-sentence')).toHaveTextContent(
      'When Amazing Grace goes to slide 3 → GO cue 4 in Worship',
    );

    await user.click(within(dialog).getByRole('button', { name: 'Add rule' }));
    await waitFor(() => expect(fake.callsOf('propresenterTrigger.create')).toHaveLength(1));
    expect(fake.callsOf('propresenterTrigger.create')[0]?.input).toEqual({
      match: {
        event: 'slide',
        presentation: { nameEquals: 'Amazing Grace' },
        slide: { index: 2 },
      },
      action: {
        kind: 'command',
        command: 'cuelist.jump',
        args: { cuelistNumber: 1, cueNumber: '4' },
      },
      enabled: true,
    });
  });

  it('builds rules from typed text: name contains, label, group, text and a connection', async () => {
    const fake = fakeWithShow();
    const main = makeConnection({ name: 'Sanctuary' });
    fake.connections = [main];
    renderPP(<Panel {...props} />, { fake });
    const user = userEvent.setup();
    const dialog = await openAddRule(user);

    await user.selectOptions(within(dialog).getByLabelText('On which ProPresenter'), main.id);
    await user.selectOptions(within(dialog).getByLabelText('Match the presentation'), 'contains');
    await user.type(within(dialog).getByLabelText('Name contains', { selector: 'input' }), 'grace');
    await user.type(within(dialog).getByLabelText('Label is'), 'C1');
    await user.type(within(dialog).getByLabelText('Group is (Verse 1, Chorus…)'), 'Chorus');
    await user.type(within(dialog).getByLabelText('Text contains'), 'chains');
    await user.click(within(dialog).getByRole('radio', { name: 'Run an action' }));
    await user.selectOptions(within(dialog).getByLabelText('What should it do?'), 'blackout');
    await user.type(within(dialog).getByLabelText('Name (optional)'), 'Blackout on chorus');
    await user.click(within(dialog).getByLabelText('Also run the rules after this one'));
    expect(within(dialog).getByTestId('rule-sentence')).toHaveTextContent(
      'When a presentation containing grace goes to a slide in Chorus, labelled C1, containing “chains” (on Sanctuary) → Blackout',
    );

    await user.click(within(dialog).getByRole('button', { name: 'Add rule' }));
    await waitFor(() => expect(fake.callsOf('propresenterTrigger.create')).toHaveLength(1));
    expect(fake.callsOf('propresenterTrigger.create')[0]?.input).toEqual({
      name: 'Blackout on chorus',
      connectionId: main.id,
      match: {
        event: 'slide',
        presentation: { nameContains: 'grace' },
        slide: { labelEquals: 'C1', groupEquals: 'Chorus', textContains: 'chains' },
      },
      action: { kind: 'command', command: 'master.blackout.toggle', args: {} },
      enabled: true,
      continue: true,
    });
  });

  it('builds a presentation-event rule by uuid and refuses "follow" for it', async () => {
    const fake = fakeWithShow();
    renderPP(<Panel {...props} />, { fake });
    const user = userEvent.setup();
    const dialog = await openAddRule(user);

    await user.selectOptions(
      within(dialog).getByLabelText('What happens in ProPresenter'),
      'presentation',
    );
    expect(within(dialog).getByRole('radio', { name: 'Follow slides → cues' })).toBeDisabled();
    expect(within(dialog).getByRole('radio', { name: 'Run an action' })).toBeChecked();
    expect(within(dialog).queryByLabelText('Slide number')).not.toBeInTheDocument();

    await user.selectOptions(within(dialog).getByLabelText('Match the presentation'), 'uuid');
    await user.type(within(dialog).getByLabelText('Presentation id'), 'abcdef012345');
    await user.selectOptions(within(dialog).getByLabelText('What should it do?'), 'release');
    await user.click(within(dialog).getByRole('button', { name: 'Add rule' }));

    await waitFor(() => expect(fake.callsOf('propresenterTrigger.create')).toHaveLength(1));
    expect(fake.callsOf('propresenterTrigger.create')[0]?.input).toEqual({
      match: { event: 'presentation', presentation: { uuid: 'abcdef012345' } },
      action: { kind: 'command', command: 'cuelist.release', args: { cuelistNumber: 1 } },
      enabled: true,
    });
  });

  it('shows what is missing instead of saving an incomplete rule', async () => {
    const fake = fakeWithShow();
    renderPP(<Panel {...props} />, { fake });
    const user = userEvent.setup();
    const dialog = await openAddRule(user);
    await user.selectOptions(within(dialog).getByLabelText('Match the presentation'), 'name');
    await user.type(within(dialog).getByLabelText('Slide number'), '0');
    await user.click(within(dialog).getByRole('button', { name: 'Add rule' }));
    expect(await within(dialog).findByText('This is needed.')).toBeInTheDocument();
    expect(within(dialog).getByText('That number is out of range.')).toBeInTheDocument();
    expect(fake.callsOf('propresenterTrigger.create')).toHaveLength(0);
  });

  it('explains when the slides cannot be read', async () => {
    const fake = fakeWithShow();
    const main = makeConnection();
    fake.connections = [main];
    renderPP(<Panel {...props} />, { fake });
    const user = userEvent.setup();
    const dialog = await openAddRule(user);
    await user.click(within(dialog).getByRole('button', { name: 'Pick from the current slides' }));
    expect(await within(dialog).findByText(/could not be read/)).toBeInTheDocument();
  });

  it('edits an existing rule and clears what was removed', async () => {
    const fake = fakeWithShow();
    const rule = makeTrigger({
      name: 'Old name',
      continue: true,
      match: { event: 'slide', presentation: { nameEquals: 'Amazing Grace' }, slide: { index: 0 } },
      action: { kind: 'goCueByIndex', cuelistNumber: 1, offset: 1 },
    });
    fake.triggers = [rule];
    renderPP(<Panel {...props} />, { fake });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Edit ProPresenter rule')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Slide number')).toHaveValue(1);
    expect(within(dialog).getByLabelText('Cuelist')).toHaveValue('1');
    expect(within(dialog).getByLabelText('Name (optional)')).toHaveValue('Old name');

    await user.clear(within(dialog).getByLabelText('Name (optional)'));
    await user.clear(within(dialog).getByLabelText('Slide number'));
    await user.click(within(dialog).getByLabelText('Also run the rules after this one'));
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fake.callsOf('propresenterTrigger.update')).toHaveLength(1));
    expect(fake.callsOf('propresenterTrigger.update')[0]?.input).toEqual({
      triggerId: rule.id,
      name: null,
      connectionId: null,
      match: { event: 'slide', presentation: { nameEquals: 'Amazing Grace' } },
      action: { kind: 'goCueByIndex', cuelistNumber: 1, offset: 1 },
      enabled: true,
      continue: null,
    });
  });

  it('keeps a run-action rule on the same action when edited', async () => {
    const fake = fakeWithShow();
    const rule = makeTrigger({
      match: { event: 'slide', slide: { index: 4 } },
      action: {
        kind: 'command',
        command: 'cuelist.jump',
        args: { cuelistNumber: 2, cueNumber: '7' },
      },
    });
    fake.triggers = [rule];
    renderPP(<Panel {...props} />, { fake });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('radio', { name: 'Run an action' })).toBeChecked();
    expect(within(dialog).getByLabelText('What should it do?')).toHaveValue('jump');
    expect(within(dialog).getByLabelText('Cuelist number')).toHaveValue(2);
    expect(within(dialog).getByLabelText('Cue number')).toHaveValue('7');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fake.callsOf('propresenterTrigger.update')).toHaveLength(1));
    expect(fake.callsOf('propresenterTrigger.update')[0]?.input).toMatchObject({
      match: { event: 'slide', slide: { index: 4 } },
      action: {
        kind: 'command',
        command: 'cuelist.jump',
        args: { cuelistNumber: 2, cueNumber: '7' },
      },
    });
  });
});
