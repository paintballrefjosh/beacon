import { afterEach, describe, expect, it } from 'vitest';
import type { EngineHost, PreMasterValues } from '../src/index.js';
import { createMemoryHost, heapGrowth, waitFor } from './helpers.js';
import { createRig, cue, cuelist, effect, program, slot, slotValues } from './program-helper.js';

const slots = () => [
  slot({ key: 'f1/Dimmer', address: 1 }),
  slot({ key: 'f2/Dimmer', address: 2 }),
  slot({ key: 'f1/ColorAdd_R', address: 3 }),
];

/** Ask for the pre-master values and run the frame that answers. */
function read(rig: ReturnType<typeof createRig>, atMs: number): PreMasterValues {
  let reply: PreMasterValues | undefined;
  rig.pb.requestPreMaster((r) => (reply = r));
  rig.step(atMs);
  if (!reply) throw new Error('not answered');
  return reply;
}

const rounded = (reply: PreMasterValues): number[] =>
  [...reply.values].map((v) => Math.round(v * 1000) / 1000);

/** Two lists on the same dimmer (A 100 %, B 40 %), plus a second dimmer on B. */
const twoLists = () =>
  program(slots(), [
    cuelist('A', [cue('a1', { 0: 1, 2: 0.25 })]),
    cuelist('B', [cue('b1', { 0: 0.4, 1: 0.8 })]),
  ]);

describe('PlaybackEngine.requestPreMaster', () => {
  it('is exact with overlapping cuelists at different masters, and leaves the output alone', () => {
    const rig = createRig(1, twoLists());
    rig.pb.go('A');
    rig.pb.go('B');
    rig.pb.setCuelistMaster('A', 0.2);
    rig.pb.setCuelistMaster('B', 0.5);
    rig.pipeline.state.grandMaster = 0.5;
    rig.step(0);
    rig.step(20);
    const before = [rig.byte(1, 1), rig.byte(1, 2), rig.byte(1, 3)];
    expect(rig.value(0)).toBeCloseTo(0.1); // HTP of 0.2 and 0.2, then the Grand Master
    const reply = read(rig, 40);
    expect(reply.programVersion).toBe(1);
    expect(rounded(reply)).toEqual([1, 0.8, 0.25]);
    // The frame that answered is the same as the ones before, and so are the next ones.
    expect([rig.byte(1, 1), rig.byte(1, 2), rig.byte(1, 3)]).toEqual(before);
    expect(rig.value(0)).toBeCloseTo(0.1);
    rig.step(60);
    expect([rig.byte(1, 1), rig.byte(1, 2), rig.byte(1, 3)]).toEqual(before);
    expect(rig.state('A').master).toBeCloseTo(0.2);
  });

  it('is exact with the Grand Master and cuelist masters at 0, and in Blackout', () => {
    const rig = createRig(1, twoLists());
    rig.pb.go('B');
    rig.pb.setCuelistMaster('B', 0);
    rig.pipeline.state.grandMaster = 0;
    rig.pipeline.state.blackout = true;
    rig.run(100);
    expect(rig.value(1)).toBe(0);
    expect(rounded(read(rig, 120))).toEqual([0.4, 0.8, 0]);
    expect(rig.value(1)).toBe(0);
  });

  it('includes the programmer and parked values, applied after the commands sent before it', () => {
    const rig = createRig(1, twoLists());
    rig.pb.go('A');
    rig.pipeline.state.grandMaster = 0;
    rig.run(100);
    rig.pb.setProgrammer(slotValues({ 0: 0.3, 1: 0.6 }), 0);
    rig.pb.setParked(slotValues({ 1: 0.9 }));
    expect(rounded(read(rig, 120))).toEqual([0.3, 0.9, 0.25]);
    // Nothing moves now (the frame is skipped), and the answer is still right.
    rig.run(200);
    expect(rounded(read(rig, 220))).toEqual([0.3, 0.9, 0.25]);
  });

  it('reads a fade and an effect at the time of the frame, without disturbing them', () => {
    const make = () =>
      createRig(
        1,
        program(slots(), [
          cuelist(
            'A',
            [
              cue(
                'a1',
                { 0: 1, 1: 0.5 },
                { timing: { fadeSec: 1 }, effects: [effect('wave', [1], { size: 0.5 })] },
              ),
            ],
            { masterLevel: 0.5 },
          ),
        ]),
      );
    const asked = make();
    const control = make();
    for (const rig of [asked, control]) {
      rig.pb.go('A');
      rig.step(0);
      rig.run(480);
    }
    const reply = read(asked, 500);
    control.step(500);
    expect(reply.values[0]).toBeCloseTo(0.5, 2);
    expect(reply.values[1]).toBeCloseTo(control.value(1) / 0.5, 4);
    for (const rig of [asked, control]) rig.run(1500);
    expect([...asked.pb.published]).toEqual([...control.pb.published]);
  });

  it('answers with nothing before a program is loaded', () => {
    const rig = createRig(1);
    expect(read(rig, 0)).toMatchObject({ programVersion: 0 });
  });

  it('allocates nothing per frame once a request has been answered', () => {
    const rig = createRig(1, twoLists());
    rig.pb.go('A');
    rig.pb.setProgrammer(slotValues({ 1: 0.3 }), 600);
    let t = 0;
    for (let i = 0; i < 2000; i++) rig.pipeline.run((t += 23));
    read(rig, (t += 23));
    const grown = heapGrowth(() => {
      for (let i = 0; i < 20_000; i++) rig.pipeline.run((t += 23));
    });
    expect(grown).toBeLessThan(256 * 1024);
  });
});

describe('EngineHost.readPreMasterValues (worker)', () => {
  const hosts: EngineHost[] = [];
  afterEach(async () => {
    await Promise.all(hosts.splice(0).map((h) => h.stop()));
  });

  it('asks the worker, after the commands sent before, and gives up when it is stopped', async () => {
    const { host } = createMemoryHost({ universeCount: 1 });
    hosts.push(host);
    expect(await host.readPreMasterValues()).toBeNull();
    await host.start();
    host.loadProgram(twoLists());
    host.setGrandMaster(0);
    host.go('A');
    host.go('B');
    host.setCuelistMaster('A', 0);
    host.setProgrammer(slotValues({ 2: 0.75 }), 0);
    const reply = await host.readPreMasterValues();
    expect(reply?.programVersion).toBe(1);
    expect(reply && rounded(reply)).toEqual([1, 0.8, 0.75]);
    await waitFor(() => host.getSlotValues() !== null, 5000, 'slot buffer');
    expect(host.getSlotValues()?.[0]).toBe(0);

    const pending = host.readPreMasterValues();
    await host.stop();
    expect(await pending).toBeNull();
  });
});
