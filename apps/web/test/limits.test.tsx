import { newId } from '@beacon/core';
import type { ComplianceItem, FixtureId, LimitHit, LimitRule, LimitRuleId } from '@beacon/core';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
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
    program.limitPreview = { stored: 12, live: 1, unchecked: 0 };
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

describe('the Compliance page', () => {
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
