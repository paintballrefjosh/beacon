import { newId, proPresenterTriggerDraftSchema, proPresenterTriggerSchema } from '@beacon/core';
import type { ProPresenterTrigger } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import {
  JsonStreamSplitter,
  parseActive,
  parsePresentation,
  parseSlideIndex,
  parseStreamMessage,
  parseVersion,
  ProtocolError,
} from '../src/integrations/propresenter/protocol.js';
import { matchingTriggers, triggerMatches } from '../src/integrations/propresenter/rules.js';
import type { RuleContext } from '../src/integrations/propresenter/rules.js';

const UUID = '11111111-1111-4111-8111-111111111111';

describe('protocol parsing', () => {
  it('reads /version', () => {
    expect(parseVersion({ version: '7.16.0', name: 'ProPresenter' })).toBe('7.16.0');
    expect(parseVersion({ api_version: 'v1' })).toBe('v1');
    expect(() => parseVersion({ name: 'x' })).toThrow(ProtocolError);
    expect(() => parseVersion('nope')).toThrow(ProtocolError);
  });

  it('reads slide_index with and without an active presentation', () => {
    expect(
      parseSlideIndex({
        presentation_index: { index: 3, presentation_id: { uuid: UUID, name: 'Amazing Grace' } },
      }),
    ).toEqual({ kind: 'slide', presentation: { uuid: UUID, name: 'Amazing Grace' }, index: 3 });
    expect(parseSlideIndex({ presentation_index: null })).toEqual({
      kind: 'slide',
      presentation: null,
      index: null,
    });
    expect(() => parseSlideIndex([])).toThrow(ProtocolError);
  });

  it('reads the active presentation and flattens slides across groups', () => {
    const body = {
      presentation: {
        id: { uuid: UUID, name: 'Song' },
        groups: [
          {
            name: 'Verse 1',
            slides: [
              { text: 'a', label: 'V1' },
              { text: 'b', label: null },
            ],
          },
          { name: 'Chorus', slides: [{ text: 'c', label: 'C' }] },
        ],
      },
    };
    expect(parseActive(body)).toEqual({
      kind: 'presentation',
      presentation: { uuid: UUID, name: 'Song' },
    });
    expect(parsePresentation(body, { uuid: UUID, name: 'x' }).slides).toEqual([
      { index: 0, label: 'V1', group: 'Verse 1', text: 'a' },
      { index: 1, label: '', group: 'Verse 1', text: 'b' },
      { index: 2, label: 'C', group: 'Chorus', text: 'c' },
    ]);
    expect(parseActive({ presentation: null })).toEqual({
      kind: 'presentation',
      presentation: null,
    });
  });

  it('maps stream messages by url and ignores other endpoints', () => {
    const data = { presentation_index: { index: 1, presentation_id: { uuid: UUID, name: 'S' } } };
    expect(parseStreamMessage({ url: 'presentation/slide_index', data })).toMatchObject({
      kind: 'slide',
      index: 1,
    });
    expect(parseStreamMessage({ url: '/v1/presentation/slide_index', data })).toMatchObject({
      kind: 'slide',
    });
    expect(parseStreamMessage({ url: 'timer/system_time', data: 1 })).toBeNull();
    expect(() => parseStreamMessage({ nope: 1 })).toThrow(ProtocolError);
  });
});

describe('JsonStreamSplitter', () => {
  const messages = [
    { url: 'a', data: { text: 'with } brace and "quote" and \\ backslash' } },
    { url: 'b', data: { nested: { list: [1, { x: '{' }] }, ünï: 'cödé ✓' } },
    { url: 'c', data: [] },
  ];

  const feedAll = (bytes: Buffer, sizes: number[]): unknown[] => {
    const splitter = new JsonStreamSplitter();
    const out: unknown[] = [];
    let at = 0;
    let i = 0;
    while (at < bytes.length) {
      const size = sizes[i++ % sizes.length] as number;
      for (const text of splitter.push(bytes.subarray(at, at + size))) out.push(JSON.parse(text));
      at += size;
    }
    return out;
  };

  it.each([
    ['CRLF CRLF', '\r\n\r\n'],
    ['newline', '\n'],
    ['nothing', ''],
    ['commas and spaces', ' , '],
  ])('splits values separated by %s at every chunk size', (_name, delimiter) => {
    const bytes = Buffer.from(messages.map((m) => JSON.stringify(m)).join(delimiter) + delimiter);
    for (const size of [1, 2, 3, 5, 7, 16, 1000]) {
      expect(feedAll(bytes, [size])).toEqual(messages);
    }
    expect(feedAll(bytes, [1, 4, 2, 9])).toEqual(messages);
  });

  it('keeps a multi-byte character cut in half by a chunk boundary', () => {
    const bytes = Buffer.from(JSON.stringify({ t: '✓✓✓' }));
    const cut = bytes.indexOf(0xe2) + 1; // inside the first check mark
    const splitter = new JsonStreamSplitter();
    expect(splitter.push(bytes.subarray(0, cut))).toEqual([]);
    const out = splitter.push(bytes.subarray(cut));
    expect(JSON.parse(out[0] as string)).toEqual({ t: '✓✓✓' });
  });

  it('refuses a message that never ends', () => {
    const splitter = new JsonStreamSplitter(64);
    expect(() => splitter.push('{"a":"' + 'x'.repeat(100))).toThrow(ProtocolError);
  });
});

function trigger(draft: unknown, order = 0): ProPresenterTrigger {
  const parsed = proPresenterTriggerDraftSchema.parse(draft);
  return proPresenterTriggerSchema.parse({ id: newId(), ...parsed, order });
}

const ctx = (over: Partial<RuleContext> = {}): RuleContext => ({
  connectionId: newId(),
  event: 'slide',
  presentation: { uuid: UUID, name: 'Amazing Grace' },
  slideIndex: 2,
  slide: { index: 2, label: 'Chorus A', group: 'Chorus', text: 'I once was lost' },
  ...over,
});
const go = { kind: 'goCueByIndex', cuelistNumber: 1 } as const;

describe('trigger schema', () => {
  it('rejects slide matching on a presentation event and goCueByIndex outside slide events', () => {
    expect(
      proPresenterTriggerDraftSchema.safeParse({
        match: { event: 'presentation', slide: { index: 1 } },
        action: { kind: 'command', command: 'cuelist.go', args: {} },
      }).success,
    ).toBe(false);
    expect(
      proPresenterTriggerDraftSchema.safeParse({ match: { event: 'presentation' }, action: go })
        .success,
    ).toBe(false);
    const ok = proPresenterTriggerDraftSchema.parse({ match: { event: 'slide' }, action: go });
    expect(ok.enabled).toBe(true);
  });
});

describe('trigger matching', () => {
  const t = (match: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    trigger({ match: { event: 'slide', ...match }, action: go, ...extra });

  it('matches the event', () => {
    expect(triggerMatches(t({}), ctx())).toBe(true);
    expect(triggerMatches(t({}), ctx({ event: 'presentation', slideIndex: null }))).toBe(false);
    expect(
      triggerMatches(
        trigger({
          match: { event: 'presentation' },
          action: { kind: 'command', command: 'cuelist.go', args: {} },
        }),
        ctx({ event: 'presentation', slideIndex: null }),
      ),
    ).toBe(true);
  });

  it('matches presentation uuid, nameEquals and nameContains (case-insensitive)', () => {
    expect(triggerMatches(t({ presentation: { uuid: UUID } }), ctx())).toBe(true);
    expect(triggerMatches(t({ presentation: { uuid: 'other' } }), ctx())).toBe(false);
    expect(triggerMatches(t({ presentation: { nameEquals: 'amazing grace' } }), ctx())).toBe(true);
    expect(triggerMatches(t({ presentation: { nameEquals: 'Amazing' } }), ctx())).toBe(false);
    expect(triggerMatches(t({ presentation: { nameContains: 'ZING gra' } }), ctx())).toBe(true);
    expect(triggerMatches(t({ presentation: { nameContains: 'Holy' } }), ctx())).toBe(false);
    // All given fields must match.
    expect(triggerMatches(t({ presentation: { uuid: UUID, nameContains: 'Holy' } }), ctx())).toBe(
      false,
    );
  });

  it('matches slide index, label, group and text', () => {
    expect(triggerMatches(t({ slide: { index: 2 } }), ctx())).toBe(true);
    expect(triggerMatches(t({ slide: { index: 0 } }), ctx())).toBe(false);
    expect(triggerMatches(t({ slide: { labelEquals: 'chorus a' } }), ctx())).toBe(true);
    expect(triggerMatches(t({ slide: { labelEquals: 'Chorus' } }), ctx())).toBe(false);
    expect(triggerMatches(t({ slide: { groupEquals: 'chorus' } }), ctx())).toBe(true);
    expect(triggerMatches(t({ slide: { groupEquals: 'Verse' } }), ctx())).toBe(false);
    expect(triggerMatches(t({ slide: { textContains: 'ONCE WAS' } }), ctx())).toBe(true);
    expect(triggerMatches(t({ slide: { textContains: 'found' } }), ctx())).toBe(false);
    expect(
      triggerMatches(
        t({ slide: { index: 2, groupEquals: 'Chorus', textContains: 'lost' } }),
        ctx(),
      ),
    ).toBe(true);
  });

  it('does not guess when the slide details are unknown', () => {
    expect(
      triggerMatches(t({ slide: { labelEquals: 'Chorus A' } }), ctx({ slide: undefined })),
    ).toBe(false);
    // The index alone needs no slide details.
    expect(triggerMatches(t({ slide: { index: 2 } }), ctx({ slide: undefined }))).toBe(true);
  });

  it('limits a trigger to one connection', () => {
    const c = ctx();
    expect(triggerMatches(t({}, { connectionId: c.connectionId }), c)).toBe(true);
    expect(triggerMatches(t({}, { connectionId: newId() }), c)).toBe(false);
  });
});

describe('first match wins unless continue', () => {
  it('stops at the first match, skips disabled rules, follows continue', () => {
    const a = trigger({ match: { event: 'slide', slide: { index: 9 } }, action: go }, 0);
    const b = trigger({ match: { event: 'slide' }, action: go, enabled: false }, 1);
    const c = trigger({ match: { event: 'slide' }, action: go, continue: true }, 2);
    const d = trigger({ match: { event: 'slide' }, action: go }, 3);
    const e = trigger({ match: { event: 'slide' }, action: go }, 4);
    expect(matchingTriggers([a, b, c, d, e], ctx()).map((x) => x.id)).toEqual([c.id, d.id]);
    expect(matchingTriggers([a, b], ctx())).toEqual([]);
  });
});
