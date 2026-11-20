import { newId, proPresenterTriggerDraftSchema } from '@beacon/core';
import type { ProPresenterConnectionId, ProPresenterTrigger } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import { i18next } from '../src/i18n/index.js';
import {
  cueForSlide,
  createInput,
  emptyForm,
  firedErrorText,
  formFromTrigger,
  offsetPreview,
  ruleFromForm,
  summarizeTrigger,
  summaryText,
  updateInput,
} from '../src/lib/propresenter.js';
import type { RuleForm, SummaryNames } from '../src/lib/propresenter.js';
import { connectionProblems } from '../src/lib/propresenter-connection.js';
import { makeTrigger } from './pp-helpers.js';

const t = i18next.t.bind(i18next);
const names: SummaryNames = {
  connection: (id) => (id === 'conn-1' ? 'Sanctuary' : undefined),
  cuelist: (n) => (n === 1 ? 'Worship' : undefined),
  presentation: (uuid) => (uuid === 'uuid-known' ? 'Known Song' : undefined),
};

function sentence(trigger: Pick<ProPresenterTrigger, 'match' | 'action' | 'connectionId'>) {
  return summaryText(summarizeTrigger(t, trigger, names));
}

function filled(changes: Partial<RuleForm>): RuleForm {
  return { ...emptyForm(), cuelistNumber: '1', ...changes };
}

describe('rule form <-> trigger', () => {
  const samples: ProPresenterTrigger[] = [
    makeTrigger({
      match: { event: 'slide', presentation: { nameEquals: 'Amazing Grace' } },
      action: { kind: 'goCueByIndex', cuelistNumber: 1, offset: 1 },
    }),
    makeTrigger({
      match: {
        event: 'slide',
        presentation: { nameContains: 'grace' },
        slide: { index: 2, labelEquals: 'C1', groupEquals: 'Chorus', textContains: 'chains' },
      },
      action: {
        kind: 'command',
        command: 'cuelist.jump',
        args: { cuelistNumber: 2, cueNumber: '4' },
      },
      continue: true,
    }),
    makeTrigger({
      match: { event: 'presentation', presentation: { uuid: 'abc-123' } },
      action: { kind: 'command', command: 'master.blackout.toggle', args: {} },
      name: 'Blackout on sermon',
      connectionId: newId<ProPresenterConnectionId>(),
      enabled: false,
    }),
    makeTrigger({
      match: { event: 'slide' },
      action: { kind: 'goCueByIndex', cuelistNumber: 3 },
    }),
  ];

  it.each(samples.map((trigger, i) => [i, trigger] as const))(
    'sample %i survives form -> rule unchanged and is a valid draft',
    (_i, trigger) => {
      const result = ruleFromForm(formFromTrigger(trigger));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.rule.match).toEqual(trigger.match);
      // A missing offset reads back as an explicit 0 (the same thing).
      expect(result.rule.action).toEqual(
        trigger.action.kind === 'goCueByIndex'
          ? { ...trigger.action, offset: trigger.action.offset ?? 0 }
          : trigger.action,
      );
      expect(result.rule.name).toBe(trigger.name);
      expect(result.rule.connectionId).toBe(trigger.connectionId);
      expect(result.rule.continue).toBe(trigger.continue === true);
      expect(result.rule.enabled).toBe(trigger.enabled);
      expect(proPresenterTriggerDraftSchema.safeParse(createInput(result.rule)).success).toBe(true);
    },
  );

  it('shows slide numbers from 1 and stores 0-based indexes', () => {
    const form = formFromTrigger(makeTrigger({ match: { event: 'slide', slide: { index: 0 } } }));
    expect(form.slideNumber).toBe('1');
    const result = ruleFromForm(filled({ slideNumber: '3' }));
    expect(result.ok && result.rule.match.slide).toEqual({ index: 2 });
  });

  it('a new follow rule starts with offset 1', () => {
    expect(emptyForm().offset).toBe('1');
    expect(emptyForm().actionKind).toBe('follow');
  });

  it('maps each presentation mode to the matching field only', () => {
    const name = ruleFromForm(
      filled({ presentationMode: 'name', presentationName: ' Song ', presentationUuid: 'u' }),
    );
    expect(name.ok && name.rule.match.presentation).toEqual({ nameEquals: 'Song' });
    const contains = ruleFromForm(
      filled({ presentationMode: 'contains', presentationContains: 'gra' }),
    );
    expect(contains.ok && contains.rule.match.presentation).toEqual({ nameContains: 'gra' });
    const uuid = ruleFromForm(filled({ presentationMode: 'uuid', presentationUuid: 'u-1' }));
    expect(uuid.ok && uuid.rule.match.presentation).toEqual({ uuid: 'u-1' });
    const any = ruleFromForm(filled({ presentationName: 'ignored' }));
    expect(any.ok && any.rule.match.presentation).toBeUndefined();
  });

  it('reports what is missing or invalid', () => {
    const bad = ruleFromForm(
      filled({
        presentationMode: 'name',
        slideNumber: '0',
        cuelistNumber: '',
        offset: '1.5',
      }),
    );
    expect(bad).toEqual({
      ok: false,
      errors: {
        presentationName: 'required',
        slideNumber: 'range',
        cuelistNumber: 'required',
        offset: 'integer',
      },
    });
    const noAction = ruleFromForm({ ...emptyForm(), actionKind: 'run' });
    expect(noAction.ok).toBe(false);
  });

  it('ignores slide fields for a presentation event and refuses "follow" there', () => {
    const run = ruleFromForm(
      filled({
        event: 'presentation',
        actionKind: 'run',
        target: { command: 'cuelist.go', args: { cuelistNumber: 1 }, behavior: 'trigger' },
        slideNumber: '4',
      }),
    );
    expect(run.ok && run.rule.match).toEqual({ event: 'presentation' });
    expect(ruleFromForm(filled({ event: 'presentation', actionKind: 'follow' })).ok).toBe(false);
  });

  it('builds update fields that clear removed values with null', () => {
    const result = ruleFromForm(filled({}));
    if (!result.ok) throw new Error('form should be valid');
    expect(updateInput(result.rule)).toMatchObject({
      name: null,
      connectionId: null,
      continue: null,
      enabled: true,
    });
  });
});

describe('plain-language summary', () => {
  it('says what the rule does with the names in bold', () => {
    const parts = summarizeTrigger(
      t,
      {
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
      },
      names,
    );
    expect(summaryText(parts)).toBe('When Amazing Grace goes to slide 3 → GO cue 4 in Worship');
    expect(parts.filter((p) => p.strong).map((p) => p.text)).toEqual([
      'Amazing Grace',
      'slide 3',
      '4',
      'Worship',
    ]);
  });

  it('describes follow-the-slides rules with the offset', () => {
    expect(
      sentence({
        match: { event: 'slide', presentation: { nameEquals: 'Amazing Grace' } },
        action: { kind: 'goCueByIndex', cuelistNumber: 1, offset: 1 },
      }),
    ).toBe(
      'When Amazing Grace goes to any slide → follow the slides in Worship (slide 1 → cue 1, slide 2 → cue 2 …)',
    );
    expect(
      sentence({
        match: { event: 'slide' },
        action: { kind: 'goCueByIndex', cuelistNumber: 9, offset: 0 },
      }),
    ).toBe(
      'When any presentation goes to any slide → follow the slides in cuelist 9 (slide 1 → no cue, slide 2 → cue 1 …)',
    );
  });

  it('covers slide conditions, presentation events, connections and other actions', () => {
    expect(
      sentence({
        match: {
          event: 'slide',
          presentation: { nameContains: 'grace' },
          slide: { groupEquals: 'Chorus', labelEquals: 'C1', textContains: 'chains' },
        },
        action: { kind: 'command', command: 'cuelist.go', args: { cuelistNumber: 1 } },
      }),
    ).toBe(
      'When a presentation containing grace goes to a slide in Chorus, labelled C1, containing “chains” → GO the next cue in Worship',
    );
    expect(
      sentence({
        match: { event: 'presentation', presentation: { uuid: 'uuid-known' } },
        action: { kind: 'command', command: 'cuelist.release', args: { cuelistNumber: 1 } },
        connectionId: 'conn-1' as ProPresenterTrigger['connectionId'],
      }),
    ).toBe('When Known Song is selected (on Sanctuary) → Release Worship');
    expect(
      sentence({
        match: { event: 'presentation', presentation: { uuid: 'abcdef012345' } },
        action: { kind: 'command', command: 'master.blackout.toggle', args: {} },
      }),
    ).toBe('When presentation abcdef01… is selected → Blackout');
  });
});

describe('offset preview', () => {
  it('maps slide numbers to cue numbers', () => {
    expect(offsetPreview(1)).toEqual([
      { slide: 1, cue: 1 },
      { slide: 2, cue: 2 },
      { slide: 3, cue: 3 },
    ]);
    expect(offsetPreview(-1, 3).map((p) => p.cue)).toEqual([null, null, 1]);
    expect(cueForSlide(5, 0)).toBe(4);
  });
});

describe('why a rule failed', () => {
  it('explains the common errors and falls back to the code', () => {
    expect(firedErrorText(t, 'SHOW_LOCKED')).toMatch(/Show Lock is on/);
    expect(firedErrorText(t, 'FORBIDDEN')).toMatch(/Not allowed/);
    expect(firedErrorText(t, 'NOT_FOUND')).toMatch(/not found/);
    expect(firedErrorText(t, 'WEIRD')).toBe('The action failed (WEIRD).');
  });
});

describe('connection form validation', () => {
  const base = {
    name: 'Main',
    host: '192.168.1.20',
    port: '50001',
    enabled: true,
    pollFallback: true,
    fireOnConnect: false,
  };

  it('accepts a valid connection', () => {
    expect(connectionProblems(base)).toEqual({
      ok: true,
      value: { ...base, port: 50001 },
    });
    expect(connectionProblems({ ...base, host: 'propresenter.local' }).ok).toBe(true);
    expect(connectionProblems({ ...base, host: '[fe80::1]' }).ok).toBe(true);
  });

  it('flags a missing name, a URL or host:port in the host, and a bad port', () => {
    expect(connectionProblems({ ...base, name: ' ', host: '', port: '' })).toEqual({
      ok: false,
      problems: { name: 'required', host: 'required', port: 'required' },
    });
    expect(connectionProblems({ ...base, host: 'http://10.0.0.5' })).toMatchObject({
      problems: { host: 'scheme' },
    });
    expect(connectionProblems({ ...base, host: '10.0.0.5:50001' })).toMatchObject({
      problems: { host: 'portInHost' },
    });
    expect(connectionProblems({ ...base, host: 'a b' })).toMatchObject({
      problems: { host: 'badHost' },
    });
    expect(connectionProblems({ ...base, port: '70000' })).toMatchObject({
      problems: { port: 'port' },
    });
    expect(connectionProblems({ ...base, port: '12.5' })).toMatchObject({
      problems: { port: 'port' },
    });
  });
});

describe('live sync', () => {
  it('refetches connections and triggers when another session changes them', async () => {
    const { staleQueryKeys, queryKeys } = await import('../src/lib/changes.js');
    const event = (entity: string) =>
      ({ entity, op: 'update', ids: ['x'], patch: [] }) as unknown as Parameters<
        typeof staleQueryKeys
      >[0];
    expect(staleQueryKeys(event('propresenter'))).toEqual([queryKeys.proPresenterConnections]);
    expect(staleQueryKeys(event('propresenterTrigger'))).toContain(queryKeys.proPresenterTriggers);
  });
});
