import { describe, expect, it } from 'vitest';
import {
  RDM_BROADCAST_UID,
  RDM_COMMAND_CLASS,
  RDM_NACK_REASON,
  RDM_PID,
  RDM_RESPONSE_TYPE,
  RdmCommands,
  RdmParseError,
  buildResponse,
  compareUids,
  decodeDiscoveryResponse,
  decodeRdmFrame,
  encodeDeviceInfo,
  encodeDiscUniqueBranch,
  encodeDiscoveryResponse,
  encodeRdmFrame,
  encodeRdmText,
  formatSoftwareVersionId,
  formatUid,
  interpretResponse,
  isBroadcastUid,
  isValidUid,
  manufacturerBroadcastUid,
  nackReasonText,
  normalizeUid,
  parseDeviceInfo,
  parseMuteResponse,
  parseParameterDescription,
  parsePersonalityDescription,
  parseRdmText,
  parseSensorDefinition,
  parseSensorValue,
  parseStatusMessages,
  parseSupportedParameters,
  parseUid,
  readUid,
  rdmChecksum,
  scaleSensorReading,
  sensorPrefixExponent,
  stripStartCode,
  uidFromNumber,
  uidMatchesDestination,
  uidToBytes,
  uidToNumber,
  withStartCode,
} from '../src/index.js';

/** Hex string ("cc 01 ...") to bytes. */
function hex(text: string): Uint8Array {
  return Uint8Array.from(
    text
      .trim()
      .split(/\s+/)
      .map((b) => parseInt(b, 16)),
  );
}

describe('RDM UIDs', () => {
  it('parses and formats the mmmm:dddddddd form', () => {
    expect(parseUid('7a70:00000001')).toEqual({ manufacturerId: 0x7a70, deviceId: 1 });
    expect(formatUid({ manufacturerId: 0x7a70, deviceId: 1 })).toBe('7a70:00000001');
    expect(normalizeUid('7A70:0000ABCD')).toBe('7a70:0000abcd');
  });

  it('rejects malformed UIDs', () => {
    for (const bad of ['7a70-00000001', '7a70:1', 'zz70:00000001', '', '7a70:000000010']) {
      expect(isValidUid(bad)).toBe(false);
      expect(() => parseUid(bad)).toThrow(RangeError);
    }
    expect(() => formatUid({ manufacturerId: 0x10000, deviceId: 0 })).toThrow(RangeError);
    expect(() => formatUid({ manufacturerId: 0, deviceId: 2 ** 32 })).toThrow(RangeError);
  });

  it('converts to and from the 48-bit number, including the edge values', () => {
    expect(uidToNumber('0000:00000001')).toBe(1);
    expect(uidToNumber('7fff:fffffffe')).toBe(0x7fff_ffff_fffe);
    expect(uidFromNumber(0x7fff_ffff_fffe)).toBe('7fff:fffffffe');
    expect(uidFromNumber(0)).toBe('0000:00000000');
    expect(uidToNumber('ffff:fffffffe')).toBe(0xffff_ffff_fffe);
    expect(() => uidFromNumber(-1)).toThrow(RangeError);
    expect(() => uidFromNumber(2 ** 48)).toThrow(RangeError);
  });

  it('serialises big-endian', () => {
    expect([...uidToBytes('7a70:12345678')]).toEqual([0x7a, 0x70, 0x12, 0x34, 0x56, 0x78]);
    expect(readUid(Uint8Array.from([0x7a, 0x70, 0xff, 0xff, 0xff, 0xfe]), 0)).toBe('7a70:fffffffe');
    expect(() => readUid(new Uint8Array(5), 0)).toThrow(RangeError);
  });

  it('knows broadcast and manufacturer broadcast', () => {
    expect(isBroadcastUid(RDM_BROADCAST_UID)).toBe(true);
    expect(manufacturerBroadcastUid(0x7a70)).toBe('7a70:ffffffff');
    expect(isBroadcastUid('7a70:ffffffff')).toBe(true);
    expect(isBroadcastUid('7a70:fffffffe')).toBe(false);
    expect(uidMatchesDestination('7a70:00000001', RDM_BROADCAST_UID)).toBe(true);
    expect(uidMatchesDestination('7a70:00000001', '7a70:ffffffff')).toBe(true);
    expect(uidMatchesDestination('7a71:00000001', '7a70:ffffffff')).toBe(false);
    expect(uidMatchesDestination('7a70:00000001', '7a70:00000001')).toBe(true);
    expect(uidMatchesDestination('7a70:00000001', '7a70:00000002')).toBe(false);
  });

  it('orders UIDs numerically', () => {
    expect(compareUids('0001:00000000', '0000:ffffffff')).toBeGreaterThan(0);
    expect(compareUids('7a70:00000001', '7a70:00000001')).toBe(0);
  });
});

describe('RDM frames', () => {
  const branchHex =
    'cc 01 24 ff ff ff ff ff ff 7f f0 00 be ac 01 00 01 00 00 00 10 00 01 0c ' +
    '00 00 00 00 00 00 ff ff ff ff ff fe 0f dc';
  const getInfoHex =
    'cc 01 18 7a 70 00 00 00 01 7f f0 00 be ac 01 05 01 00 00 00 20 00 60 00 05 30';

  it('encodes a DISC_UNIQUE_BRANCH request exactly', () => {
    const frame = encodeDiscUniqueBranch('7ff0:00beac01', '0000:00000000', 'ffff:fffffffe', 0);
    expect(frame).toEqual(hex(branchHex));
  });

  it('encodes a GET DEVICE_INFO request exactly', () => {
    const frame = encodeRdmFrame({
      destination: '7a70:00000001',
      source: '7ff0:00beac01',
      transactionNumber: 5,
      commandClass: RDM_COMMAND_CLASS.get,
      pid: RDM_PID.deviceInfo,
    });
    expect(frame).toEqual(hex(getInfoHex));
  });

  it('computes the checksum as the 16-bit sum of the preceding bytes', () => {
    const f = hex(getInfoHex);
    expect(rdmChecksum(f, 0, f.length - 2)).toBe(0x0530);
    expect(rdmChecksum(Uint8Array.from([0xff, 0xff, 0xff]))).toBe(0x02fd);
    expect(rdmChecksum(new Uint8Array(100_000).fill(0xff))).toBe((100_000 * 255) & 0xffff);
  });

  it('decodes what it encodes', () => {
    const data = Uint8Array.from([1, 2, 3, 4, 5]);
    const bytes = encodeRdmFrame({
      destination: '7a70:00000001',
      source: '7ff0:00beac01',
      transactionNumber: 200,
      portIdOrResponseType: 3,
      messageCount: 2,
      subDevice: 0x0102,
      commandClass: RDM_COMMAND_CLASS.set,
      pid: 0x8001,
      data,
    });
    expect(bytes.length).toBe(24 + 5 + 2);
    expect(bytes[2]).toBe(29);
    const decoded = decodeRdmFrame(bytes);
    expect(decoded).toEqual({
      ok: true,
      frame: {
        destination: '7a70:00000001',
        source: '7ff0:00beac01',
        transactionNumber: 200,
        portIdOrResponseType: 3,
        messageCount: 2,
        subDevice: 0x0102,
        commandClass: RDM_COMMAND_CLASS.set,
        pid: 0x8001,
        data,
      },
    });
  });

  it('carries a maximal parameter data length and rejects more', () => {
    const bytes = encodeRdmFrame({
      destination: '7a70:00000001',
      source: '7ff0:00beac01',
      commandClass: RDM_COMMAND_CLASS.get,
      pid: 1,
      data: new Uint8Array(231).fill(9),
    });
    expect(bytes.length).toBe(257);
    expect(decodeRdmFrame(bytes).ok).toBe(true);
    expect(() =>
      encodeRdmFrame({
        destination: '7a70:00000001',
        source: '7ff0:00beac01',
        commandClass: RDM_COMMAND_CLASS.get,
        pid: 1,
        data: new Uint8Array(232),
      }),
    ).toThrow(RangeError);
  });

  it('tolerates trailing padding after the checksum', () => {
    const padded = new Uint8Array([...hex(getInfoHex), 0, 0, 0]);
    expect(decodeRdmFrame(padded).ok).toBe(true);
  });

  it('reports each kind of invalid frame', () => {
    const good = hex(getInfoHex);
    const mutate = (i: number, v: number): Uint8Array => {
      const c = Uint8Array.from(good);
      c[i] = v;
      return c;
    };
    expect(decodeRdmFrame(good.subarray(0, 10))).toMatchObject({ ok: false, reason: 'too-short' });
    expect(decodeRdmFrame(mutate(0, 0x00))).toMatchObject({ ok: false, reason: 'start-code' });
    expect(decodeRdmFrame(mutate(1, 0x02))).toMatchObject({ ok: false, reason: 'sub-start-code' });
    expect(decodeRdmFrame(mutate(2, 0x30))).toMatchObject({ ok: false, reason: 'length' });
    expect(decodeRdmFrame(mutate(23, 0x05))).toMatchObject({ ok: false, reason: 'length' });
    expect(decodeRdmFrame(mutate(15, 0x06))).toMatchObject({ ok: false, reason: 'checksum' });
    expect(decodeRdmFrame(mutate(25, 0x31))).toMatchObject({ ok: false, reason: 'checksum' });
    // A frame whose declared length exceeds the received bytes.
    const long = encodeRdmFrame({
      destination: '7a70:00000001',
      source: '7ff0:00beac01',
      commandClass: RDM_COMMAND_CLASS.set,
      pid: 1,
      data: new Uint8Array(20),
    });
    expect(decodeRdmFrame(long.subarray(0, long.length - 5))).toMatchObject({
      ok: false,
      reason: 'truncated',
    });
  });

  it('converts to and from the Art-Net (start-code-less) form', () => {
    const f = hex(getInfoHex);
    const payload = stripStartCode(f);
    expect(payload[0]).toBe(0x01);
    expect(withStartCode(payload)).toEqual(f);
    expect(decodeRdmFrame(payload, { startCode: false }).ok).toBe(true);
    expect(() => stripStartCode(payload)).toThrow(RangeError);
  });

  it('builds responses by swapping the addresses', () => {
    const request = decodeRdmFrame(hex(getInfoHex));
    if (!request.ok) throw new Error('bad vector');
    const reply = buildResponse(
      request.frame,
      '7a70:00000001',
      { type: 'ack', data: Uint8Array.of(1, 2) },
      3,
    );
    const decoded = decodeRdmFrame(reply);
    expect(decoded).toMatchObject({
      ok: true,
      frame: {
        destination: '7ff0:00beac01',
        source: '7a70:00000001',
        transactionNumber: 5,
        portIdOrResponseType: RDM_RESPONSE_TYPE.ack,
        messageCount: 3,
        commandClass: RDM_COMMAND_CLASS.getResponse,
        pid: RDM_PID.deviceInfo,
      },
    });
  });

  it('interprets the four response types', () => {
    const base = {
      destination: '7ff0:00beac01',
      source: '7a70:00000001',
      commandClass: RDM_COMMAND_CLASS.getResponse,
      pid: RDM_PID.deviceInfo,
      transactionNumber: 0,
      messageCount: 1,
      subDevice: 0,
    };
    expect(interpretResponse({ ...base, portIdOrResponseType: 0, data: Uint8Array.of(9) })).toEqual(
      { kind: 'ack', data: Uint8Array.of(9), messageCount: 1 },
    );
    expect(
      interpretResponse({ ...base, portIdOrResponseType: 1, data: Uint8Array.of(0, 25) }),
    ).toEqual({ kind: 'ackTimer', delayMs: 2500, messageCount: 1 });
    expect(
      interpretResponse({ ...base, portIdOrResponseType: 2, data: Uint8Array.of(0, 6) }),
    ).toEqual({ kind: 'nack', reason: 6, reasonText: 'data out of range', messageCount: 1 });
    expect(interpretResponse({ ...base, portIdOrResponseType: 3, data: Uint8Array.of(7) })).toEqual(
      { kind: 'overflow', data: Uint8Array.of(7), messageCount: 1 },
    );
    expect(() =>
      interpretResponse({ ...base, portIdOrResponseType: 9, data: new Uint8Array(0) }),
    ).toThrow(RangeError);
    expect(() =>
      interpretResponse({ ...base, portIdOrResponseType: 2, data: Uint8Array.of(1) }),
    ).toThrow(RangeError);
    expect(nackReasonText(RDM_NACK_REASON.writeProtect)).toBe('write protect');
    expect(nackReasonText(0x8001)).toContain('0x8001');
  });
});

describe('discovery response encoding', () => {
  const vector = 'fe fe fe fe fe fe fe aa fa 7f fa 75 ba 57 be 75 fe 57 fa 7d af 57 fa fd';

  it('encodes UID 7a70:12345678 as the spec describes (OR 0xAA / OR 0x55, checksum 0x07F8)', () => {
    expect(encodeDiscoveryResponse('7a70:12345678')).toEqual(hex(vector));
  });

  it('decodes it back, with any preamble length from 0 to 7', () => {
    for (let preamble = 0; preamble <= 7; preamble++) {
      expect(decodeDiscoveryResponse(encodeDiscoveryResponse('7a70:12345678', preamble))).toEqual({
        kind: 'uid',
        uid: '7a70:12345678',
      });
    }
  });

  it('round-trips the edge UIDs', () => {
    for (const uid of ['0000:00000001', '7fff:fffffffe', 'ffff:fffffffe', '0000:00000000']) {
      expect(decodeDiscoveryResponse(encodeDiscoveryResponse(uid))).toEqual({ kind: 'uid', uid });
    }
  });

  it('treats nothing as no response', () => {
    expect(decodeDiscoveryResponse(null)).toEqual({ kind: 'none' });
    expect(decodeDiscoveryResponse(new Uint8Array(0))).toEqual({ kind: 'none' });
  });

  it('skips stray zero bytes before the preamble', () => {
    const bytes = new Uint8Array([0, 0, ...hex(vector)]);
    expect(decodeDiscoveryResponse(bytes)).toEqual({ kind: 'uid', uid: '7a70:12345678' });
  });

  it('flags a bad checksum, a missing delimiter and short data as collisions', () => {
    const flipped = hex(vector);
    flipped[10] = (flipped[10] ?? 0) ^ 0x04; // damages an encoded UID byte but keeps the pattern
    expect(decodeDiscoveryResponse(flipped)).toEqual({ kind: 'collision', reason: 'checksum' });

    const noDelimiter = hex(vector);
    noDelimiter[7] = 0x00;
    noDelimiter[8] = 0x11;
    expect(decodeDiscoveryResponse(noDelimiter)).toMatchObject({ kind: 'collision' });

    expect(decodeDiscoveryResponse(hex(vector).subarray(0, 20))).toEqual({
      kind: 'collision',
      reason: 'length',
    });

    const badPattern = hex(vector);
    badPattern[9] = 0x00;
    expect(decodeDiscoveryResponse(badPattern)).toEqual({ kind: 'collision', reason: 'encoding' });
  });

  it('flags the OR of two responses as a collision', () => {
    const a = encodeDiscoveryResponse('7a70:12345678');
    const b = encodeDiscoveryResponse('1b2c:87654321');
    const merged = a.map((v, i) => v | (b[i] ?? 0));
    expect(decodeDiscoveryResponse(merged).kind).toBe('collision');
  });

  it('rejects a manufacturer-broadcast UID as a response', () => {
    expect(decodeDiscoveryResponse(encodeDiscoveryResponse('7a70:ffffffff'))).toMatchObject({
      kind: 'collision',
    });
  });
});

describe('PID parsers and builders', () => {
  it('round-trips DEVICE_INFO', () => {
    const info = {
      protocolVersion: 0x0100,
      modelId: 0x1234,
      productCategory: 0x0102,
      softwareVersionId: 0x01020304,
      footprint: 16,
      personalityCurrent: 2,
      personalityCount: 4,
      startAddress: 101,
      subDeviceCount: 0,
      sensorCount: 3,
    };
    const data = encodeDeviceInfo(info);
    expect(data.length).toBe(19);
    expect(parseDeviceInfo(data)).toEqual(info);
    expect(formatSoftwareVersionId(0x01020304)).toBe('1.2.3.4');
  });

  it('maps start address 0xFFFF to 0 and back', () => {
    const data = encodeDeviceInfo({
      protocolVersion: 0x0100,
      modelId: 1,
      productCategory: 0,
      softwareVersionId: 0,
      footprint: 0,
      personalityCurrent: 1,
      personalityCount: 1,
      startAddress: 0,
      subDeviceCount: 0,
      sensorCount: 0,
    });
    expect(data[14]).toBe(0xff);
    expect(parseDeviceInfo(data).startAddress).toBe(0);
    expect(RdmCommands.getDmxStartAddress().parse(Uint8Array.of(0xff, 0xff))).toBe(0);
  });

  it('rejects short responses with RdmParseError', () => {
    expect(() => parseDeviceInfo(new Uint8Array(18))).toThrow(RdmParseError);
    expect(() => parseSensorValue(new Uint8Array(8))).toThrow(RdmParseError);
    expect(() => RdmCommands.getLampHours().parse(new Uint8Array(3))).toThrow(RdmParseError);
  });

  it('parses text up to the first NUL and replaces non-ASCII', () => {
    expect(parseRdmText(Uint8Array.from([...Buffer.from('Spot 1'), 0, 0x41]))).toBe('Spot 1');
    expect(parseRdmText(Uint8Array.from([0x41, 0xe9, 0x42]))).toBe('A?B');
    expect([...encodeRdmText('Ünï')]).toEqual([0x3f, 0x6e, 0x3f]);
    expect(encodeRdmText('x'.repeat(40)).length).toBe(32);
  });

  it('parses the mute response with and without a binding UID', () => {
    expect(parseMuteResponse(Uint8Array.of(0, 0))).toMatchObject({ managedProxy: false });
    expect(parseMuteResponse(Uint8Array.of(0, 0x0b, 0x7a, 0x70, 0, 0, 0, 9))).toMatchObject({
      controlField: 0x0b,
      managedProxy: true,
      subDevice: true,
      proxiedDevice: true,
      bindingUid: '7a70:00000009',
    });
  });

  it('parses personality descriptions', () => {
    const data = Uint8Array.from([2, 0, 16, ...Buffer.from('16-bit mode')]);
    expect(parsePersonalityDescription(data)).toEqual({
      index: 2,
      footprint: 16,
      description: '16-bit mode',
    });
  });

  it('parses sensor definitions and values with signed fields', () => {
    const def = parseSensorDefinition(
      Uint8Array.from([
        1,
        0,
        1,
        0x03,
        0xff,
        0x38,
        0x03,
        0xe8,
        0x00,
        0x00,
        0x00,
        0x64,
        0x03,
        ...Buffer.from('Temp'),
      ]),
    );
    expect(def).toMatchObject({
      sensor: 1,
      type: 0,
      unit: 1,
      prefix: 3,
      rangeMin: -200,
      rangeMax: 1000,
      normalMin: 0,
      normalMax: 100,
      recordedValueSupport: true,
      lowHighSupport: true,
      description: 'Temp',
    });
    const value = parseSensorValue(Uint8Array.from([1, 0xff, 0xf6, 0, 5, 0, 50, 0, 10]));
    expect(value).toEqual({ sensor: 1, present: -10, lowest: 5, highest: 50, recorded: 10 });
    expect(sensorPrefixExponent(3)).toBe(-3);
    expect(sensorPrefixExponent(0x13)).toBe(3);
    expect(sensorPrefixExponent(0x04)).toBe(-6);
    expect(scaleSensorReading(1500, { prefix: 3 })).toBeCloseTo(1.5);
  });

  it('parses status messages and supported parameters', () => {
    const messages = parseStatusMessages(
      Uint8Array.from([0, 0, 4, 0x00, 0x10, 0, 70, 0xff, 0xff, 0, 0, 3, 0x80, 0x01, 0, 1, 0, 2]),
    );
    expect(messages).toEqual([
      {
        subDevice: 0,
        statusType: 4,
        statusTypeName: 'error',
        messageId: 0x10,
        value1: 70,
        value2: -1,
        description: 'Over temperature',
      },
      {
        subDevice: 0,
        statusType: 3,
        statusTypeName: 'warning',
        messageId: 0x8001,
        value1: 1,
        value2: 2,
      },
    ]);
    expect(parseSupportedParameters(Uint8Array.of(0x00, 0x81, 0x80, 0x01, 0x05))).toEqual([
      0x81, 0x8001,
    ]);
  });

  it('parses PARAMETER_DESCRIPTION', () => {
    const data = Uint8Array.from([
      0x80,
      0x01,
      2,
      0x06,
      0x03,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0xff,
      0xff,
      0,
      0,
      0,
      0,
      ...Buffer.from('Fan speed'),
    ]);
    expect(parseParameterDescription(data)).toMatchObject({
      pid: 0x8001,
      pdlSize: 2,
      maxValid: 0xffff,
      description: 'Fan speed',
    });
  });

  it('builds typed requests with validation', () => {
    expect(RdmCommands.setDmxStartAddress(257)).toMatchObject({
      commandClass: 'set',
      pid: RDM_PID.dmxStartAddress,
      data: Uint8Array.of(1, 1),
    });
    expect(() => RdmCommands.setDmxStartAddress(0)).toThrow(RangeError);
    expect(() => RdmCommands.setDmxStartAddress(513)).toThrow(RangeError);
    expect(RdmCommands.setIdentifyDevice(true).data).toEqual(Uint8Array.of(1));
    expect(RdmCommands.setDeviceLabel('Front').data).toEqual(Uint8Array.from(Buffer.from('Front')));
    expect(RdmCommands.getDmxPersonalityDescription(3).data).toEqual(Uint8Array.of(3));
    expect(() => RdmCommands.getSensorValue(256)).toThrow(RangeError);
    expect(RdmCommands.getParameterDescription(0x8001).data).toEqual(Uint8Array.of(0x80, 0x01));
    expect(RdmCommands.raw('get', 0x8123).pid).toBe(0x8123);
    expect(RdmCommands.discMute().commandClass).toBe('discovery');
  });
});
