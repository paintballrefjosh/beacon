import { newId } from '@beacon/core';
import type { Binding, BindingId, Surface, SurfaceId } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import {
  EMPTY_FEEDBACK_STATE,
  FeedbackEngine,
  bytesToHex,
  expandTemplatePreset,
  feedbackForBinding,
  feedbackSourceValue,
  getTemplate,
} from '../src/index.js';
import type { FeedbackOutput, FeedbackState } from '../src/index.js';

const SURFACE = newId<SurfaceId>();

const state = (partial: Partial<FeedbackState> = {}): FeedbackState => ({
  ...EMPTY_FEEDBACK_STATE,
  cuelists: [
    { number: 1, active: false, running: false, master: 1 },
    { number: 2, active: false, running: false, master: 0.5 },
  ],
  grandMaster: 1,
  ...partial,
});

function surface(templateId?: string): Surface {
  return {
    id: SURFACE,
    name: 'Test',
    kind: 'midi',
    midi: { inputName: 'x' },
    enabled: true,
    ...(templateId ? { templateId } : {}),
  };
}

function fromTemplate(templateId: string, presetId?: string): Binding[] {
  const template = getTemplate(templateId);
  if (!template) throw new Error('no template');
  return expandTemplatePreset(template, { presetId, surfaceId: SURFACE }).map((draft) => ({
    ...draft,
    id: newId<BindingId>(),
  }));
}

function engineFor(templateId: string): { engine: FeedbackEngine; bindings: Binding[] } {
  const bindings = fromTemplate(templateId);
  const engine = new FeedbackEngine();
  engine.setSurfaces([surface(templateId)]);
  engine.setBindings(bindings);
  return { engine, bindings };
}

const midi = (outputs: FeedbackOutput[]) =>
  outputs.flatMap((o) => (o.transport === 'midi' ? [o] : []));
const hex = (outputs: FeedbackOutput[]) => midi(outputs).map((o) => bytesToHex(o.bytes));
/** Look up the output for a note on the first (default) channel-independent key. */
const byNote = (outputs: FeedbackOutput[], note: number) =>
  midi(outputs).find((o) => o.message.type === 'noteOn' && o.message.note === note);

function binding(partial: Partial<Binding> & Pick<Binding, 'feedback'>): Binding {
  return {
    id: newId<BindingId>(),
    surfaceId: SURFACE,
    input: { kind: 'midi-note', channel: 1, number: 10 },
    command: 'cuelist.go',
    args: { cuelistNumber: 1 },
    behavior: 'trigger',
    ...partial,
  };
}

describe('feedbackSourceValue', () => {
  it('reads every source from the state', () => {
    const s = state({
      cuelists: [{ number: 3, active: true, running: false, master: 0.25 }],
      grandMaster: 0.75,
      blackout: true,
      blind: true,
      beatPhase: 0.1,
    });
    expect(feedbackSourceValue({ kind: 'cuelist.active', cuelistNumber: 3 }, s)).toEqual({
      kind: 'bool',
      on: true,
    });
    expect(feedbackSourceValue({ kind: 'cuelist.running', cuelistNumber: 3 }, s)).toEqual({
      kind: 'bool',
      on: false,
    });
    expect(feedbackSourceValue({ kind: 'cuelist.master', cuelistNumber: 3 }, s)).toEqual({
      kind: 'level',
      level: 0.25,
    });
    expect(feedbackSourceValue({ kind: 'master.grand' }, s)).toEqual({
      kind: 'level',
      level: 0.75,
    });
    expect(feedbackSourceValue({ kind: 'master.blackout' }, s)).toEqual({ kind: 'bool', on: true });
    expect(feedbackSourceValue({ kind: 'programmer.blind' }, s)).toEqual({
      kind: 'bool',
      on: true,
    });
    expect(feedbackSourceValue({ kind: 'tempo.beat' }, s)).toEqual({ kind: 'bool', on: true });
    expect(feedbackSourceValue({ kind: 'tempo.beat' }, { ...s, beatPhase: 0.5 })).toEqual({
      kind: 'bool',
      on: false,
    });
  });

  it('treats a cuelist the show does not have as off / zero', () => {
    expect(feedbackSourceValue({ kind: 'cuelist.active', cuelistNumber: 99 }, state())).toEqual({
      kind: 'bool',
      on: false,
    });
    expect(feedbackSourceValue({ kind: 'cuelist.master', cuelistNumber: 99 }, state())).toEqual({
      kind: 'level',
      level: 0,
    });
  });
});

describe('feedbackForBinding', () => {
  it('defaults to velocity 127/0 on the binding channel and note', () => {
    const b = binding({ feedback: { kind: 'midi-note', source: { kind: 'master.blackout' } } });
    const on = feedbackForBinding(b, undefined, state({ blackout: true }));
    const off = feedbackForBinding(b, undefined, state());
    expect(on && 'bytes' in on ? bytesToHex(on.bytes) : '').toBe('90 0a 7f');
    expect(off && 'bytes' in off ? bytesToHex(off.bytes) : '').toBe('90 0a 00');
  });

  it('on/off overrides win over the template', () => {
    const b = binding({
      feedback: {
        kind: 'midi-note',
        source: { kind: 'cuelist.active', cuelistNumber: 1 },
        on: { value: 53, channel: 11 },
        off: { value: 1 },
      },
    });
    const s = state({ cuelists: [{ number: 1, active: true, running: false, master: 1 }] });
    const apc = getTemplate('akai-apc-mini-mk2');
    const on = feedbackForBinding(b, apc, s);
    const off = feedbackForBinding(b, apc, state());
    expect(on?.transport === 'midi' && bytesToHex(on.bytes)).toBe('9a 0a 35');
    expect(off?.transport === 'midi' && bytesToHex(off.bytes)).toBe('90 0a 01');
  });

  it('numeric sources scale to 7 bits, 14 bits (pitch bend) or a float (OSC)', () => {
    const cc = binding({
      input: { kind: 'midi-cc', channel: 1, number: 20 },
      feedback: { kind: 'midi-cc', source: { kind: 'cuelist.master', cuelistNumber: 2 } },
    });
    const bend = binding({
      input: { kind: 'midi-pitchbend', channel: 4 },
      feedback: { kind: 'midi-pitchbend', source: { kind: 'master.grand' } },
    });
    const osc = binding({
      feedback: {
        kind: 'osc',
        address: '/1/fader2',
        source: { kind: 'cuelist.master', cuelistNumber: 2 },
      },
    });
    const ccOut = feedbackForBinding(cc, undefined, state());
    expect(ccOut?.transport === 'midi' && bytesToHex(ccOut.bytes)).toBe('b0 14 40'); // 0.5 -> 64
    const bendOut = feedbackForBinding(bend, undefined, state({ grandMaster: 1 }));
    expect(bendOut?.transport === 'midi' && bytesToHex(bendOut.bytes)).toBe('e3 7f 7f');
    const oscOut = feedbackForBinding(osc, undefined, state());
    expect(oscOut).toMatchObject({
      transport: 'osc',
      address: '/1/fader2',
      args: [{ type: 'f', value: 0.5 }],
    });
  });

  it('boolean sources on OSC send 1.0 / 0.0; bindings without a usable target give nothing', () => {
    const osc = binding({
      feedback: { kind: 'osc', address: '/x', source: { kind: 'master.blackout' } },
    });
    expect(feedbackForBinding(osc, undefined, state({ blackout: true }))).toMatchObject({
      args: [{ value: 1 }],
    });
    expect(feedbackForBinding({ ...osc, feedback: undefined }, undefined, state())).toBeNull();
    const noNumber = binding({
      input: { kind: 'osc', address: '/y' },
      feedback: { kind: 'midi-note', source: { kind: 'master.blackout' } },
    });
    expect(feedbackForBinding(noNumber, undefined, state())).toBeNull();
  });
});

describe('APC mini mk2 LED mapping', () => {
  it('lights the GO pad green (100 %) when active and dim green when idle', () => {
    const { engine } = engineFor('akai-apc-mini-mk2');
    const idle = engine.update(state());
    // pad row 1, column 1 = note 0; column 2 = note 1
    expect(hex([byNote(idle, 0) as FeedbackOutput])).toEqual(['90 00 15']); // ch1 (10 %), green 21
    const active = engine.update(
      state({
        cuelists: [
          { number: 1, active: true, running: false, master: 1 },
          { number: 2, active: false, running: false, master: 1 },
        ],
      }),
    );
    expect(hex([byNote(active, 0) as FeedbackOutput])).toEqual(['96 00 15']); // ch7 (100 %), green 21
  });

  it('pulses the Release pad orange while the cuelist is fading', () => {
    const { engine } = engineFor('akai-apc-mini-mk2');
    engine.update(state());
    const running = engine.update(
      state({
        cuelists: [
          { number: 1, active: true, running: true, master: 1 },
          { number: 2, active: false, running: false, master: 1 },
        ],
      }),
    );
    // Release pad: row 3 column 1 = note 16, pulsing 1/4 (channel 10), orange 9
    expect(hex([byNote(running, 16) as FeedbackOutput])).toEqual(['99 10 09']);
  });

  it('Back pad red, jump pads blue, blackout on the mono scene button', () => {
    const { engine } = engineFor('akai-apc-mini-mk2');
    const all = engine.update(
      state({
        blackout: true,
        cuelists: [
          { number: 1, active: true, running: false, master: 1 },
          { number: 2, active: false, running: false, master: 1 },
        ],
      }),
    );
    expect(hex([byNote(all, 8) as FeedbackOutput])).toEqual(['96 08 05']); // back, red 5 at 100 %
    expect(hex([byNote(all, 24) as FeedbackOutput])).toEqual(['93 18 2d']); // row 4 jump pad: blue 45, ch4
    expect(hex([byNote(all, 9) as FeedbackOutput])).toEqual(['90 09 05']); // column 2 back, idle: dim red
    // scene 1 (note 112): blackout, mono button velocity 1; track buttons are 100..107
    expect(hex([byNote(all, 112) as FeedbackOutput])).toEqual(['90 70 01']);
    expect(hex([byNote(all, 100) as FeedbackOutput])).toEqual(['90 64 01']); // track 1 active
    expect(hex([byNote(all, 101) as FeedbackOutput])).toEqual(['90 65 00']); // track 2 idle
  });
});

describe('diffing', () => {
  it('sends everything the first time, then only changes', () => {
    const { engine } = engineFor('akai-apc-mini-mk2');
    const first = engine.update(state());
    expect(first.length).toBeGreaterThan(60);
    expect(engine.update(state())).toEqual([]);
    expect(engine.update(state({ grandMaster: 0.3 }))).toEqual([]); // nothing shows the grand master

    const changed = engine.update(
      state({
        cuelists: [
          { number: 1, active: true, running: false, master: 1 },
          { number: 2, active: false, running: false, master: 1 },
        ],
      }),
    );
    // column 1: GO pad, Back pad, 5 jump pads and the track button = 8 LEDs, nothing else
    expect(changed).toHaveLength(8);
    expect(new Set(changed.map((o) => o.key)).size).toBe(8);
    expect(
      engine.update(
        state({
          cuelists: [
            { number: 1, active: true, running: false, master: 1 },
            { number: 2, active: false, running: false, master: 1 },
          ],
        }),
      ),
    ).toEqual([]);
  });

  it('a changed brightness channel counts as a change for the same LED', () => {
    const { engine } = engineFor('akai-apc-mini-mk2');
    engine.update(state());
    const active = engine.update(
      state({ cuelists: [{ number: 1, active: true, running: false, master: 1 }] }),
    );
    const goPad = byNote(active, 0);
    expect(goPad && bytesToHex(goPad.bytes)).toBe('96 00 15');
  });

  it('invalidate() makes a surface resend everything; refresh() ignores the cache', () => {
    const { engine } = engineFor('akai-apc-mini-mk2');
    const first = engine.update(state());
    expect(engine.update(state())).toEqual([]);
    engine.invalidate(SURFACE);
    expect(engine.update(state())).toHaveLength(first.length);
    expect(engine.refresh(state())).toHaveLength(first.length);
    expect(engine.update(state())).toEqual([]);
    engine.invalidate();
    expect(engine.update(state())).toHaveLength(first.length);
  });

  it('does a periodic full refresh when given the clock', () => {
    const { engine } = engineFor('akai-apc-mini-mk2');
    const first = engine.update(state(), 0);
    expect(first.length).toBeGreaterThan(0); // first call is a full refresh
    expect(engine.update(state(), 5000)).toEqual([]);
    expect(engine.update(state(), 9999)).toEqual([]);
    expect(engine.update(state(), 10_000)).toHaveLength(first.length);
    expect(engine.update(state(), 10_500)).toEqual([]);
  });

  it('refresh(EMPTY) blanks LEDs and disabled surfaces send nothing', () => {
    const { engine, bindings } = engineFor('akai-apc-mini-mk2');
    engine.update(state({ blackout: true }));
    const blank = engine.refresh(EMPTY_FEEDBACK_STATE);
    expect(
      byNote(blank, 112) &&
        bytesToHex((byNote(blank, 112) as FeedbackOutput & { bytes: Uint8Array }).bytes),
    ).toBe('90 70 00');
    engine.setSurfaces([{ ...surface('akai-apc-mini-mk2'), enabled: false }]);
    expect(engine.refresh(state())).toEqual([]);
    expect(bindings.length).toBeGreaterThan(0);
  });

  it('later bindings win a shared LED', () => {
    const a = binding({ feedback: { kind: 'midi-note', source: { kind: 'master.blackout' } } });
    const b = binding({ feedback: { kind: 'midi-note', source: { kind: 'programmer.blind' } } });
    const engine = new FeedbackEngine();
    engine.setBindings([a, b]);
    const out = engine.update(state({ blackout: true, blind: false }));
    expect(out).toHaveLength(1);
    expect(hex(out)).toEqual(['90 0a 00']);
  });
});

describe('other templates', () => {
  it('X-Touch Compact motor faders follow the cuelist masters on their own channel', () => {
    const { engine } = engineFor('behringer-x-touch-compact');
    const out = engine.update(
      state({
        cuelists: [
          { number: 1, active: false, running: false, master: 1 },
          { number: 2, active: false, running: false, master: 0 },
        ],
        grandMaster: 0.5,
      }),
    );
    const bends = midi(out).filter((o) => o.message.type === 'pitchBend');
    const byChannel = new Map(
      bends.map((o) => [o.message.type === 'pitchBend' ? o.message.channel : 0, o.message]),
    );
    expect(byChannel.get(1)).toMatchObject({ value: 16383 });
    expect(byChannel.get(2)).toMatchObject({ value: 0 });
    expect(byChannel.get(9)).toMatchObject({ value: 8192 }); // master fader
    // moving a cuelist master only resends that fader
    const moved = engine.update(
      state({
        cuelists: [
          { number: 1, active: false, running: false, master: 1 },
          { number: 2, active: false, running: false, master: 0.25 },
        ],
        grandMaster: 0.5,
      }),
    );
    expect(hex(moved)).toEqual(['e1 00 20']); // 0.25 * 16383 = 4096
  });

  it('nanoKONTROL2 button LEDs use CC 127/0', () => {
    const { engine } = engineFor('korg-nanokontrol2');
    const out = engine.update(
      state({ cuelists: [{ number: 1, active: true, running: false, master: 1 }] }),
    );
    const solo1 = midi(out).find((o) => o.message.type === 'cc' && o.message.controller === 32);
    expect(solo1 && bytesToHex(solo1.bytes)).toBe('b0 20 7f');
    const solo2 = midi(out).find((o) => o.message.type === 'cc' && o.message.controller === 33);
    expect(solo2 && bytesToHex(solo2.bytes)).toBe('b0 21 00');
  });

  it('Launchpad pads use static colour on channel 1 and pulse on channel 3', () => {
    const { engine } = engineFor('novation-launchpad-mini-mk3');
    const out = engine.update(
      state({ cuelists: [{ number: 1, active: true, running: true, master: 1 }] }),
    );
    expect(hex([byNote(out, 11) as FeedbackOutput])).toEqual(['90 0b 15']); // GO pad: green 21, static
    expect(hex([byNote(out, 31) as FeedbackOutput])).toEqual(['92 1f 09']); // release pad: orange pulsing
    // top buttons are CC LEDs
    const blackout = midi(out).find((o) => o.message.type === 'cc' && o.message.controller === 91);
    expect(blackout && bytesToHex(blackout.bytes)).toBe('b0 5b 07'); // blackout off: dim red
  });
});
