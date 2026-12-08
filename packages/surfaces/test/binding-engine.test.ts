import { newId } from '@beacon/core';
import type { Binding, BindingId, SurfaceId } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import {
  BindingEngine,
  decodeRelative,
  keyToInputEvent,
  midiToInputEvent,
  oscToInputEvent,
  oscFloat,
  resolveCuelistArgs,
  setArgPath,
} from '../src/index.js';
import type {
  BindingDispatch,
  BindingEngineOptions,
  Scheduler,
  SurfaceInputEvent,
} from '../src/index.js';

const SURFACE = newId<SurfaceId>();
const OTHER_SURFACE = newId<SurfaceId>();

class FakeClock implements Scheduler {
  t = 1000;
  private timers: { at: number; fn: () => void; id: number }[] = [];
  private next = 1;
  now(): number {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.next++;
    this.timers.push({ at: this.t + ms, fn, id });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((x) => x.id !== handle);
  }
  /** Advance time, firing due timers in order. */
  advance(ms: number): void {
    const target = this.t + ms;
    for (;;) {
      const due = this.timers.filter((x) => x.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = due.at;
      due.fn();
    }
    this.t = target;
  }
  get pending(): number {
    return this.timers.length;
  }
}

function binding(
  partial: Partial<Binding> & Pick<Binding, 'input' | 'command' | 'behavior'>,
): Binding {
  return {
    id: newId<BindingId>(),
    surfaceId: SURFACE,
    args: {},
    ...partial,
  };
}

const note = (number: number, velocity: number, channel = 1): SurfaceInputEvent =>
  midiToInputEvent(SURFACE, {
    type: 'noteOn',
    channel,
    note: number,
    velocity,
  }) as SurfaceInputEvent;
const noteOff = (number: number, channel = 1): SurfaceInputEvent =>
  midiToInputEvent(SURFACE, {
    type: 'noteOff',
    channel,
    note: number,
    velocity: 0,
  }) as SurfaceInputEvent;
const cc = (controller: number, value: number, channel = 1): SurfaceInputEvent =>
  midiToInputEvent(SURFACE, { type: 'cc', channel, controller, value }) as SurfaceInputEvent;

function setup(bindings: Binding[], options: BindingEngineOptions = {}) {
  const clock = new FakeClock();
  const deferred: BindingDispatch[] = [];
  const engine = new BindingEngine({
    scheduler: clock,
    onDeferred: (d) => deferred.push(d),
    ...options,
  });
  engine.setBindings(bindings);
  return { clock, engine, deferred };
}

const dispatches = (out: ReturnType<BindingEngine['handle']>): BindingDispatch[] =>
  out.filter((o): o is BindingDispatch => o.type === 'dispatch');

describe('matching', () => {
  it('matches kind, channel, number and surface', () => {
    const b = binding({
      input: { kind: 'midi-note', channel: 2, number: 10 },
      command: 'cuelist.go',
      args: { cuelistNumber: 1 },
      behavior: 'trigger',
    });
    const { engine } = setup([b]);
    expect(engine.handle(note(10, 127, 1))).toEqual([]); // wrong channel
    expect(engine.handle(note(11, 127, 2))).toEqual([]); // wrong note
    expect(engine.handle(cc(10, 127, 2))).toEqual([]); // wrong kind
    expect(engine.handle({ ...note(10, 127, 2), surfaceId: OTHER_SURFACE })).toEqual([]);
    expect(dispatches(engine.handle(note(10, 127, 2)))).toHaveLength(1);
  });

  it('an omitted channel matches any channel; several bindings can share a control', () => {
    const a = binding({
      input: { kind: 'midi-note', number: 3 },
      command: 'a.one',
      behavior: 'trigger',
    });
    const b = binding({
      input: { kind: 'midi-note', number: 3 },
      command: 'b.two',
      behavior: 'trigger',
    });
    const { engine } = setup([a, b]);
    expect(dispatches(engine.handle(note(3, 100, 9))).map((d) => d.command)).toEqual([
      'a.one',
      'b.two',
    ]);
  });

  it('matches OSC addresses, including patterns on either side', () => {
    const exact = binding({
      input: { kind: 'osc', address: '/1/push1' },
      command: 'x.a',
      behavior: 'trigger',
    });
    const pattern = binding({
      input: { kind: 'osc', address: '/1/fader*' },
      command: 'x.b',
      behavior: 'fader',
    });
    const { engine } = setup([exact, pattern]);
    expect(
      dispatches(engine.handle(oscToInputEvent(SURFACE, '/1/push1', [oscFloat(1)]))),
    ).toHaveLength(1);
    expect(
      dispatches(engine.handle(oscToInputEvent(SURFACE, '/1/fader3', [oscFloat(0.5)]))),
    ).toHaveLength(1);
    // the sender addresses several controls with a pattern
    expect(dispatches(engine.handle(oscToInputEvent(SURFACE, '/1/{push,pull}1', [])))).toHaveLength(
      1,
    );
    expect(engine.handle(oscToInputEvent(SURFACE, '/2/push1', [oscFloat(1)]))).toEqual([]);
  });

  it('matches keys and pitch bend by channel', () => {
    const k = binding({
      input: { kind: 'key', address: 'KeyG' },
      command: 'cuelist.releaseAll',
      behavior: 'trigger',
    });
    const p = binding({
      input: { kind: 'midi-pitchbend', channel: 3 },
      command: 'x.p',
      behavior: 'fader',
    });
    const { engine } = setup([k, p]);
    expect(dispatches(engine.handle(keyToInputEvent(SURFACE, 'KeyG', true)))).toHaveLength(1);
    expect(engine.handle(keyToInputEvent(SURFACE, 'KeyH', true))).toEqual([]);
    const bend = (channel: number, value: number) =>
      midiToInputEvent(SURFACE, { type: 'pitchBend', channel, value }) as SurfaceInputEvent;
    expect(engine.handle(bend(2, 100))).toEqual([]);
    expect(dispatches(engine.handle(bend(3, 16383)))[0]?.args).toEqual({ level: 1 });
  });

  it('ignores events from disabled surfaces', () => {
    const b = binding({
      input: { kind: 'midi-note', number: 1 },
      command: 'x.y',
      behavior: 'trigger',
    });
    const { engine } = setup([b]);
    engine.setSurfaces([{ id: SURFACE, name: 'APC', enabled: false }]);
    expect(engine.handle(note(1, 127))).toEqual([]);
    engine.setSurfaces([{ id: SURFACE, name: 'APC', enabled: true }]);
    expect(dispatches(engine.handle(note(1, 127)))).toHaveLength(1);
  });
});

describe('trigger', () => {
  it('fires on the rising edge only and again after release', () => {
    const b = binding({
      input: { kind: 'midi-note', number: 0 },
      command: 'cuelist.go',
      args: { cuelistNumber: 2 },
      behavior: 'trigger',
    });
    const { engine } = setup([b]);
    engine.setSurfaces([{ id: SURFACE, name: 'APC mini', enabled: true }]);
    const first = dispatches(engine.handle(note(0, 127)));
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      type: 'dispatch',
      command: 'cuelist.go',
      args: { cuelistNumber: 2 },
      bindingId: b.id,
      surfaceId: SURFACE,
      behavior: 'trigger',
      actor: { kind: 'surface', id: SURFACE, displayName: 'APC mini', via: 'surface' },
    });
    expect(engine.handle(note(0, 127))).toEqual([]); // held / repeated
    expect(engine.handle(noteOff(0))).toEqual([]); // release never fires
    expect(dispatches(engine.handle(note(0, 90)))).toHaveLength(1);
  });

  it('needs the value to cross 0.5 (a soft touch does not fire)', () => {
    const b = binding({
      input: { kind: 'midi-cc', number: 5 },
      command: 'x.y',
      behavior: 'trigger',
    });
    const { engine } = setup([b]);
    expect(engine.handle(cc(5, 40))).toEqual([]);
    expect(dispatches(engine.handle(cc(5, 127)))).toHaveLength(1);
    expect(engine.handle(cc(5, 0))).toEqual([]);
    expect(dispatches(engine.handle(cc(5, 100)))).toHaveLength(1);
  });

  it('controls without a release (program change, bare OSC) fire every time', () => {
    const prog = binding({
      input: { kind: 'midi-program', number: 4 },
      command: 'x.p',
      behavior: 'trigger',
    });
    const osc = binding({
      input: { kind: 'osc', address: '/go' },
      command: 'x.o',
      behavior: 'trigger',
    });
    const { engine } = setup([prog, osc]);
    const program = midiToInputEvent(SURFACE, {
      type: 'programChange',
      channel: 1,
      program: 4,
    }) as SurfaceInputEvent;
    expect(dispatches(engine.handle(program))).toHaveLength(1);
    expect(dispatches(engine.handle(program))).toHaveLength(1);
    expect(dispatches(engine.handle(oscToInputEvent(SURFACE, '/go', [])))).toHaveLength(1);
    expect(dispatches(engine.handle(oscToInputEvent(SURFACE, '/go', [])))).toHaveLength(1);
  });

  it('does not share arguments with the binding', () => {
    const b = binding({
      input: { kind: 'midi-note', number: 0 },
      command: 'x.y',
      args: { nested: { a: 1 } },
      behavior: 'trigger',
    });
    const { engine } = setup([b]);
    const d = dispatches(engine.handle(note(0, 127)))[0];
    (d?.args['nested'] as { a: number }).a = 99;
    expect(b.args).toEqual({ nested: { a: 1 } });
  });
});

describe('toggle', () => {
  const master = () =>
    binding({
      input: { kind: 'midi-note', number: 8 },
      command: 'cuelist.setMaster',
      args: { cuelistNumber: 3, level: 1 },
      options: { offArgs: { level: 0 } },
      behavior: 'toggle',
    });

  it('alternates between args and args merged with offArgs, starting on', () => {
    const { engine } = setup([master()]);
    const press = () => {
      const out = dispatches(engine.handle(note(8, 127)));
      engine.handle(noteOff(8));
      return out[0];
    };
    expect(press()?.args).toEqual({ cuelistNumber: 3, level: 1 });
    expect(press()?.args).toEqual({ cuelistNumber: 3, level: 0 });
    expect(press()?.args).toEqual({ cuelistNumber: 3, level: 1 });
  });

  it('offCommand runs a different command on the off press', () => {
    const b = binding({
      input: { kind: 'midi-note', number: 8 },
      command: 'cuelist.go',
      args: { cuelistNumber: 1 },
      options: { offCommand: 'cuelist.release' },
      behavior: 'toggle',
    });
    const { engine } = setup([b]);
    expect(dispatches(engine.handle(note(8, 127)))[0]?.command).toBe('cuelist.go');
    engine.handle(noteOff(8));
    const off = dispatches(engine.handle(note(8, 127)))[0];
    expect(off?.command).toBe('cuelist.release');
    expect(off?.args).toEqual({ cuelistNumber: 1 });
  });

  it('without offArgs/offCommand every press runs the same command', () => {
    const b = binding({
      input: { kind: 'midi-note', number: 9 },
      command: 'master.blackout.toggle',
      behavior: 'toggle',
    });
    const { engine } = setup([b]);
    for (let i = 0; i < 3; i++) {
      expect(dispatches(engine.handle(note(9, 127)))[0]?.command).toBe('master.blackout.toggle');
      engine.handle(noteOff(9));
    }
  });

  it('follows the real state when getToggleState knows it', () => {
    let real: boolean | undefined = true;
    const { engine } = setup([master()], { getToggleState: () => real });
    // the target is already on, so the first press switches it off
    expect(dispatches(engine.handle(note(8, 127)))[0]?.args).toEqual({
      cuelistNumber: 3,
      level: 0,
    });
    engine.handle(noteOff(8));
    real = false;
    expect(dispatches(engine.handle(note(8, 127)))[0]?.args).toEqual({
      cuelistNumber: 3,
      level: 1,
    });
    engine.handle(noteOff(8));
    real = undefined; // unknown: falls back to its own memory (last press turned it on)
    expect(dispatches(engine.handle(note(8, 127)))[0]?.args).toEqual({
      cuelistNumber: 3,
      level: 0,
    });
  });
});

describe('fader', () => {
  const fader = (options: Binding['options'] = {}, args: Binding['args'] = { cuelistNumber: 1 }) =>
    binding({
      input: { kind: 'midi-cc', number: 48 },
      command: 'cuelist.setMaster',
      args,
      options,
      behavior: 'fader',
    });

  it('writes the 0..1 position to args.level', () => {
    const { engine } = setup([fader()]);
    expect(dispatches(engine.handle(cc(48, 127)))[0]?.args).toEqual({ cuelistNumber: 1, level: 1 });
  });

  it('maps through min/max/invert and a custom or nested level argument', () => {
    const bpm = binding({
      input: { kind: 'midi-cc', number: 1 },
      command: 'tempo.set',
      options: { levelArg: 'bpm', min: 60, max: 180 },
      behavior: 'fader',
    });
    const inv = binding({
      input: { kind: 'midi-cc', number: 2 },
      command: 'x.y',
      options: { levelArg: 'value.amount', invert: true },
      args: { value: { kind: 'x' } },
      behavior: 'fader',
    });
    const { engine } = setup([bpm, inv]);
    expect(dispatches(engine.handle(cc(1, 127)))[0]?.args).toEqual({ bpm: 180 });
    expect(dispatches(engine.handle(cc(1, 0)))).toHaveLength(0); // coalesced (inside 20 ms)
    expect(dispatches(engine.handle(cc(2, 127)))[0]?.args).toEqual({
      value: { kind: 'x', amount: 0 },
    });
  });

  describe('soft takeover', () => {
    it('ignores the fader until it reaches or crosses the current value', () => {
      let current: number | undefined = 0.5;
      const { engine, clock } = setup([fader({ pickup: true })], {
        getCurrentValue: () => current,
      });
      const send = (v: number) => {
        clock.advance(25);
        return dispatches(engine.handle(cc(48, v)));
      };
      expect(send(10)).toHaveLength(0); // far below 0.5
      expect(send(30)).toHaveLength(0);
      expect(send(50)).toHaveLength(0); // 0.39: still below
      const picked = send(70); // crossed 0.5 (63.5/127)
      expect(picked).toHaveLength(1);
      expect(picked[0]?.args['level']).toBeCloseTo(70 / 127, 5);
      current = 70 / 127;
      expect(send(100)).toHaveLength(1);
      expect(send(20)).toHaveLength(1); // stays in control
    });

    it('picks up when the first position is already close enough', () => {
      const { engine } = setup([fader({ pickup: true })], { getCurrentValue: () => 0.5 });
      expect(dispatches(engine.handle(cc(48, 64)))).toHaveLength(1);
    });

    it('picks up from above as well', () => {
      const { engine, clock } = setup([fader({ pickup: true })], { getCurrentValue: () => 0.5 });
      clock.advance(25);
      expect(engine.handle(cc(48, 127))).toEqual([]);
      clock.advance(25);
      expect(engine.handle(cc(48, 100))).toEqual([]);
      clock.advance(25);
      expect(dispatches(engine.handle(cc(48, 60)))).toHaveLength(1);
    });

    it('works through min/max (the current value is in command units)', () => {
      const b = binding({
        input: { kind: 'midi-cc', number: 1 },
        command: 'tempo.set',
        options: { levelArg: 'bpm', min: 60, max: 180, pickup: true },
        behavior: 'fader',
      });
      const { engine, clock } = setup([b], { getCurrentValue: () => 120 }); // position 0.5
      expect(engine.handle(cc(1, 0))).toEqual([]);
      clock.advance(25);
      expect(dispatches(engine.handle(cc(1, 64)))).toHaveLength(1);
    });

    it('takes control again after the target was changed elsewhere (not by our own write)', () => {
      let current: number | undefined = 0.5;
      const { engine, clock } = setup([fader({ pickup: true })], {
        getCurrentValue: () => current,
      });
      expect(dispatches(engine.handle(cc(48, 64)))).toHaveLength(1);
      // our own writes echo back with some lag: still in control
      clock.advance(25);
      current = 0.2;
      expect(dispatches(engine.handle(cc(48, 70)))).toHaveLength(1);
      // later someone moves the cuelist master in the UI
      clock.advance(2000);
      current = 0.9;
      clock.advance(25);
      expect(engine.handle(cc(48, 72))).toEqual([]); // dropped out: fader is far from 0.9
      clock.advance(25);
      expect(dispatches(engine.handle(cc(48, 120)))).toHaveLength(1); // 0.94 is within reach / crossed
    });

    it('resetPickup makes the fader wait again', () => {
      const { engine, clock } = setup([fader({ pickup: true })], { getCurrentValue: () => 0.5 });
      expect(dispatches(engine.handle(cc(48, 64)))).toHaveLength(1);
      engine.resetPickup();
      clock.advance(25);
      expect(engine.handle(cc(48, 5))).toEqual([]);
    });

    it('without a way to read the target there is nothing to wait for', () => {
      const { engine } = setup([fader({ pickup: true })]);
      expect(dispatches(engine.handle(cc(48, 5)))).toHaveLength(1);
    });
  });

  describe('coalescing', () => {
    it('sends the first value at once and the last of a burst after 20 ms', () => {
      const { engine, clock, deferred } = setup([fader()]);
      expect(dispatches(engine.handle(cc(48, 10)))).toHaveLength(1);
      clock.advance(5);
      expect(engine.handle(cc(48, 20))).toEqual([]);
      clock.advance(5);
      expect(engine.handle(cc(48, 30))).toEqual([]);
      clock.advance(5);
      expect(engine.handle(cc(48, 40))).toEqual([]);
      expect(deferred).toEqual([]);
      clock.advance(5); // 20 ms after the first
      expect(deferred).toHaveLength(1);
      expect(deferred[0]?.args['level']).toBeCloseTo(40 / 127, 5);
      expect(deferred[0]?.bindingId).toBeDefined();
    });

    it('limits a continuous sweep to 1 dispatch per 20 ms per binding', () => {
      const { engine, clock, deferred } = setup([fader()]);
      let immediate = 0;
      for (let i = 0; i < 100; i++) {
        immediate += dispatches(engine.handle(cc(48, i))).length;
        clock.advance(2);
      }
      clock.advance(50);
      const total = immediate + deferred.length;
      expect(total).toBeLessThanOrEqual(11);
      expect(total).toBeGreaterThanOrEqual(9);
      // the very last value always arrives
      expect(deferred[deferred.length - 1]?.args['level']).toBeCloseTo(99 / 127, 5);
    });

    it('sends nothing extra when the burst was a single value, and tracks bindings separately', () => {
      const other = binding({
        input: { kind: 'midi-cc', number: 49 },
        command: 'x.y',
        behavior: 'fader',
      });
      const { engine, clock, deferred } = setup([fader(), other]);
      expect(dispatches(engine.handle(cc(48, 10)))).toHaveLength(1);
      expect(dispatches(engine.handle(cc(49, 10)))).toHaveLength(1); // not held back by the other
      clock.advance(100);
      expect(deferred).toEqual([]);
      expect(clock.pending).toBe(0);
    });

    it('flush() delivers held values immediately and dispose() drops timers', () => {
      const { engine, clock, deferred } = setup([fader()]);
      engine.handle(cc(48, 10));
      engine.handle(cc(48, 99));
      engine.flush();
      expect(deferred).toHaveLength(1);
      expect(clock.pending).toBe(0);
      engine.handle(cc(48, 5));
      clock.advance(1);
      engine.handle(cc(48, 6));
      engine.dispose();
      expect(clock.pending).toBe(0);
    });
  });
});

describe('relative', () => {
  const encoder = (options: Binding['options']) =>
    binding({
      input: { kind: 'midi-cc', number: 16 },
      command: 'programmer.setAttribute',
      args: { attribute: 'dimmer', value: { kind: 'relative' } },
      options: { levelArg: 'value.delta', ...options },
      behavior: 'relative',
    });

  it('decodes two-complement, sign-bit and binary-offset encoders', () => {
    expect(decodeRelative(1, 'twos-complement')).toBe(1);
    expect(decodeRelative(3, 'twos-complement')).toBe(3);
    expect(decodeRelative(127, 'twos-complement')).toBe(-1);
    expect(decodeRelative(125, 'twos-complement')).toBe(-3);
    expect(decodeRelative(0, 'twos-complement')).toBe(0);
    expect(decodeRelative(1, 'sign-bit')).toBe(1);
    expect(decodeRelative(0x41, 'sign-bit')).toBe(-1);
    expect(decodeRelative(0x45, 'sign-bit')).toBe(-5);
    expect(decodeRelative(65, 'binary-offset')).toBe(1);
    expect(decodeRelative(63, 'binary-offset')).toBe(-1);
    expect(decodeRelative(64, 'binary-offset')).toBe(0);
  });

  it('dispatches a signed delta scaled by sensitivity into a nested argument', () => {
    const { engine, clock } = setup([encoder({ sensitivity: 0.02 })]);
    const up = dispatches(engine.handle(cc(16, 2)));
    expect(up[0]?.args).toEqual({ attribute: 'dimmer', value: { kind: 'relative', delta: 0.04 } });
    clock.advance(30);
    const down = dispatches(engine.handle(cc(16, 127)));
    expect((down[0]?.args['value'] as { delta: number }).delta).toBeCloseTo(-0.02, 10);
  });

  it('honours the relative mode and invert', () => {
    const { engine, clock } = setup([encoder({ relativeMode: 'sign-bit', invert: true })]);
    const out = dispatches(engine.handle(cc(16, 0x41))); // -1 tick, inverted -> +1
    expect((out[0]?.args['value'] as { delta: number }).delta).toBeCloseTo(0.01, 10);
    clock.advance(30);
    expect(engine.handle(cc(16, 0))).toEqual([]); // zero ticks: nothing
  });

  it('sums deltas that arrive inside the coalescing window', () => {
    const { engine, clock, deferred } = setup([encoder({ sensitivity: 0.1 })]);
    expect(dispatches(engine.handle(cc(16, 1)))).toHaveLength(1); // immediate
    clock.advance(2);
    engine.handle(cc(16, 1));
    clock.advance(2);
    engine.handle(cc(16, 2));
    clock.advance(2);
    engine.handle(cc(16, 127)); // -1
    clock.advance(20);
    expect(deferred).toHaveLength(1);
    expect((deferred[0]?.args['value'] as { delta: number }).delta).toBeCloseTo(0.2, 10); // 1+2-1 ticks
  });

  it('OSC and key encoders use the number as the tick count', () => {
    const b = binding({
      input: { kind: 'osc', address: '/enc' },
      command: 'x.y',
      options: { sensitivity: 0.5 },
      behavior: 'relative',
    });
    const { engine } = setup([b]);
    const out = dispatches(
      engine.handle({
        ...oscToInputEvent(SURFACE, '/enc', []),
        value: 0,
        raw: -3,
        momentary: undefined,
      }),
    );
    expect(out[0]?.args).toEqual({ delta: -1.5 });
  });
});

describe('note-off controls', () => {
  it('fire every time that note-off arrives, and never on the note-on', () => {
    const go = binding({
      input: { kind: 'midi-note-off', channel: 1, number: 60 },
      command: 'cuelist.go',
      behavior: 'trigger',
    });
    const { engine } = setup([go]);
    expect(dispatches(engine.handle(note(60, 127)))).toHaveLength(0);
    expect(dispatches(engine.handle(noteOff(60)))).toHaveLength(1);
    expect(dispatches(engine.handle(noteOff(60)))).toHaveLength(1);
    expect(dispatches(engine.handle(note(60, 0)))).toHaveLength(1);
    expect(dispatches(engine.handle(noteOff(61)))).toHaveLength(0);
    expect(dispatches(engine.handle(noteOff(60, 2)))).toHaveLength(0);
  });

  it('leave note-on controls of the same note alone', () => {
    const press = binding({
      input: { kind: 'midi-note', number: 60 },
      command: 'a',
      behavior: 'trigger',
    });
    const { engine } = setup([press]);
    expect(dispatches(engine.handle(note(60, 127)))).toHaveLength(1);
    expect(dispatches(engine.handle(noteOff(60)))).toHaveLength(0);
  });
});

describe('learn', () => {
  it('turns the next control into a binding draft instead of dispatching', () => {
    const existing = binding({
      input: { kind: 'midi-note', number: 5 },
      command: 'x.y',
      behavior: 'trigger',
    });
    const { engine } = setup([existing]);
    engine.arm(SURFACE, {
      command: 'cuelist.go',
      args: { cuelistNumber: 4 },
      behavior: 'trigger',
    });
    expect(engine.isArmed(SURFACE)).toBe(true);
    const out = engine.handle(note(5, 127, 3));
    expect(out).toEqual([
      {
        type: 'learned',
        surfaceId: SURFACE,
        binding: {
          surfaceId: SURFACE,
          input: { kind: 'midi-note', channel: 3, number: 5 },
          command: 'cuelist.go',
          args: { cuelistNumber: 4 },
          behavior: 'trigger',
        },
      },
    ]);
    expect(engine.isArmed(SURFACE)).toBe(false);
    // armed once: the next event dispatches normally
    engine.handle(noteOff(5, 3));
    expect(dispatches(engine.handle(note(5, 127, 1)))).toHaveLength(1);
  });

  it('skips releases and zero values while waiting, and swallows events from that surface', () => {
    const existing = binding({
      input: { kind: 'midi-cc', number: 7 },
      command: 'x.y',
      behavior: 'fader',
    });
    const { engine } = setup([existing]);
    engine.arm(SURFACE, {
      command: 'cuelist.setMaster',
      args: { cuelistNumber: 1 },
      behavior: 'fader',
      options: { pickup: true },
    });
    expect(engine.handle(noteOff(1))).toEqual([]);
    expect(engine.handle(cc(7, 0))).toEqual([]); // would have dispatched the existing binding
    expect(engine.isArmed(SURFACE)).toBe(true);
    const learned = engine.handle(cc(7, 55, 2));
    expect(learned).toHaveLength(1);
    expect(learned[0]).toMatchObject({
      type: 'learned',
      binding: {
        input: { kind: 'midi-cc', channel: 2, number: 7 },
        behavior: 'fader',
        options: { pickup: true },
      },
    });
  });

  it('learns a note-off sent on its own (show software) as a note-off control for a button', () => {
    const { engine } = setup([]);
    engine.arm(SURFACE, { command: 'cuelist.go', args: { cuelistNumber: 2 }, behavior: 'trigger' });
    const out = engine.handle(noteOff(60, 1));
    expect(out).toEqual([
      {
        type: 'learned',
        surfaceId: SURFACE,
        binding: {
          surfaceId: SURFACE,
          input: { kind: 'midi-note-off', channel: 1, number: 60 },
          command: 'cuelist.go',
          args: { cuelistNumber: 2 },
          behavior: 'trigger',
        },
      },
    ]);
    // A note-on at velocity 0 is a note-off too.
    engine.arm(SURFACE, {
      command: 'cuelist.back',
      args: { cuelistNumber: 2 },
      behavior: 'trigger',
    });
    expect(engine.handle(note(61, 0))[0]).toMatchObject({
      binding: { input: { kind: 'midi-note-off', number: 61 } },
    });
  });

  it('learns OSC addresses, pitch bend channels and keys; other surfaces are unaffected', () => {
    const { engine } = setup([]);
    engine.arm(SURFACE, { command: 'a.b', args: {}, behavior: 'trigger' });
    expect(engine.handle({ ...note(1, 127), surfaceId: OTHER_SURFACE })).toEqual([]);
    expect(engine.isArmed(SURFACE)).toBe(true);
    const osc = engine.handle(oscToInputEvent(SURFACE, '/1/push4', [oscFloat(1)]));
    expect(osc[0]).toMatchObject({ binding: { input: { kind: 'osc', address: '/1/push4' } } });

    engine.arm(SURFACE, { command: 'a.b', args: {}, behavior: 'fader' });
    const bend = engine.handle(
      midiToInputEvent(SURFACE, {
        type: 'pitchBend',
        channel: 6,
        value: 9000,
      }) as SurfaceInputEvent,
    );
    expect(bend[0]).toMatchObject({ binding: { input: { kind: 'midi-pitchbend', channel: 6 } } });
    expect((bend[0] as { binding: { input: object } }).binding.input).not.toHaveProperty('number');

    engine.arm(SURFACE, { command: 'a.b', args: {}, behavior: 'trigger' });
    const key = engine.handle(keyToInputEvent(SURFACE, 'F5', true));
    expect(key[0]).toMatchObject({ binding: { input: { kind: 'key', address: 'F5' } } });
  });

  it('cancelLearn disarms', () => {
    const { engine } = setup([]);
    engine.arm(SURFACE, { command: 'a.b', args: {}, behavior: 'trigger' });
    expect(engine.cancelLearn(SURFACE)).toBe(true);
    expect(engine.cancelLearn(SURFACE)).toBe(false);
    expect(engine.handle(note(1, 127))).toEqual([]);
  });
});

describe('helpers', () => {
  it('setArgPath writes (nested) paths without mutating the input', () => {
    const args = { a: { b: 1 } };
    expect(setArgPath(args, 'level', 0.5)).toEqual({ a: { b: 1 }, level: 0.5 });
    expect(setArgPath(args, 'a.c.d', 2)).toEqual({ a: { b: 1, c: { d: 2 } } });
    expect(setArgPath({ a: 5 }, 'a.b', 1)).toEqual({ a: { b: 1 } });
    expect(args).toEqual({ a: { b: 1 } });
  });

  it('resolveCuelistArgs swaps cuelistNumber for the open show cuelistId', () => {
    const lookup = (n: number) => (n === 2 ? 'id-2' : undefined);
    expect(resolveCuelistArgs({ cuelistNumber: 2, level: 1 }, lookup)).toEqual({
      ok: true,
      args: { cuelistId: 'id-2', level: 1 },
    });
    expect(resolveCuelistArgs({ cuelistNumber: 9 }, lookup)).toEqual({
      ok: false,
      cuelistNumber: 9,
    });
    expect(resolveCuelistArgs({ cuelistId: 'x', level: 1 }, lookup)).toEqual({
      ok: true,
      args: { cuelistId: 'x', level: 1 },
    });
  });
});
