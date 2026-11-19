import { getCommandDefinition, newId } from '@beacon/core';
import type { BindingDraft, CuelistId, SurfaceId } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import {
  BindingEngine,
  BUILT_IN_TEMPLATES,
  detectTemplate,
  expandTemplatePreset,
  getTemplate,
  listTemplates,
  midiToInputEvent,
  setArgPath,
  surfaceTemplateSchema,
} from '../src/index.js';
import type { SurfaceInputEvent, SurfaceTemplate } from '../src/index.js';

const SURFACE = newId<SurfaceId>();
const FAKE_CUELIST = newId<CuelistId>();

const EXPECTED_IDS = [
  'akai-apc-mini-mk2',
  'akai-apc40-mk2',
  'novation-launchpad-mini-mk3',
  'novation-launchpad-x',
  'behringer-x-touch-compact',
  'behringer-x-touch-mini',
  'korg-nanokontrol2',
];

/** What the dispatcher does before running a command: cuelistNumber -> cuelistId. */
function substituteCuelist(args: Record<string, unknown>): Record<string, unknown> {
  const { cuelistNumber, ...rest } = args;
  return cuelistNumber === undefined ? rest : { ...rest, cuelistId: FAKE_CUELIST };
}

/** A concrete input for the fader/relative level so the whole command input can be validated. */
function withLevel(draft: BindingDraft): Record<string, unknown> {
  const options = draft.options;
  if (draft.behavior === 'fader') {
    return setArgPath(draft.args, options?.levelArg ?? 'level', 0.5);
  }
  if (draft.behavior === 'relative') {
    return setArgPath(draft.args, options?.levelArg ?? 'delta', 0.01);
  }
  return draft.args;
}

function expandAll(template: SurfaceTemplate): { presetId: string; drafts: BindingDraft[] }[] {
  return template.presets.map((preset) => ({
    presetId: preset.id,
    drafts: expandTemplatePreset(template, { presetId: preset.id, surfaceId: SURFACE }),
  }));
}

describe('built-in templates', () => {
  it('ships the expected hardware', () => {
    expect(listTemplates().map((t) => t.id)).toEqual(EXPECTED_IDS);
    expect(getTemplate('akai-apc-mini-mk2')?.name).toBe('Akai APC mini mk2');
    expect(getTemplate('nope')).toBeUndefined();
  });

  it('are all flagged unverified (nobody has tested them on hardware yet)', () => {
    for (const t of BUILT_IN_TEMPLATES) {
      expect(t.verified, t.id).toBe(false);
      expect(t.notes.length, t.id).toBeGreaterThan(0);
    }
  });

  it('re-parse cleanly through the template schema', () => {
    for (const t of BUILT_IN_TEMPLATES) {
      expect(surfaceTemplateSchema.safeParse(JSON.parse(JSON.stringify(t))).success, t.id).toBe(
        true,
      );
    }
  });

  it('have unique control ids and no two controls sending the same thing', () => {
    for (const t of BUILT_IN_TEMPLATES) {
      const ids = t.controls.map((c) => c.id);
      expect(new Set(ids).size, `${t.id} control ids`).toBe(ids.length);
      const inputs = t.controls.map((c) =>
        JSON.stringify([c.input.kind, c.input.channel ?? 0, c.input.number ?? -1, c.input.address]),
      );
      const dupes = inputs.filter((x, i) => inputs.indexOf(x) !== i);
      expect(dupes, `${t.id} duplicate inputs`).toEqual([]);
    }
  });

  it('describe devices with the documented control counts', () => {
    const count = (id: string, type: string) =>
      getTemplate(id)?.controls.filter((c) => c.type === type).length;
    expect(count('akai-apc-mini-mk2', 'pad')).toBe(64);
    expect(count('akai-apc-mini-mk2', 'fader')).toBe(9);
    expect(count('akai-apc40-mk2', 'pad')).toBe(40);
    expect(count('novation-launchpad-mini-mk3', 'pad')).toBe(64);
    expect(count('behringer-x-touch-compact', 'fader')).toBe(9);
    expect(count('behringer-x-touch-mini', 'encoder')).toBe(8);
    expect(count('korg-nanokontrol2', 'fader')).toBe(8);
  });

  it('APC mini mk2 pads are notes 0..63 bottom-left first, faders CC 48..56', () => {
    const t = getTemplate('akai-apc-mini-mk2');
    const control = (id: string) => t?.controls.find((c) => c.id === id)?.input;
    expect(control('pad-r1-c1')).toEqual({ kind: 'midi-note', channel: 1, number: 0 });
    expect(control('pad-r1-c8')).toEqual({ kind: 'midi-note', channel: 1, number: 7 });
    expect(control('pad-r8-c8')).toEqual({ kind: 'midi-note', channel: 1, number: 63 });
    expect(control('fader-1')).toEqual({ kind: 'midi-cc', channel: 1, number: 48 });
    expect(control('fader-master')).toEqual({ kind: 'midi-cc', channel: 1, number: 56 });
  });

  it('detects a template from a MIDI port name', () => {
    expect(detectTemplate('APC mini mk2 Control')?.id).toBe('akai-apc-mini-mk2');
    expect(detectTemplate('nanoKONTROL2 SLIDER/KNOB')?.id).toBe('korg-nanokontrol2');
    expect(detectTemplate('Launchpad X LPX MIDI')?.id).toBe('novation-launchpad-x');
    expect(detectTemplate('Some Synth')).toBeUndefined();
  });

  for (const template of BUILT_IN_TEMPLATES) {
    describe(template.id, () => {
      it('every preset expands to valid bindings of registered commands', () => {
        for (const { presetId, drafts } of expandAll(template)) {
          expect(drafts.length, presetId).toBeGreaterThan(0);
          for (const draft of drafts) {
            const where = `${template.id}/${presetId} ${draft.command} ${JSON.stringify(draft.input)}`;
            for (const commandName of [draft.command, draft.options?.offCommand]) {
              if (commandName === undefined) continue;
              const def = getCommandDefinition(commandName);
              expect(def, `${where}: command ${commandName} exists`).toBeDefined();
              const input = def?.input.safeParse(substituteCuelist(withLevel(draft)));
              expect(input?.success, `${where}: ${JSON.stringify(input?.error?.issues)}`).toBe(
                true,
              );
              // playback commands from a surface must be allowed to run
              expect(def?.permission, where).toBe('playback.run');
            }
            expect(draft.surfaceId).toBe(SURFACE);
            if (draft.feedback) {
              // the LED/motor target resolved to a real address
              expect(draft.feedback.kind).not.toBe('osc');
              expect(
                draft.feedback.number !== undefined || draft.feedback.kind === 'midi-pitchbend',
              ).toBe(true);
            }
          }
        }
      });

      it('presets never bind one control twice', () => {
        for (const { presetId, drafts } of expandAll(template)) {
          const seen = drafts.map((d) =>
            JSON.stringify([
              d.input.kind,
              d.input.channel ?? 0,
              d.input.number ?? -1,
              d.input.address,
            ]),
          );
          expect(seen.length, `${template.id}/${presetId}`).toBe(new Set(seen).size);
        }
      });

      it('presets only use inputs the device has', () => {
        const known = new Set(
          template.controls.map((c) =>
            JSON.stringify([c.input.kind, c.input.channel ?? 0, c.input.number ?? -1]),
          ),
        );
        for (const { presetId, drafts } of expandAll(template)) {
          for (const d of drafts) {
            expect(
              known.has(JSON.stringify([d.input.kind, d.input.channel ?? 0, d.input.number ?? -1])),
              `${presetId}`,
            ).toBe(true);
          }
        }
      });

      it('honours the firstCuelist option', () => {
        const first = template.presets.find((p) => 'firstCuelist' in p.options);
        if (!first) return;
        const drafts = expandTemplatePreset(template, {
          presetId: first.id,
          surfaceId: SURFACE,
          options: { firstCuelist: 11 },
        });
        const numbers = new Set(
          drafts.flatMap((d) =>
            typeof d.args['cuelistNumber'] === 'number' ? [d.args['cuelistNumber']] : [],
          ),
        );
        expect([...numbers].sort((a, b) => a - b)).toEqual([11, 12, 13, 14, 15, 16, 17, 18]);
        for (const d of drafts) {
          const n =
            d.feedback?.source && 'cuelistNumber' in d.feedback.source
              ? d.feedback.source.cuelistNumber
              : undefined;
          if (n !== undefined) expect(n).toBeGreaterThanOrEqual(11);
        }
      });
    });
  }
});

describe('APC mini mk2 "Cuelist playback" preset', () => {
  const template = getTemplate('akai-apc-mini-mk2') as SurfaceTemplate;
  const drafts = expandTemplatePreset(template, { surfaceId: SURFACE });
  const at = (note: number) =>
    drafts.find((d) => d.input.kind === 'midi-note' && d.input.number === note);

  it('is the default preset with 85 bindings', () => {
    expect(template.presets[0]?.id).toBe('cuelist-playback');
    expect(drafts).toHaveLength(85);
  });

  it('maps columns to cuelists and rows to GO / Back / Release / jump', () => {
    expect(at(0)).toMatchObject({ command: 'cuelist.go', args: { cuelistNumber: 1 } });
    expect(at(7)).toMatchObject({ command: 'cuelist.go', args: { cuelistNumber: 8 } });
    expect(at(8)).toMatchObject({ command: 'cuelist.back', args: { cuelistNumber: 1 } });
    expect(at(18)).toMatchObject({ command: 'cuelist.release', args: { cuelistNumber: 3 } });
    // top row (note 56..63) = cue 1, row 4 (note 24..31) = cue 5
    expect(at(56)).toMatchObject({
      command: 'cuelist.jump',
      args: { cuelistNumber: 1, cueNumber: '1' },
    });
    expect(at(24)).toMatchObject({
      command: 'cuelist.jump',
      args: { cuelistNumber: 1, cueNumber: '5' },
    });
    expect(at(63)).toMatchObject({
      command: 'cuelist.jump',
      args: { cuelistNumber: 8, cueNumber: '1' },
    });
  });

  it('GO buttons carry cuelist.active feedback on the same note', () => {
    expect(at(2)?.feedback).toMatchObject({
      kind: 'midi-note',
      number: 2,
      channel: 1,
      source: { kind: 'cuelist.active', cuelistNumber: 3 },
    });
    expect(at(18)?.feedback?.source).toEqual({ kind: 'cuelist.running', cuelistNumber: 3 });
  });

  it('track buttons also GO, scene buttons are blackout / tempo / release all / house look', () => {
    expect(at(102)).toMatchObject({ command: 'cuelist.go', args: { cuelistNumber: 3 } });
    expect(at(112)).toMatchObject({ command: 'master.blackout.toggle' });
    expect(at(113)).toMatchObject({ command: 'tempo.tap' });
    expect(at(114)).toMatchObject({ command: 'cuelist.releaseAll' });
    expect(at(115)).toMatchObject({ command: 'playback.restoreHouseLook' });
  });

  it('faders are cuelist masters with soft takeover; the master fader is the Grand Master', () => {
    const fader = (n: number) =>
      drafts.find((d) => d.input.kind === 'midi-cc' && d.input.number === n);
    expect(fader(48)).toMatchObject({
      command: 'cuelist.setMaster',
      behavior: 'fader',
      args: { cuelistNumber: 1 },
      options: { pickup: true },
    });
    expect(fader(55)).toMatchObject({ args: { cuelistNumber: 8 } });
    expect(fader(56)).toMatchObject({ command: 'master.grand.set', behavior: 'fader' });
  });

  it('runs end to end: a pad press dispatches GO for the right cuelist number', () => {
    const engine = new BindingEngine();
    engine.setBindings(
      drafts.map((d, i) => ({
        ...d,
        id: `00000000-0000-7000-8000-${String(i).padStart(12, '0')}` as never,
      })),
    );
    const press = midiToInputEvent(SURFACE, {
      type: 'noteOn',
      channel: 1,
      note: 3,
      velocity: 127,
    }) as SurfaceInputEvent;
    expect(engine.handle(press)).toMatchObject([
      { type: 'dispatch', command: 'cuelist.go', args: { cuelistNumber: 4 } },
    ]);
  });

  it('the faders-only preset has 9 bindings', () => {
    expect(
      expandTemplatePreset(template, { presetId: 'faders-only', surfaceId: SURFACE }),
    ).toHaveLength(9);
  });
});

describe('expansion errors', () => {
  const template = getTemplate('akai-apc-mini-mk2') as SurfaceTemplate;

  it('rejects an unknown preset and broken placeholders', () => {
    expect(() => expandTemplatePreset(template, { presetId: 'nope', surfaceId: SURFACE })).toThrow(
      /no preset/,
    );
    const broken: SurfaceTemplate = {
      ...template,
      presets: [
        {
          id: 'broken',
          name: 'Broken',
          description: '',
          options: {},
          bindings: [
            {
              control: 'pad-r1-c1',
              command: 'cuelist.go',
              args: { cuelistNumber: '{missing}' },
              behavior: 'trigger',
            },
          ],
        },
      ],
    };
    expect(() => expandTemplatePreset(broken, { surfaceId: SURFACE })).toThrow(/unknown variable/);
    const unknownControl: SurfaceTemplate = {
      ...broken,
      presets: [
        {
          ...(broken.presets[0] as SurfaceTemplate['presets'][number]),
          bindings: [
            { control: 'pad-r9-c9', command: 'cuelist.go', args: {}, behavior: 'trigger' },
          ],
        },
      ],
    };
    expect(() => expandTemplatePreset(unknownControl, { surfaceId: SURFACE })).toThrow(
      /unknown control/,
    );
  });

  it('feedback on a control without an LED falls back to its own CC/note', () => {
    const fb: SurfaceTemplate = {
      ...template,
      presets: [
        {
          id: 'x',
          name: 'x',
          description: '',
          options: {},
          bindings: [
            {
              control: 'fader-1',
              command: 'cuelist.setMaster',
              args: { cuelistNumber: 1 },
              behavior: 'fader',
              feedback: { source: { kind: 'master.grand' } },
            },
          ],
        },
      ],
    };
    expect(expandTemplatePreset(fb, { surfaceId: SURFACE })).toHaveLength(1);
  });
});
