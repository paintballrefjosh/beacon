import { afterEach, describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { ImportWorker } from '../src/import-worker/import-worker.js';

const workers: ImportWorker[] = [];
const create = (options?: { timeoutMs?: number }) => {
  const worker = new ImportWorker(options);
  workers.push(worker);
  return worker;
};
afterEach(() => Promise.all(workers.splice(0).map((worker) => worker.close())));

const qxf = (model: string) =>
  strToU8(`<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition">
    <Manufacturer>Acme</Manufacturer><Model>${model}</Model><Type>Dimmer</Type>
    <Channel Name="Dimmer" Preset="IntensityMasterDimmer"/>
    <Mode Name="1ch"><Channel Number="0">Dimmer</Channel></Mode></FixtureDefinition>`);

/** An MVR with so many lights that reading it takes a good while. */
const heavyMvr = () => {
  const fixtures = Array.from(
    { length: 60_000 },
    (_, i) => `<Fixture name="L${i}" uuid="u${i}"><FixtureID>${i + 1}</FixtureID></Fixture>`,
  ).join('');
  return zipSync({
    'GeneralSceneDescription.xml': strToU8(
      `<GeneralSceneDescription verMajor="1" verMinor="5"><Scene><Layers><Layer name="A"><ChildList>${fixtures}</ChildList></Layer></Layers></Scene></GeneralSceneDescription>`,
    ),
  });
};

describe('ImportWorker', () => {
  it('converts files in order and reports bad ones as validation errors', async () => {
    const worker = create();
    const results = await Promise.allSettled([
      worker.run('fixtureFile', { bytes: qxf('One'), hints: {} }),
      worker.run('fixtureFile', { bytes: strToU8('nonsense'), hints: { filename: 'a.txt' } }),
      worker.run('mvr', { bytes: strToU8('not a zip'), maxModelBytes: 1 }),
      worker.run('fixtureFile', { bytes: qxf('Two'), hints: {} }),
    ]);
    expect(results.map((r) => (r.status === 'fulfilled' ? 'ok' : 'error'))).toEqual([
      'ok',
      'error',
      'error',
      'ok',
    ]);
    expect(results[0]).toMatchObject({ value: { format: 'qlcplus', profile: { model: 'One' } } });
    expect(results[1]).toMatchObject({ reason: { code: 'VALIDATION' } });
    expect(results[2]).toMatchObject({ reason: { code: 'VALIDATION' } });
  });

  it('leaves this thread free while a heavy file is read', async () => {
    const worker = create();
    await worker.run('fixtureFile', { bytes: qxf('Warm up'), hints: {} });
    let turns = 0;
    const timer = setInterval(() => turns++, 1);
    const doc = await worker.run('mvr', { bytes: heavyMvr(), maxModelBytes: 1 });
    clearInterval(timer);
    expect(doc.fixtures).toHaveLength(60_000);
    expect(turns).toBeGreaterThan(5);
  });

  it('gives up on a file that takes too long, and goes on with the next', async () => {
    const options = { timeoutMs: 1 };
    const worker = create(options);
    await expect(worker.run('mvr', { bytes: heavyMvr(), maxModelBytes: 1 })).rejects.toMatchObject({
      code: 'VALIDATION',
      message: 'The file takes too long to read',
    });
    options.timeoutMs = 20_000;
    await expect(
      worker.run('fixtureFile', { bytes: qxf('Next'), hints: {} }),
    ).resolves.toBeTruthy();
  });

  it('refuses work once closed', async () => {
    const worker = create();
    const waiting = worker.run('mvr', { bytes: heavyMvr(), maxModelBytes: 1 });
    const closed = expect(waiting).rejects.toMatchObject({ code: 'CONFLICT' });
    await worker.close();
    await closed;
    await expect(worker.run('fixtureFile', { bytes: qxf('x'), hints: {} })).rejects.toThrow();
  });
});
