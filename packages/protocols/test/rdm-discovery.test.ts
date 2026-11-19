import { describe, expect, it } from 'vitest';
import {
  RDM_MAX_DEVICE_UID,
  SimulatedRdmLine,
  formatUid,
  runRdmDiscovery,
  uidFromNumber,
  type RdmDiscoveryProgress,
  type RdmLink,
  type RdmUid,
  type SimulatedDeviceConfig,
} from '../src/index.js';

function sequential(count: number, manufacturerId = 0x7a70, start = 1): SimulatedDeviceConfig[] {
  return Array.from({ length: count }, (_, i) => ({
    uid: formatUid({ manufacturerId, deviceId: start + i }),
  }));
}

function sorted(uids: readonly RdmUid[]): RdmUid[] {
  return [...uids].sort();
}

describe('runRdmDiscovery', () => {
  it('finds nothing on an empty line (the whole-space probe is retried once)', async () => {
    const line = new SimulatedRdmLine([]);
    const result = await runRdmDiscovery({ link: line });
    expect(result.uids).toEqual([]);
    expect(result.branches).toBe(2);
    expect(result.aborted).toBe(false);
  });

  it('finds a single device', async () => {
    const line = new SimulatedRdmLine([{ uid: '7a70:00000001' }]);
    const result = await runRdmDiscovery({ link: line });
    expect(result.uids).toEqual(['7a70:00000001']);
    expect(line.device('7a70:00000001')?.muted).toBe(true);
    expect(result.unmutable).toEqual([]);
  });

  it('finds two devices that collide and mutes both', async () => {
    const line = new SimulatedRdmLine([{ uid: '7a70:00000001' }, { uid: '7a70:00000002' }]);
    const result = await runRdmDiscovery({ link: line });
    expect(result.uids).toEqual(['7a70:00000001', '7a70:00000002']);
    expect(line.stats.collisions).toBeGreaterThan(0);
    expect(line.devices.every((d) => d.muted)).toBe(true);
  });

  it('finds 50 devices of mixed manufacturers, with collisions', async () => {
    const configs: SimulatedDeviceConfig[] = [
      ...sequential(20, 0x7a70, 1),
      ...sequential(20, 0x4350, 0x1000_0000),
      ...sequential(10, 0x0001, 0xffff_ff00),
    ];
    const line = new SimulatedRdmLine(configs, { seed: 7 });
    const result = await runRdmDiscovery({ link: line });
    expect(result.uids).toEqual(sorted(configs.map((c) => c.uid)));
    expect(result.uids).toHaveLength(50);
    expect(result.unmutable).toEqual([]);
    expect(result.ghosts).toEqual([]);
    expect(line.stats.collisions).toBeGreaterThan(10);
    expect(result.branches).toBeLessThan(2000);
  });

  it('finds the extreme UIDs of the address space', async () => {
    const edges = [
      '0000:00000001',
      '0000:00000000',
      '7fff:fffffffe',
      'ffff:fffffffe',
      '8000:00000000',
    ];
    for (const uid of edges) {
      const line = new SimulatedRdmLine([{ uid }]);
      expect((await runRdmDiscovery({ link: line })).uids).toEqual([uid]);
    }
    const line = new SimulatedRdmLine(edges.map((uid) => ({ uid })));
    expect((await runRdmDiscovery({ link: line })).uids).toEqual(sorted(edges));
  });

  it('is not fooled by a collision that decodes as a valid UID (ghost)', async () => {
    // The OR of the encoded 7a70:...01 and 7a70:...02 happens to form a valid frame for the
    // non-existent UID 7a70:00000003.
    const line = new SimulatedRdmLine([{ uid: '7a70:00000001' }, { uid: '7a70:00000002' }]);
    const result = await runRdmDiscovery({ link: line });
    expect(result.uids).toEqual(['7a70:00000001', '7a70:00000002']);
    expect(result.ghosts).toEqual(['7a70:00000003']);
  });

  it('un-mutes devices left muted by an earlier session', async () => {
    const line = new SimulatedRdmLine([
      { uid: '7a70:00000001', muted: true },
      { uid: '7a70:00000002', muted: true },
    ]);
    expect((await runRdmDiscovery({ link: line })).uids).toHaveLength(2);
  });

  it('retries DISC_MUTE for a device that ignores the first attempts', async () => {
    const line = new SimulatedRdmLine([
      { uid: '7a70:00000001', muteFailures: 2 },
      { uid: '7a70:00000009' },
    ]);
    const result = await runRdmDiscovery({ link: line, maxMuteAttempts: 3 });
    expect(result.uids).toEqual(['7a70:00000001', '7a70:00000009']);
    expect(result.unmutable).toEqual([]);
    expect(line.device('7a70:00000001')?.muteRequests).toBe(3);
  });

  it('reports a device that never acknowledges DISC_MUTE and still finds the others', async () => {
    const line = new SimulatedRdmLine([
      { uid: '7a70:00000005', muteFailures: Infinity },
      { uid: '7a70:00000001' },
      { uid: '7a70:00000009' },
      { uid: '7a71:00000001' },
    ]);
    const result = await runRdmDiscovery({ link: line });
    expect(result.uids).toEqual(
      sorted(['7a70:00000005', '7a70:00000001', '7a70:00000009', '7a71:00000001']),
    );
    expect(result.unmutable).toEqual(['7a70:00000005']);
    expect(line.device('7a70:00000001')?.muted).toBe(true);
  });

  it('recovers when the answer from the lower half of a collided range is lost', async () => {
    const line = new SimulatedRdmLine([{ uid: '7a70:00000001' }, { uid: '7a70:00000042' }]);
    let branch = 0;
    const lossy: RdmLink = {
      request: (f, t) => line.request(f, t),
      discoveryBranch: (f, t) => {
        branch++;
        const answer = line.discoveryBranch(f, t);
        return branch === 2 ? answer.then(() => null) : answer; // 2nd branch = lower half
      },
    };
    const result = await runRdmDiscovery({ link: lossy });
    expect(result.uids).toEqual(['7a70:00000001', '7a70:00000042']);
  });

  it('only ever reports real devices on a mildly lossy bus', async () => {
    const configs = sequential(6);
    const line = new SimulatedRdmLine(configs, { lossRate: 0.05, seed: 11 });
    const result = await runRdmDiscovery({ link: line });
    for (const uid of result.uids) expect(configs.some((c) => c.uid === uid)).toBe(true);
    expect(result.uids.length).toBeGreaterThanOrEqual(3);
  });

  it('retries a garbled single-address range and gives up after the retry cap', async () => {
    const line = new SimulatedRdmLine([{ uid: '7a70:00000001' }]);
    line.garbleNext(2);
    const result = await runRdmDiscovery({ link: line });
    expect(result.uids).toEqual(['7a70:00000001']);

    const noisy = new SimulatedRdmLine([{ uid: '7a70:00000001' }]);
    noisy.garbleNext(10_000);
    const failed = await runRdmDiscovery({ link: noisy, maxCollisionRetries: 2, maxBranches: 500 });
    expect(failed.uids).toEqual([]);
    expect(failed.unresolved.length).toBeGreaterThan(0);
  });

  it('handles a dead line: every frame times out', async () => {
    const dead: RdmLink = {
      request: () => Promise.resolve(null),
      discoveryBranch: () => Promise.resolve(null),
    };
    const result = await runRdmDiscovery({ link: dead, emptyRetries: 2 });
    expect(result.uids).toEqual([]);
    expect(result.branches).toBe(3);
  });

  it('caps the number of branches', async () => {
    const line = new SimulatedRdmLine(sequential(30), { seed: 1 });
    const result = await runRdmDiscovery({ link: line, maxBranches: 5 });
    expect(result.truncated).toBe(true);
    expect(result.branches).toBe(5);
  });

  it('is incremental: known devices are verified, new ones found, vanished ones reported', async () => {
    const line = new SimulatedRdmLine(sequential(10));
    const first = await runRdmDiscovery({ link: line });
    expect(first.uids).toHaveLength(10);

    line.addDevice({ uid: '7a70:000000aa' });
    line.removeDevice('7a70:00000003');
    const full = await runRdmDiscovery({
      link: new SimulatedRdmLine(line.devices.map((d) => ({ uid: d.uid }))),
    });
    const incremental = await runRdmDiscovery({ link: line, known: first.uids });
    expect(incremental.uids).toEqual(full.uids);
    expect(incremental.lost).toEqual(['7a70:00000003']);
    expect(incremental.branches).toBeLessThan(full.branches / 2);
  });

  it('emits progress and honours the abort signal', async () => {
    const line = new SimulatedRdmLine(sequential(12));
    const phases = new Set<string>();
    const events: RdmDiscoveryProgress[] = [];
    const controller = new AbortController();
    const result = await runRdmDiscovery({
      link: line,
      signal: controller.signal,
      onProgress: (p) => {
        phases.add(p.phase);
        events.push(p);
        if (p.found >= 3) controller.abort();
      },
    });
    expect(result.aborted).toBe(true);
    expect(result.uids.length).toBeGreaterThanOrEqual(3);
    expect(result.uids.length).toBeLessThan(12);
    expect(phases.has('unmute')).toBe(true);
    expect(phases.has('search')).toBe(true);
    expect(events.some((e) => e.uid !== undefined)).toBe(true);
    expect(events.at(-1)?.phase).toBe('done');
  });

  it('reports a completed run with a final done event', async () => {
    const line = new SimulatedRdmLine(sequential(3));
    const events: RdmDiscoveryProgress[] = [];
    await runRdmDiscovery({ link: line, onProgress: (p) => events.push(p) });
    expect(events.at(-1)).toMatchObject({ phase: 'done', found: 3 });
  });

  it('uses the whole device UID space as the first range', async () => {
    const seen: { lower: string; upper: string }[] = [];
    const spy: RdmLink = {
      request: () => Promise.resolve(null),
      discoveryBranch: (frame) => {
        const f = frame.subarray(24, 36);
        seen.push({
          lower: formatUid({
            manufacturerId: (f[0] ?? 0) * 256 + (f[1] ?? 0),
            deviceId: (f[2] ?? 0) * 2 ** 24 + (f[3] ?? 0) * 65536 + (f[4] ?? 0) * 256 + (f[5] ?? 0),
          }),
          upper: formatUid({
            manufacturerId: (f[6] ?? 0) * 256 + (f[7] ?? 0),
            deviceId:
              (f[8] ?? 0) * 2 ** 24 + (f[9] ?? 0) * 65536 + (f[10] ?? 0) * 256 + (f[11] ?? 0),
          }),
        });
        return Promise.resolve(null);
      },
    };
    await runRdmDiscovery({ link: spy, emptyRetries: 0 });
    expect(seen).toEqual([{ lower: '0000:00000000', upper: 'ffff:fffffffe' }]);
    expect(uidFromNumber(RDM_MAX_DEVICE_UID)).toBe('ffff:fffffffe');
  });
});
