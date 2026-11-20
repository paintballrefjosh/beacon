import { describe, expect, it } from 'vitest';
import type { Group } from '@beacon/core';
import { deriveLayout } from '../src/lib/programmer-model.js';
import {
  byNumber,
  fixturePool,
  isRemotePath,
  parseFixtureNumber,
  remoteAccess,
  remoteControls,
  selectionLabel,
  stepFixture,
} from '../src/remote/remote-model.js';
import { isLoopbackHost, lanAccessOn, remoteAddresses, remoteUrl } from '../src/lib/remote-urls.js';
import { makeGroup } from './program-helpers.js';
import { makeFixture, makeProfile } from './rig-fixtures.js';

const par = makeProfile(['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B']);
const mover = makeProfile(['Pan', 'Tilt', 'Dimmer', 'Zoom', 'Focus1']);
const dimmer = makeProfile(['Dimmer']);
const f12 = makeFixture(par, 12);
const f3 = makeFixture(par, 3);
const f7 = makeFixture(mover, 7);
const fixtures = [f12, f3, f7];

describe('remote access', () => {
  const has =
    (...permissions: string[]) =>
    (p: string) =>
      permissions.includes(p);
  it('needs program.edit plus a programmer mode', () => {
    expect(remoteAccess(has('playback.run'))).toBe('none');
    expect(remoteAccess(has('program.edit'))).toBe('none');
    expect(remoteAccess(has('program.edit', 'programmer.blind'))).toBe('blind-only');
    expect(remoteAccess(has('program.edit', 'programmer.live', 'programmer.blind'))).toBe('live');
  });
});

describe('fixture number keypad', () => {
  it('accepts positive whole numbers only', () => {
    expect(parseFixtureNumber('12')).toBe(12);
    expect(parseFixtureNumber('007')).toBe(7);
    expect(parseFixtureNumber('')).toBeNull();
    expect(parseFixtureNumber('0')).toBeNull();
    expect(parseFixtureNumber('1.5')).toBeNull();
    expect(parseFixtureNumber('-3')).toBeNull();
  });
});

describe('fixture pool and stepping', () => {
  const group = makeGroup(1, 'Spots', [f7.id, f12.id]);
  const groups: Group[] = [group];

  it('steps through every fixture by number, or through a group in its own order', () => {
    expect(byNumber(fixtures).map((f) => f.number)).toEqual([3, 7, 12]);
    expect(fixturePool(fixtures, groups, null).map((f) => f.number)).toEqual([3, 7, 12]);
    expect(fixturePool(fixtures, groups, group.id).map((f) => f.number)).toEqual([7, 12]);
    expect(fixturePool(fixtures, groups, 'missing').map((f) => f.number)).toEqual([3, 7, 12]);
  });

  it('next and previous wrap around and start at the ends with no selection', () => {
    const pool = fixturePool(fixtures, groups, null);
    expect(stepFixture(pool, [], 'next')?.number).toBe(3);
    expect(stepFixture(pool, [], 'prev')?.number).toBe(12);
    expect(stepFixture(pool, [f3.id], 'next')?.number).toBe(7);
    expect(stepFixture(pool, [f12.id], 'next')?.number).toBe(3);
    expect(stepFixture(pool, [f3.id], 'prev')?.number).toBe(12);
    // More than one selected, or outside the pool: like no selection.
    expect(stepFixture(pool, [f3.id, f7.id], 'next')?.number).toBe(3);
    expect(stepFixture(fixturePool(fixtures, groups, group.id), [f3.id], 'next')?.number).toBe(7);
    expect(stepFixture([], [], 'next')).toBeNull();
  });

  it('labels the selection', () => {
    expect(selectionLabel([], fixtures, groups)).toEqual({ kind: 'none' });
    expect(selectionLabel([f12.id], fixtures, groups)).toEqual({ kind: 'one', fixture: f12 });
    expect(selectionLabel([f12.id, f7.id], fixtures, groups)).toEqual({
      kind: 'many',
      count: 2,
      group,
    });
    expect(selectionLabel([f3.id, f7.id], fixtures, groups)).toEqual({
      kind: 'many',
      count: 2,
      group: null,
    });
  });
});

describe('remote controls', () => {
  const layoutOf = (...selected: typeof fixtures) =>
    deriveLayout(
      selected.map((f) => f.id as string),
      new Map(fixtures.map((f) => [f.id as string, f])),
      new Map([par, mover, dimmer].map((p) => [p.id as string, p])),
    );

  it('offers intensity and colour for a par and hides pan/tilt', () => {
    expect(remoteControls(layoutOf(f12))).toMatchObject({
      intensity: true,
      color: true,
      position: false,
      zoom: null,
      focus: null,
    });
  });

  it('offers position, zoom and focus for a mover', () => {
    expect(remoteControls(layoutOf(f7))).toMatchObject({
      intensity: true,
      color: false,
      position: true,
      zoom: 'Zoom',
      focus: 'Focus1',
    });
  });
});

describe('remote path and addresses', () => {
  it('knows its path', () => {
    expect(isRemotePath('/remote')).toBe(true);
    expect(isRemotePath('/remote/')).toBe(true);
    expect(isRemotePath('/')).toBe(false);
    expect(isRemotePath('/remotely')).toBe(false);
  });

  it('builds URLs in the scheme and port of the page, one per LAN interface', () => {
    const page = { protocol: 'http:', hostname: 'localhost', port: '8080' };
    expect(remoteUrl(page, '192.168.1.20')).toBe('http://192.168.1.20:8080/remote');
    expect(remoteUrl({ protocol: 'https:', hostname: 'x', port: '' }, '10.0.0.5')).toBe(
      'https://10.0.0.5/remote',
    );
    const nic = (name: string, address: string, internal = false) => ({
      name,
      address,
      netmask: '255.255.255.0',
      broadcast: '',
      cidr: 24,
      mac: '',
      internal,
    });
    const result = remoteAddresses(page, [
      nic('lo', '127.0.0.1', true),
      nic('eth0', '192.168.1.20'),
      nic('wlan0', '10.0.0.7'),
      nic('eth0:1', '192.168.1.20'),
    ]);
    expect(result.lan).toEqual([
      { name: 'eth0', url: 'http://192.168.1.20:8080/remote' },
      { name: 'wlan0', url: 'http://10.0.0.7:8080/remote' },
    ]);
    expect(result.current).toBe('http://localhost:8080/remote');
    expect(result.currentIsLoopback).toBe(true);
  });

  it('reads LAN access from the network host', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('192.168.1.5')).toBe(false);
    expect(lanAccessOn('127.0.0.1')).toBe(false);
    expect(lanAccessOn('0.0.0.0')).toBe(true);
    expect(lanAccessOn(null)).toBeNull();
  });
});
