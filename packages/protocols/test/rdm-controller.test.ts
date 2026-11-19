import { describe, expect, it } from 'vitest';
import {
  RDM_NACK_REASON,
  RDM_PID,
  RDM_STATUS_TYPE,
  RdmController,
  RdmNackError,
  RdmTimeoutError,
  SimulatedRdmLine,
  decodeRdmFrame,
  encodeRdmFrame,
  type RdmControllerOptions,
  type RdmLink,
  type SimulatedDeviceConfig,
} from '../src/index.js';

const MOVER: SimulatedDeviceConfig = {
  uid: '7a70:00000001',
  modelId: 0x0042,
  manufacturerLabel: 'Acme Lighting',
  modelDescription: 'Mover 300',
  label: 'Front left',
  softwareVersionLabel: 'v2.3',
  softwareVersionId: 0x02030000,
  personalities: [
    { footprint: 16, description: 'Standard 16ch' },
    { footprint: 22, description: 'Extended 22ch' },
    { footprint: 4, description: 'Basic' },
  ],
  personality: 1,
  startAddress: 101,
  sensors: [
    { description: 'Head temperature', type: 0, unit: 1, prefix: 0, value: 48 },
    { description: 'Supply voltage', type: 1, unit: 2, prefix: 3, value: 24_100 },
  ],
  lampHours: 1234,
  deviceHours: 5678,
  statusMessages: [
    { statusType: RDM_STATUS_TYPE.error, messageId: 0x0010, value1: 85 },
    { statusType: RDM_STATUS_TYPE.warning, messageId: 0x8001 },
  ],
};

const DIMMER: SimulatedDeviceConfig = {
  uid: '4350:00000a01',
  modelId: 7,
  manufacturerLabel: 'Dimmer Co',
  modelDescription: 'D-4',
  startAddress: 1,
  unsupportedPids: [RDM_PID.deviceLabel, RDM_PID.softwareVersionLabel],
};

function setup(
  configs: SimulatedDeviceConfig[] = [MOVER, DIMMER],
  options: RdmControllerOptions = {},
): { line: SimulatedRdmLine; controller: RdmController } {
  const line = new SimulatedRdmLine(configs);
  const controller = new RdmController(line, { sleep: () => Promise.resolve(), ...options });
  return { line, controller };
}

describe('RdmController discovery and device summary', () => {
  it('discovers devices and reads their summary', async () => {
    const { controller } = setup();
    const report = await controller.discover();
    expect(report.aborted).toBe(false);
    expect(report.added).toEqual(['4350:00000a01', '7a70:00000001']);
    expect(report.errors).toEqual([]);
    const mover = controller.device('7a70:00000001');
    expect(mover).toEqual({
      uid: '7a70:00000001',
      manufacturerId: 0x7a70,
      modelId: 0x42,
      manufacturer: 'Acme Lighting',
      model: 'Mover 300',
      label: 'Front left',
      softwareVersion: 'v2.3',
      footprint: 16,
      startAddress: 101,
      personality: {
        current: 1,
        count: 3,
        descriptions: [
          { index: 1, footprint: 16, description: 'Standard 16ch' },
          { index: 2, footprint: 22, description: 'Extended 22ch' },
          { index: 3, footprint: 4, description: 'Basic' },
        ],
      },
      subDevices: 0,
      sensorCount: 2,
    });
  });

  it('copes with devices that NACK optional labels', async () => {
    const { controller } = setup();
    await controller.discover();
    const dimmer = controller.device('4350:00000a01');
    expect(dimmer?.label).toBeUndefined();
    expect(dimmer?.manufacturer).toBe('Dimmer Co');
    // No software label: falls back to the version id.
    expect(dimmer?.softwareVersion).toBe('1.0.0.0');
  });

  it('can skip personality descriptions and device details', async () => {
    const { controller } = setup([MOVER], { readPersonalityDescriptions: false });
    await controller.discover();
    expect(controller.device('7a70:00000001')?.personality.descriptions).toBeUndefined();

    const bare = setup([MOVER]);
    const report = await bare.controller.discover({ readDetails: false });
    expect(report.added).toEqual(['7a70:00000001']);
    expect(bare.controller.devices()).toEqual([]);
  });

  it('discovers incrementally: new devices added, vanished devices reported, known ones kept', async () => {
    const { line, controller } = setup();
    await controller.discover();
    const requestsAfterFirst = line.stats.requests;

    line.addDevice({ uid: '7a70:00000099', label: 'New' });
    line.removeDevice('4350:00000a01');
    const report = await controller.discover();
    expect(report.added).toEqual(['7a70:00000099']);
    expect(report.lost).toEqual(['4350:00000a01']);
    expect(controller.devices().map((d) => d.uid)).toEqual(['7a70:00000001', '7a70:00000099']);
    expect(controller.device('7a70:00000099')?.label).toBe('New');
    // Known devices are only muted, not described again: far fewer requests than the first run.
    expect(line.stats.requests - requestsAfterFirst).toBeLessThan(requestsAfterFirst);
  });

  it('full discovery re-reads every device', async () => {
    const { line, controller } = setup();
    await controller.discover();
    line.device('7a70:00000001')!.label = 'Changed';
    await controller.discover();
    expect(controller.device('7a70:00000001')?.label).toBe('Front left');
    await controller.discover({ full: true });
    expect(controller.device('7a70:00000001')?.label).toBe('Changed');
  });

  it('can be aborted and keeps what it found', async () => {
    const configs = Array.from({ length: 12 }, (_, i) => ({
      uid: `7a70:${(i + 1).toString(16).padStart(8, '0')}`,
    }));
    const { controller } = setup(configs);
    const abort = new AbortController();
    const report = await controller.discover({
      signal: abort.signal,
      onProgress: (p) => {
        if (p.found >= 2) abort.abort();
      },
    });
    expect(report.aborted).toBe(true);
    expect(report.lost).toEqual([]);
    expect(report.added.length).toBeLessThan(12);
  });

  it('uses a custom uid source when the line cannot search by itself', async () => {
    const { line } = setup();
    const controller = new RdmController(line, {
      uidSource: { discoverUids: () => Promise.resolve({ uids: ['7a70:00000001'] }) },
      sleep: () => Promise.resolve(),
    });
    const report = await controller.discover();
    expect(report.added).toEqual(['7a70:00000001']);
    expect(line.stats.branches).toBe(0);
  });
});

describe('RdmController operations', () => {
  it('identify turns the device identify state on and off', async () => {
    const { line, controller } = setup();
    await controller.identify('7a70:00000001', true);
    expect(line.device('7a70:00000001')?.identifying).toBe(true);
    expect(await controller.getIdentify('7a70:00000001')).toBe(true);
    await controller.identify('7a70:00000001', false);
    expect(line.device('7a70:00000001')?.identifying).toBe(false);
  });

  it('re-addresses a device and verifies by reading it back', async () => {
    const { line, controller } = setup();
    await controller.discover();
    const actual = await controller.setStartAddress('7a70:00000001', 257);
    expect(actual).toBe(257);
    expect(line.device('7a70:00000001')?.startAddress).toBe(257);
    expect(controller.device('7a70:00000001')?.startAddress).toBe(257);
    expect((await controller.getDeviceInfo('7a70:00000001')).startAddress).toBe(257);
  });

  it('rejects a start address the device refuses', async () => {
    const { line, controller } = setup();
    await expect(controller.setStartAddress('7a70:00000001', 600)).rejects.toThrow(RangeError);
    // The device itself NACKs addresses outside 1..512; bypass the builder with a raw SET.
    await expect(
      controller.raw('7a70:00000001', 'set', RDM_PID.dmxStartAddress, Uint8Array.of(0x03, 0x00)),
    ).rejects.toMatchObject({ reason: RDM_NACK_REASON.dataOutOfRange });
    expect(line.device('7a70:00000001')?.startAddress).toBe(101);
  });

  it('changes the personality and refreshes footprint and address', async () => {
    const { line, controller } = setup();
    await controller.discover();
    const updated = await controller.setPersonality('7a70:00000001', 3);
    expect(updated.personality.current).toBe(3);
    expect(updated.footprint).toBe(4);
    expect(controller.device('7a70:00000001')?.footprint).toBe(4);
    expect(line.device('7a70:00000001')?.personality).toBe(3);
    await expect(controller.setPersonality('7a70:00000001', 9)).rejects.toBeInstanceOf(
      RdmNackError,
    );
  });

  it('sets the label and returns what the device stored', async () => {
    const { controller } = setup();
    await controller.discover();
    expect(await controller.setLabel('7a70:00000001', 'Back right')).toBe('Back right');
    expect(controller.device('7a70:00000001')?.label).toBe('Back right');
    expect((await controller.getLabels('7a70:00000001')).label).toBe('Back right');
  });

  it('reads personalities, sensors, status, hours and software version', async () => {
    const { controller } = setup();
    const uid = '7a70:00000001';
    expect(await controller.getPersonalities(uid)).toEqual([
      { index: 1, footprint: 16, description: 'Standard 16ch' },
      { index: 2, footprint: 22, description: 'Extended 22ch' },
      { index: 3, footprint: 4, description: 'Basic' },
    ]);

    const sensors = await controller.getSensors(uid);
    expect(sensors).toHaveLength(2);
    expect(sensors[0]?.definition.description).toBe('Head temperature');
    expect(sensors[0]?.value?.present).toBe(48);
    expect(sensors[1]?.definition).toMatchObject({ unit: 2, prefix: 3 });
    expect(sensors[1]?.scaledValue).toBeCloseTo(24.1);

    const errors = await controller.getStatusMessages(uid);
    expect(errors).toEqual([
      expect.objectContaining({ statusTypeName: 'error', messageId: 0x10, value1: 85 }),
    ]);
    expect(await controller.getStatusMessages(uid, 'warning')).toHaveLength(1);
    expect(await controller.getStatusMessages(uid, 'advisory')).toEqual([]);

    expect(await controller.getLampHours(uid)).toBe(1234);
    expect(await controller.getDeviceHours(uid)).toBe(5678);
    expect(await controller.getSoftwareVersion(uid)).toBe('v2.3');
    expect(await controller.getSupportedParameters(uid)).toContain(RDM_PID.dmxStartAddress);
  });

  it('turns NACKs into RdmNackError with the reason', async () => {
    const { controller } = setup();
    const error = await controller.getLampHours('7a70:00000001').then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeNull(); // supported
    const unsupported = await controller.getLabels('4350:00000a01'); // optional PIDs tolerated
    expect(unsupported.label).toBeUndefined();
    const nack = await controller
      .send('4350:00000a01', {
        commandClass: 'get',
        pid: RDM_PID.deviceLabel,
        data: new Uint8Array(0),
        parse: (d) => d,
      })
      .catch((e: unknown) => e);
    expect(nack).toBeInstanceOf(RdmNackError);
    expect(nack).toMatchObject({ reason: RDM_NACK_REASON.unknownPid, reasonText: 'unknown PID' });
    // SET on a read-only PID
    await expect(
      controller.raw('7a70:00000001', 'set', RDM_PID.deviceInfo, new Uint8Array(0)),
    ).rejects.toMatchObject({ reason: RDM_NACK_REASON.unsupportedCommandClass });
    // Out of range sensor
    await expect(
      controller.raw('7a70:00000001', 'get', RDM_PID.sensorValue, Uint8Array.of(9)),
    ).rejects.toMatchObject({ reason: RDM_NACK_REASON.dataOutOfRange });
    // Sub-device the device does not have
    await expect(
      controller.raw('7a70:00000001', 'get', RDM_PID.deviceInfo, new Uint8Array(0), 5),
    ).rejects.toMatchObject({ reason: RDM_NACK_REASON.subDeviceOutOfRange });
  });

  it('broadcast SET is sent once and expects no reply', async () => {
    const { line, controller } = setup();
    await controller.identify('ffff:ffffffff', true);
    expect(line.devices.every((d) => d.identifying)).toBe(true);
    await controller.identify('7a70:ffffffff', false);
    expect(line.device('7a70:00000001')?.identifying).toBe(false);
    expect(line.device('4350:00000a01')?.identifying).toBe(true);
  });
});

describe('RdmController transport behaviour', () => {
  it('retries timeouts and gives up after the retry budget', async () => {
    const { line, controller } = setup([MOVER], { retries: 2 });
    line.dropNext(2);
    expect(await controller.getLampHours('7a70:00000001')).toBe(1234);

    line.dropNext(3);
    const error = await controller.getLampHours('7a70:00000001').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RdmTimeoutError);
    expect(error).toMatchObject({ uid: '7a70:00000001', pid: RDM_PID.lampHours });
  });

  it('times out for a device that is not on the line', async () => {
    const { controller } = setup([MOVER], { retries: 1 });
    await expect(controller.getLampHours('7a70:0000dead')).rejects.toBeInstanceOf(RdmTimeoutError);
  });

  it('uses a new transaction number for every request, wrapping at 256', async () => {
    const { line, controller } = setup([MOVER]);
    for (let i = 0; i < 300; i++) await controller.getLampHours('7a70:00000001');
    const tns = line.log.map((f) => f.transactionNumber);
    expect(tns[0]).toBe(0);
    expect(tns[255]).toBe(255);
    expect(tns[256]).toBe(0);
    expect(new Set(tns.slice(0, 256)).size).toBe(256);
  });

  it('ignores replies with a stale transaction number and retries', async () => {
    const line = new SimulatedRdmLine([MOVER]);
    let first = true;
    const link: RdmLink = {
      request: async (frame, timeout) => {
        const reply = await line.request(frame, timeout);
        if (!reply || !first) return reply;
        first = false;
        const decoded = decodeRdmFrame(reply);
        if (!decoded.ok) return reply;
        return encodeRdmFrame({
          ...decoded.frame,
          transactionNumber: (decoded.frame.transactionNumber + 7) & 0xff,
        });
      },
      discoveryBranch: (frame, timeout) => line.discoveryBranch(frame, timeout),
    };
    const controller = new RdmController(link, { sleep: () => Promise.resolve() });
    expect(await controller.getLampHours('7a70:00000001')).toBe(1234);
    expect(line.stats.requests).toBe(2);
  });

  it('ignores corrupt replies', async () => {
    const line = new SimulatedRdmLine([MOVER]);
    let corrupt = 1;
    const link: RdmLink = {
      request: async (frame, timeout) => {
        const reply = await line.request(frame, timeout);
        if (reply && corrupt-- > 0) {
          const copy = Uint8Array.from(reply);
          copy[reply.length - 1] = (copy[reply.length - 1] ?? 0) ^ 0xff;
          return copy;
        }
        return reply;
      },
      discoveryBranch: (frame, timeout) => line.discoveryBranch(frame, timeout),
    };
    const controller = new RdmController(link, { sleep: () => Promise.resolve() });
    expect(await controller.getDeviceHours('7a70:00000001')).toBe(5678);
  });

  it('runs one transaction at a time, in order', async () => {
    const line = new SimulatedRdmLine([MOVER, DIMMER]);
    let inFlight = 0;
    let maxInFlight = 0;
    const order: number[] = [];
    const link: RdmLink = {
      request: async (frame, timeout) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 1));
        const reply = await line.request(frame, timeout);
        order.push(frame[15] ?? -1);
        inFlight--;
        return reply;
      },
      discoveryBranch: (frame, timeout) => line.discoveryBranch(frame, timeout),
    };
    const controller = new RdmController(link, { sleep: () => Promise.resolve() });
    const results = await Promise.all([
      controller.getLampHours('7a70:00000001'),
      controller.getDeviceHours('7a70:00000001'),
      controller.identify('7a70:00000001', true),
      controller.getDeviceInfo('4350:00000a01'),
      controller.getLabels('7a70:00000001'),
    ]);
    expect(results[0]).toBe(1234);
    expect(maxInFlight).toBe(1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('keeps the queue going after a failed transaction', async () => {
    const { controller } = setup([MOVER], { retries: 0 });
    const failing = controller.getLampHours('7a70:0000dead').catch((e: unknown) => e);
    const ok = controller.getLampHours('7a70:00000001');
    expect(await failing).toBeInstanceOf(RdmTimeoutError);
    expect(await ok).toBe(1234);
  });

  it('follows ACK_TIMER: waits, then fetches the queued response', async () => {
    const waits: number[] = [];
    const { line, controller } = setup(
      [{ ...MOVER, timerPids: [RDM_PID.lampHours, RDM_PID.dmxStartAddress], timerDelayMs: 500 }],
      { sleep: (ms) => Promise.resolve(void waits.push(ms)) },
    );
    expect(await controller.getLampHours('7a70:00000001')).toBe(1234);
    expect(waits).toEqual([500]);
    const pids = line.log.map((f) => f.pid);
    expect(pids).toEqual([RDM_PID.lampHours, RDM_PID.queuedMessage]);

    // A SET with ACK_TIMER takes effect and completes once the queued response is collected.
    expect(await controller.setStartAddress('7a70:00000001', 7)).toBe(7);
  });

  it('follows ACK_OVERFLOW: reassembles the parts', async () => {
    const { line, controller } = setup([{ ...MOVER, overflowChunk: 6 }]);
    const uid = '7a70:00000001';
    const supported = await controller.getSupportedParameters(uid);
    expect(supported).toContain(RDM_PID.dmxPersonalityDescription);
    expect(supported).toContain(RDM_PID.deviceHours);
    const parts = line.log.filter((f) => f.pid === RDM_PID.supportedParameters).length;
    expect(parts).toBeGreaterThan(2);
    // Controllers still work on the same device afterwards.
    expect(await controller.getLampHours(uid)).toBe(1234);
  });

  it('stops following an endless overflow', async () => {
    const link: RdmLink = {
      request: (frame) => {
        const decoded = decodeRdmFrame(frame);
        if (!decoded.ok) return Promise.resolve(null);
        const f = decoded.frame;
        return Promise.resolve(
          encodeRdmFrame({
            destination: f.source,
            source: f.destination,
            transactionNumber: f.transactionNumber,
            portIdOrResponseType: 3,
            commandClass: f.commandClass + 1,
            pid: f.pid,
            data: Uint8Array.of(1, 2),
          }),
        );
      },
      discoveryBranch: () => Promise.resolve(null),
    };
    const controller = new RdmController(link, { maxOverflowParts: 5 });
    await expect(controller.getSupportedParameters('7a70:00000001')).rejects.toThrow(/overflow/);
  });

  it('exposes the raw path for manufacturer PIDs', async () => {
    const { controller } = setup([MOVER]);
    await expect(controller.raw('7a70:00000001', 'get', 0x8123)).rejects.toMatchObject({
      reason: RDM_NACK_REASON.unknownPid,
    });
    const info = await controller.raw('7a70:00000001', 'get', RDM_PID.deviceInfo);
    expect(info).toHaveLength(19);
  });
});
