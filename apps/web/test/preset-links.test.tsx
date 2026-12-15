import { programmerSetAttribute } from '@beacon/core';
import type { FixtureValues, Preset, PresetSource } from '@beacon/core';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { useLiveCommand } from '../src/api/live-command.js';
import { presetLinksOf } from '../src/api/preset-links.js';
import { assignmentsOf } from '../src/api/selection-assignments.js';
import { cueEditFromProgrammerCall } from '../src/lib/edit-target.js';
import { FakeProgram, renderProgram } from './program-helpers.js';

const raw = (value: number) => ({ kind: 'raw' as const, value });
const warm = {
  id: 'warm',
  name: 'Warm',
  values: { byFixture: { a: { ColorAdd_R: raw(1), Dimmer: raw(0.8) } }, byProfile: {} },
} as unknown as Preset;
const source: PresetSource = {
  preset: (id) => (id === 'warm' ? warm : undefined),
  profileOf: () => undefined,
};
const values = (own: object) => ({ a: own }) as unknown as FixtureValues;
const link = { kind: 'preset', presetId: 'warm' };

describe('preset links', () => {
  it('names the preset per kind of value until that kind is changed', () => {
    const of = (own: object) => Object.fromEntries(presetLinksOf(['a'], values(own), source));
    expect(of({ Preset_All: link })).toEqual({ Intensity: ['Warm'], Color: ['Warm'] });
    expect(of({ Preset_All: { ...link, except: ['Color'] }, ColorAdd_R: raw(0.5) })).toEqual({
      Intensity: ['Warm'],
    });
  });

  it('no longer marks a preset in the pool once everything it gave was changed', () => {
    const marked = (own: object) => [
      ...assignmentsOf({
        selection: ['a'],
        values: values(own),
        effects: [],
        groups: [],
        presets: source,
      }).presetIds,
    ];
    expect(marked({ Preset_All: link })).toEqual(['warm']);
    expect(marked({ Preset_All: link, ColorAdd_R: raw(0), Dimmer: raw(0) })).toEqual([]);
  });

  it('nudges from the value the preset shows', () => {
    const calls = cueEditFromProgrammerCall(
      'programmer.setAttribute',
      { fixtureIds: ['a'], attribute: 'Dimmer', value: { kind: 'relative', delta: 0.1 } },
      values({ Preset_All: link }),
      undefined,
      source,
    );
    expect(calls?.[0]?.set?.['Dimmer']).toMatchObject({ value: expect.closeTo(0.9) as number });
  });

  it('says what was unlinked, in a note that needs no answer', async () => {
    const program = new FakeProgram();
    program.on('programmer.setAttribute', () => ({
      applied: 4,
      skipped: [],
      mode: 'live',
      unlinked: [{ presetId: 'warm', name: 'Warm', families: ['Color'], fixtures: 4 }],
    }));
    function Edit() {
      const run = useLiveCommand();
      return (
        <button
          type="button"
          onClick={() =>
            void run(programmerSetAttribute, { attribute: 'ColorAdd_R', value: raw(0.5) })
          }
        >
          Edit
        </button>
      );
    }
    renderProgram(<Edit />, { program });
    await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(await screen.findByText('Color unlinked from Warm on 4 lights.')).toBeInTheDocument();
  });
});
