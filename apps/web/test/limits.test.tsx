import { newId } from '@beacon/core';
import type { ComplianceItem, FixtureId, LimitHit, LimitRule, LimitRuleId } from '@beacon/core';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { LiveSync } from '../src/api/live-sync.js';
import { useAllowedBand } from '../src/api/limits.js';
import { i18next } from '../src/i18n/index.js';
import { limitNotes } from '../src/lib/limit-note.js';
import { adminLimitsSection } from '../src/panels/admin-limits.js';
import { complianceCsv, compliancePanel } from '../src/panels/compliance.js';
import { Fader } from '../src/ui/fader.js';
import { makeFixture, makeProfile } from './rig-helpers.js';
import { FakeProgram, makeGroup, makePreset, renderProgram } from './program-helpers.js';

const Limits = adminLimitsSection.component;
const Compliance = compliancePanel.component as () => React.ReactElement;
const t = i18next.t;

const rule = (fields: Partial<LimitRule> = {}): LimitRule => ({
  id: newId<LimitRuleId>(),
  name: 'House lights',
  notes: 'They stay readable.',
  enabled: true,
  mode: 'restrict',
  applyTo: { fixtureIds: [], groupIds: [], tags: [] },
  attributes: 'Intensity',
  constraint: { kind: 'range', max: 0.8 },
  highlightObeys: true,
  approvedPresetsMayExceed: false,
  order: 0,
  ...fields,
});

const hit = (fields: Partial<LimitHit> = {}): LimitHit => ({
  ruleId: 'r1',
  ruleName: 'House lights',
  notes: 'They stay readable.',
  outcome: 'clamped',
  fixtureId: 'f1',
  attribute: 'Dimmer',
  asked: 1,
  allowed: 0.8,
  ...fields,
});

const cueItem = (fields: Partial<ComplianceItem> = {}): ComplianceItem => ({
  id: 'i1',
  where: {
    kind: 'cue',
    cueId: crypto.randomUUID(),
    number: '3',
    name: 'Worship',
    cuelistId: crypto.randomUUID(),
    cuelistName: 'Sunday',
  },
  ruleId: crypto.randomUUID(),
  ruleName: 'House lights',
  mode: 'restrict',
  fixtureIds: [],
  attribute: 'Dimmer',
  low: 1,
  high: 1,
  allowed: 0.8,
  unchecked: false,
  fixable: true,
  ...fields,
});

describe('messages about limits', () => {
  it('name the limit, the reason and the preset that lights were unlinked from', () => {
    const notes = limitNotes(
      t,
      {
        command: 'programmer.applyPreset',
        hits: [hit({ presetId: 'p' }), hit({ presetId: 'p', fixtureId: 'f2' })],
      },
      () => 'Full',
    );
    expect(notes).toEqual([
      {
        key: null,
        kind: 'warning',
        message:
          '2 lights were unlinked from Full because of the limit "House lights". They stay at 80%. They stay readable.',
      },
    ]);
  });

  it('say an admin went past one, and who when it was a console', () => {
    const text = (hits: LimitHit[], by?: string) =>
      limitNotes(t, { command: 'x', hits, ...(by ? { by } : {}) }, () => null).map(
        (n) => n.message,
      );
    expect(text([hit({ outcome: 'override' })])[0]).toContain('allowed because you are an admin');
    expect(text([hit({ fixtureId: '', ruleName: 'Grand master' })], 'X-Touch')[0]).toBe(
      'X-Touch: Grand master is limited: held at 80%. They stay readable.',
    );
    expect(text([hit({ outcome: 'reported' }), hit({ outcome: 'refused' })])).toEqual([]);
  });

  it('say what was left as it was, and why', () => {
    const kept = (fields: Partial<LimitHit>) =>
      limitNotes(
        t,
        {
          command: 'x',
          hits: [hit({ outcome: 'kept', notes: undefined, asked: undefined, ...fields })],
        },
        () => null,
      )[0]?.message;
    expect(kept({ constraint: 'colors', found: '#0000ff', only: ['Warm', 'Red'] })).toBe(
      'The color of 1 light was not changed: the limit "House lights" allows only Warm, Red.',
    );
    expect(kept({ constraint: 'capabilities', found: 'Strobe' })).toBe(
      'Strobe was not set on 1 light: the limit "House lights" does not allow it.',
    );
    expect(kept({ constraint: 'presetsOnly' })).toBe(
      '1 light was not changed: the limit "House lights" lets only presets set this.',
    );
  });

  it('show once during a drag, but every time a preset is unlinked', async () => {
    const program = new FakeProgram();
    program.presets = [makePreset('Intensity', 1, 'Full')];
    const { socket } = renderProgram(<LiveSync />, { program, role: 'programmer' });
    await waitFor(() => expect(socket.handlers.get('limits')?.size).toBe(1));
    const send = (fields: Partial<LimitHit>) =>
      act(() => socket.emit('limits', { command: 'x', hits: [hit(fields)] }));
    send({});
    send({ asked: 0.95 });
    expect(screen.getAllByText(/Held 1 light at 80%/)).toHaveLength(1);
    send({ presetId: program.presets[0]?.id });
    send({ presetId: program.presets[0]?.id });
    expect(screen.getAllByText(/was unlinked from/)).toHaveLength(2);
  });
});

describe('the band on a slider', () => {
  function Probe({ ids }: { ids: string[] }) {
    const allowed = useAllowedBand(ids, 'Dimmer');
    return <Fader label="Level" value={0.5} allowed={allowed} onChange={() => undefined} />;
  }

  it('shades what a restrict limit does not allow for the chosen fixtures', async () => {
    const program = new FakeProgram();
    const profile = makeProfile();
    program.rig.fixtures = [1, 2].map((number) =>
      makeFixture(profile, { number, name: `Par ${number}` }),
    );
    const [a, b] = program.rig.fixtures.map((f) => f.id) as [FixtureId, FixtureId];
    program.groups = [makeGroup(1, 'House', [a])];
    program.limits.rules = [
      rule({
        applyTo: { fixtureIds: [], groupIds: [program.groups[0]?.id as never], tags: [] },
        constraint: { kind: 'range', min: 0.2, max: 0.8 },
      }),
    ];
    const { unmount } = renderProgram(<Probe ids={[a, b]} />, { program });
    await waitFor(() => expect(document.querySelectorAll('[data-limit]')).toHaveLength(2));
    unmount();
    renderProgram(<Probe ids={[b]} />, { program });
    await screen.findByRole('slider');
    expect(document.querySelectorAll('[data-limit]')).toHaveLength(0);
  });
});

describe('Settings > Limits', () => {
  it('adds a limit, then offers to fix what is already past it', async () => {
    const user = userEvent.setup();
    const program = new FakeProgram();
    program.groups = [makeGroup(1, 'House', [])];
    program.limitPreview = { stored: 12, live: 1, unchecked: 0, fixable: 12 };
    program.handlers.set('limit.create', (input) => rule(input['rule'] as Partial<LimitRule>));
    program.handlers.set('compliance.fix', () => ({ cues: 3, presets: 0, values: 12 }));
    renderProgram(<Limits />, { program });
    await user.click(await screen.findByRole('button', { name: 'Add a limit' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(within(dialog).getByText('Give the limit a name.')).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText('Name'), 'House lights');
    await user.click(await within(dialog).findByRole('checkbox', { name: 'House' }));
    await user.type(within(dialog).getByLabelText('Highest %'), '80');
    await waitFor(() =>
      expect(within(dialog).getByTestId('limit-preview')).toHaveTextContent(
        '12 values in cues and presets are past this now. 1 in Live.',
      ),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(program.callsOf('limit.create')).toHaveLength(1));
    expect(program.callsOf('limit.create')[0]?.input).toMatchObject({
      rule: { mode: 'restrict', attributes: 'Intensity', constraint: { kind: 'range', max: 0.8 } },
    });
    await user.click(await screen.findByRole('button', { name: 'Fix them all now' }));
    await waitFor(() => expect(program.callsOf('compliance.fix')).toHaveLength(1));
  });
});

describe('other kinds of limit', () => {
  const open = async (program: FakeProgram) => {
    const user = userEvent.setup();
    program.groups = [makeGroup(1, 'Cross', [])];
    program.handlers.set('limit.create', (input) => rule(input['rule'] as Partial<LimitRule>));
    renderProgram(<Limits />, { program });
    await user.click(await screen.findByRole('button', { name: 'Add a limit' }));
    const dialog = within(await screen.findByRole('dialog'));
    await user.type(dialog.getByLabelText('Name'), 'Cross');
    await user.click(await dialog.findByRole('checkbox', { name: 'Cross' }));
    const save = async () => {
      await user.click(dialog.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(program.callsOf('limit.create')).toHaveLength(1));
      return program.callsOf('limit.create')[0]?.input['rule'];
    };
    return { user, dialog, save };
  };

  it('only these colors', async () => {
    const { user, dialog, save } = await open(new FakeProgram());
    await user.selectOptions(dialog.getByLabelText('Kind of limit'), 'colors');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    expect(dialog.getByRole('alert')).toHaveTextContent('Add at least one color');
    await user.click(dialog.getByRole('button', { name: 'Add Warm white' }));
    await user.selectOptions(dialog.getByLabelText('How close'), 'exact');
    await user.click(dialog.getByLabelText('Approved presets may go past this limit'));
    expect(await save()).toMatchObject({
      attributes: 'Color',
      approvedPresetsMayExceed: true,
      constraint: {
        kind: 'colors',
        tolerance: 'exact',
        allowed: [{ name: 'Warm white', hex: '#ffd9a0' }],
      },
    });
  });

  it('functions that are not allowed', async () => {
    const { user, dialog, save } = await open(new FakeProgram());
    await user.selectOptions(dialog.getByLabelText('Kind of limit'), 'capabilities');
    await user.type(dialog.getByLabelText('Find a function'), 'strobe');
    await user.click(dialog.getByRole('checkbox', { name: 'Any strobe' }));
    expect(await save()).toMatchObject({
      attributes: 'All',
      constraint: { kind: 'capabilities', forbidden: [{ kind: 'strobe' }] },
    });
  });

  it('never these colors', async () => {
    const { user, dialog, save } = await open(new FakeProgram());
    await user.selectOptions(dialog.getByLabelText('Kind of limit'), 'notColors');
    await user.click(dialog.getByRole('button', { name: 'Add Red' }));
    expect(await save()).toMatchObject({
      attributes: 'Color',
      constraint: { kind: 'notColors', tolerance: 'close', forbidden: [{ name: 'Red' }] },
    });
  });

  it('presets only, and a control that says so', async () => {
    const { user, dialog, save } = await open(new FakeProgram());
    await user.selectOptions(dialog.getByLabelText('Kind of limit'), 'presetsOnly');
    await user.selectOptions(dialog.getByLabelText('What is limited'), 'Color');
    expect(await save()).toMatchObject({
      attributes: 'Color',
      constraint: { kind: 'presetsOnly' },
    });
  });
});

describe('the Compliance page', () => {
  it('filters by cuelist, kind of place and fixture, and fixes only what is shown', async () => {
    const user = userEvent.setup();
    const program = new FakeProgram();
    const par = makeProfile();
    const fixtures = [
      makeFixture(par, { number: 1, name: 'Left' }),
      makeFixture(par, { number: 2, name: 'Right' }),
    ] as const;
    program.rig.profiles = [par];
    program.rig.fixtures = [...fixtures];
    const christmas = cueItem({ id: 'c', fixtureIds: [fixtures[0].id] });
    christmas.where = { ...christmas.where, cuelistName: 'Christmas' } as never;
    program.compliance = [
      cueItem({ id: 'a', fixtureIds: [fixtures[0].id, fixtures[1].id] }),
      cueItem({ id: 'b', fixtureIds: [fixtures[1].id] }),
      christmas,
      cueItem({
        id: 'p',
        where: { kind: 'preset', presetId: 'p1', name: 'Full', category: 'Intensity' },
        fixtureIds: [fixtures[0].id],
      }),
    ];
    program.handlers.set('compliance.fix', () => ({ cues: 1, presets: 0, values: 1 }));
    renderProgram(<Compliance />, { program });
    const rows = () => screen.queryAllByRole('listitem').length;
    await waitFor(() => expect(rows()).toBe(4));
    await user.selectOptions(screen.getByLabelText('Show place'), 'Cues in Christmas');
    expect(rows()).toBe(1);
    await user.selectOptions(screen.getByLabelText('Show place'), 'Presets');
    expect(rows()).toBe(1);
    await user.selectOptions(screen.getByLabelText('Show fixture'), `2 ${fixtures[1].name}`);
    expect(screen.getByText('Nothing matches these filters.')).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Show place'), 'Everywhere');
    expect(rows()).toBe(2);
    await user.click(screen.getByRole('button', { name: 'Fix all' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText(/2 entries.*Other lights/)).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Fix all' }));
    await waitFor(() =>
      expect(program.callsOf('compliance.fix')[0]?.input).toEqual({ itemIds: ['a', 'b'] }),
    );
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(rows()).toBe(4);
  });

  it('lists what admins did past a limit', async () => {
    const user = userEvent.setup();
    const program = new FakeProgram();
    program.limitActivity = [
      {
        id: 'e1',
        at: '2026-12-24T10:00:00.000Z',
        by: 'Kim',
        via: 'ui',
        command: 'master.blackout.toggle',
        hits: [
          {
            ruleId: 'grand',
            ruleName: 'Grand master',
            outcome: 'override',
            attribute: 'Blackout',
            fixtureIds: [],
            lights: 0,
          },
          {
            ruleId: 'r1',
            ruleName: 'House lights',
            outcome: 'override',
            attribute: 'Dimmer',
            asked: 1,
            allowed: 0.8,
            fixtureIds: ['gone'],
            lights: 3,
          },
        ],
      },
    ];
    renderProgram(<Compliance />, { program });
    await user.click(await screen.findByRole('tab', { name: 'Done by admins' }));
    const row = await screen.findByRole('listitem');
    expect(row).toHaveTextContent('Kim: ');
    expect(row).toHaveTextContent('Grand master: Blackout was switched on');
    expect(row).toHaveTextContent('House lights: Dimmer at 100%, allowed 80% · 3 lights');
  });

  it('prints the list, with effects in words, and tidies up after', async () => {
    const user = userEvent.setup();
    const print = vi.fn();
    vi.stubGlobal('print', print);
    const program = new FakeProgram();
    program.compliance = [
      cueItem({
        id: 'fx',
        effectName: 'Chase',
        constraint: 'notColors',
        found: ['Red'],
        low: undefined,
        high: undefined,
        allowed: undefined,
      }),
    ];
    renderProgram(<Compliance />, { program });
    await user.click(await screen.findByRole('button', { name: 'Print' }));
    const sheet = within(await screen.findByTestId('compliance-print'));
    expect(sheet.getByText('Effect Chase: Red is not allowed')).toBeInTheDocument();
    expect(print).toHaveBeenCalledTimes(1);
    act(() => void window.dispatchEvent(new Event('afterprint')));
    expect(screen.queryByTestId('compliance-print')).toBeNull();
    vi.unstubAllGlobals();
  });

  it('accepts an entry with a note, lists it apart, and approves a preset', async () => {
    const user = userEvent.setup();
    const program = new FakeProgram();
    const presetId = crypto.randomUUID();
    program.compliance = [
      cueItem({ approvable: presetId }),
      cueItem({ id: 'i2', accepted: { note: 'Christmas', by: 'Sam', at: '2026-12-24T00:00:00Z' } }),
    ];
    program.approvalsLost = [{ presetId, name: 'Full', by: 'Kim', at: '2026-12-24T00:00:00Z' }];
    program.handlers.set('compliance.accept', () => ({}));
    program.handlers.set('preset.approve', () => ({}));
    renderProgram(<Compliance />, { program });
    const accepted = await screen.findByRole('region', { name: 'Accepted' });
    expect(within(accepted).getByText('Accepted by Sam: Christmas')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Approval ended by a change' })).toHaveTextContent(
      'Changed by Kim',
    );
    const listed = within(screen.getByRole('region', { name: 'House lights' }));
    expect(listed.getAllByRole('listitem')).toHaveLength(1);
    await user.click(listed.getByRole('button', { name: /^Approve the preset of/ }));
    await waitFor(() => expect(program.callsOf('preset.approve')[0]?.input).toEqual({ presetId }));
    await user.click(listed.getByRole('button', { name: /^Accept Cue 3/ }));
    const dialog = within(await screen.findByRole('dialog'));
    await user.type(dialog.getByLabelText('Note (optional)'), 'Fine');
    await user.click(dialog.getByRole('button', { name: 'Accept' }));
    await waitFor(() =>
      expect(program.callsOf('compliance.accept')[0]?.input).toEqual({
        itemId: 'i1',
        note: 'Fine',
      }),
    );
  });

  it('lists entries by limit and fixes one', async () => {
    const user = userEvent.setup();
    const program = new FakeProgram();
    const past = cueItem();
    program.compliance = [
      past,
      cueItem({
        id: 'i2',
        ruleId: past.ruleId,
        unchecked: true,
        fixable: false,
        effectName: 'Pulse',
      }),
    ];
    program.handlers.set('compliance.fix', () => ({ cues: 1, presets: 0, values: 1 }));
    renderProgram(<Compliance />, { program });
    const group = await screen.findByRole('region', { name: 'House lights' });
    expect(within(group).getByText('Dimmer at 100%, allowed 80%')).toBeInTheDocument();
    expect(within(group).getByText('Effect Pulse cannot be checked')).toBeInTheDocument();
    await user.click(within(group).getByRole('button', { name: 'Fix Cue 3 Worship in Sunday' }));
    await waitFor(() => expect(program.callsOf('compliance.fix')).toHaveLength(1));
    expect(program.callsOf('compliance.fix')[0]?.input).toEqual({
      ruleId: past.ruleId,
      cueIds: [(past.where as { cueId: string }).cueId],
      presetIds: [],
    });
  });

  it('exports a CSV a spreadsheet cannot run formulas from', () => {
    const csv = complianceCsv(t, [cueItem({ ruleName: '=1+1, "x"' })], () => 'Dim 1, Dim 2');
    const [, row] = csv.trimEnd().split('\r\n');
    expect(row).toBe(
      'Cue 3 Worship in Sunday,"Dim 1, Dim 2",Dimmer,100%,80%,"\'=1+1, ""x""",Restrict,Past the limit',
    );
  });
});
