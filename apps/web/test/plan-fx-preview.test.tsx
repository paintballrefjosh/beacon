import { venuePlanSchema } from '@beacon/core';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { useAuth } from '../src/api/session.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { plan2dPanel } from '../src/panels/plan2d.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { fixtureSelection } from '../src/state/selection.js';
import { FakeSocket, fakeClient, makeMe, renderWithProviders } from './helpers.js';
import { makeCue, makeCuelist } from './program-helpers.js';
import { makeFixture, makeProfile } from './rig-fixtures.js';

const profile = makeProfile(['Dimmer', 'ColorAdd_R']);
const front = makeFixture(profile, 1, { name: 'Front L', position: { x: -2, y: 3, z: 5 } });
const back = makeFixture(profile, 2, { name: 'Front R', position: { x: 2, y: 3, z: 5 } });
const list = makeCuelist(1, 'Worship Set', (id) => [makeCue(id, '1', { name: 'Chase' })]);
const [cue1] = list.cues;

beforeAll(() => {
  const context = new Proxy(
    {},
    { get: (_target, key) => (key === 'canvas' ? {} : () => ({ width: 10 })), set: () => true },
  );
  HTMLCanvasElement.prototype.getContext = (() => context) as never;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  fixtureSelection.clear();
  cueFocus.clear();
});

function Authed({ children }: { children: ReactNode }) {
  const { state } = useAuth();
  return state.status === 'authenticated' ? <>{children}</> : null;
}

/** A red chase on the front fixture: 20 Hz (fast, so a test sees it change), red then dark. */
const chase = {
  id: 'fx',
  kind: 'chase',
  waveform: 0,
  shape: 0,
  rate: { mode: 'hz', hz: 20 },
  size: 1,
  offset: 0,
  mode: 'absolute',
  duty: 1,
  fadeInSec: 0,
  fadeOutSec: 0,
  slots: [0],
  phases: [0],
  roles: [0],
  steps: 2,
  stepValues: [1, 0],
  stepFade: 0,
  slotKeys: [`${front.id}/ColorAdd_R`],
};

function previewOf(programEffects: unknown[]) {
  return {
    programVersion: 4,
    merged: 'none',
    cuelistId: list.id,
    cueId: cue1?.id,
    cueNumber: '1',
    cueIndex: 0,
    look: {},
    released: [],
    held: {},
    slotValues: {},
    heldSlotValues: {},
    fixtures: [
      { fixtureId: front.id, intensity: 1, color: { r: 1, g: 0, b: 0 } },
      { fixtureId: back.id, intensity: 1, color: { r: 0, g: 0, b: 1 } },
    ],
    effects: [],
    programEffects,
    diagnostics: [],
  };
}

function setup(programEffects: unknown[]) {
  const client = fakeClient({
    me: () => Promise.resolve(makeMe('admin')),
    command: vi.fn(() => Promise.resolve({})),
    request: (_method: string, path: string) => {
      if (path === '/fixtures') return Promise.resolve([front, back]);
      if (path === '/profiles') return Promise.resolve([profile]);
      if (path === `/cuelists/${list.id}`) return Promise.resolve(list);
      if (/\/state$/.test(path)) return Promise.resolve(previewOf(programEffects));
      if (path === '/playback') {
        return Promise.resolve({
          programVersion: 1,
          grandMaster: 1,
          blackout: false,
          cuelists: [],
          tempo: { bpm: 120, beatPhase: 0 },
        });
      }
      if (path === '/history') return Promise.resolve({ undo: [], redo: [] });
      if (path === '/room-objects') return Promise.resolve([]);
      return Promise.resolve(venuePlanSchema.parse({}));
    },
  });
  const Panel = plan2dPanel.component;
  renderWithProviders(
    <Authed>
      <Panel {...({} as PanelProps)} />
    </Authed>,
    { client, socket: new FakeSocket() },
  );
}

const row = (id: string) => document.querySelector(`li[data-fixture-id="${id}"]`);

async function openPreview() {
  await screen.findByLabelText('2D plan of the stage');
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  act(() => cueFocus.focusCue(list.id, cue1?.id ?? null));
  await waitFor(() => expect(row(front.id)).toHaveAttribute('data-intensity', '1'));
}

describe('Plan2d Preview: effect animation', () => {
  it('animates the fixtures a previewed effect drives, and only those', async () => {
    setup([chase]);
    await openPreview();
    const seen = new Set<string>();
    await waitFor(
      () => {
        seen.add(row(front.id)?.getAttribute('data-color') ?? '');
        expect(seen.size).toBeGreaterThanOrEqual(2);
      },
      { timeout: 4000, interval: 10 },
    );
    // Red and dark (the chase's two steps), never anything else.
    expect([...seen].every((color) => color === '#ff0000' || color === '#000000')).toBe(true);
    // The fixture the effect does not drive keeps its still look.
    expect(row(back.id)).toHaveAttribute('data-color', '#0000ff');
  });

  it('keeps a preview without effects still', async () => {
    setup([]);
    await openPreview();
    const before = row(front.id)?.getAttribute('data-color');
    await act(() => new Promise((resolve) => setTimeout(resolve, 150)));
    expect(row(front.id)?.getAttribute('data-color')).toBe(before);
    expect(before).toBe('#ff0000');
  });

  it('stops animating when the plan goes back to Live', async () => {
    setup([chase]);
    await openPreview();
    fireEvent.click(screen.getByRole('button', { name: 'Live' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Live' })).toHaveAttribute('aria-pressed', 'true'),
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 250)));
    const frozen = row(front.id)?.getAttribute('data-color');
    await act(() => new Promise((resolve) => setTimeout(resolve, 120)));
    expect(row(front.id)?.getAttribute('data-color')).toBe(frozen);
  });
});
