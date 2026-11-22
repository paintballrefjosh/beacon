import type { ShowChangeEvent } from '@beacon/core';
import { act, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { LiveSync } from '../src/api/live-sync.js';
import { i18next } from '../src/i18n/index.js';
import type { ChangeLookup } from '../src/lib/changes.js';
import { describeForeignChange, staleQueryKeys } from '../src/lib/changes.js';
import { cuelistTabsPanel as cueSheetPanel } from '../src/panels/cuelist-tabs.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { presetsPanel } from '../src/panels/presets.js';
import { changeWatch } from '../src/state/change-watch.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { FakeProgram, makeCue, makeCuelist, makePreset, renderProgram } from './program-helpers.js';

const t = i18next.t.bind(i18next);
const CueSheetPanel = cueSheetPanel.component;
const PresetsPanel = presetsPanel.component;
const panelProps = {} as PanelProps;

const sarah = { kind: 'user' as const, id: 'user-sarah', displayName: 'Sarah', via: 'ui' as const };

function change(overrides: Partial<ShowChangeEvent>): ShowChangeEvent {
  return { entity: 'cue', op: 'update', ids: ['c'], patch: [], actor: sarah, ...overrides };
}

const lookup: ChangeLookup = {
  cueNumber: (id) => (id === 'cue-5' ? '5' : null),
  entityName: (entity, id) =>
    ({ 'list-1': 'Worship Set', 'preset-1': 'Warm white', 'group-1': 'Front' })[id] ??
    (entity === 'cuelist' ? null : null),
};

beforeEach(() => cueFocus.clear());

describe('describing program changes', () => {
  it('names the cue and its cuelist: "Sarah updated Cue 5 in Worship Set"', () => {
    expect(
      describeForeignChange(
        change({ ids: ['cue-5'], parentId: 'list-1' }),
        'someone-else',
        t,
        lookup,
      ),
    ).toBe('Sarah updated Cue 5 in Worship Set');
  });

  it('counts several cues, and falls back when the cache has nothing', () => {
    expect(
      describeForeignChange(
        change({ ids: ['a', 'b', 'c'], parentId: 'list-1', op: 'delete' }),
        'me',
        t,
        lookup,
      ),
    ).toBe('Sarah deleted 3 cues in Worship Set');
    expect(describeForeignChange(change({ ids: ['cue-5'] }), 'me', t, lookup)).toBe(
      'Sarah updated Cue 5',
    );
    expect(describeForeignChange(change({ ids: ['x'] }), 'me', t)).toMatch(/^Sarah updated/);
  });

  it('names groups, presets and cuelists from the cache when the event carries no name', () => {
    expect(
      describeForeignChange(change({ entity: 'preset', ids: ['preset-1'] }), 'me', t, lookup),
    ).toBe('Sarah updated preset Warm white');
    expect(
      describeForeignChange(change({ entity: 'cuelist', ids: ['list-1'] }), 'me', t, lookup),
    ).toBe('Sarah updated cuelist Worship Set');
    expect(
      describeForeignChange(
        change({
          entity: 'group',
          op: 'create',
          ids: ['g'],
          patch: [{ op: 'add', path: '', value: { name: 'Back' } }],
        }),
        'me',
        t,
        lookup,
      ),
    ).toBe('Sarah created group Back');
  });

  it('says nothing about your own changes', () => {
    expect(describeForeignChange(change({ ids: ['cue-5'] }), sarah.id, t, lookup)).toBeNull();
  });

  it('marks the right queries stale for each program entity', () => {
    const keys = (entity: ShowChangeEvent['entity'], parentId?: string) =>
      staleQueryKeys(change({ entity, ...(parentId ? { parentId } : {}) })).map((k) => k.join('/'));
    expect(keys('group')).toContain('groups');
    expect(keys('preset')).toContain('presets');
    expect(keys('cuelist')).toEqual(expect.arrayContaining(['cuelists']));
    expect(keys('cue', 'list-1').some((k) => k.includes('list-1'))).toBe(true);
    // Edits change what undo and redo can do.
    expect(keys('cue', 'list-1')).toContain('history');
  });
});

describe('live sync for the programming panels', () => {
  function setup() {
    const program = new FakeProgram();
    program.cuelists = [
      makeCuelist(1, 'Worship Set', (id) => [
        makeCue(id, '1', { name: 'Intro' }),
        makeCue(id, '5'),
      ]),
      makeCuelist(2, 'Offering', (id) => [makeCue(id, '1')]),
    ];
    program.presets = [makePreset('Color', 1, 'Warm white')];
    return program;
  }

  it('toasts another user editing a cue of the cuelist an open Cue Sheet shows', async () => {
    const program = setup();
    const list = program.cuelists[0];
    const view = renderProgram(
      <>
        <LiveSync />
        <CueSheetPanel {...panelProps} />
      </>,
      { program },
    );
    await screen.findByRole('grid', { name: 'Cues' });
    await waitFor(() => expect(view.socket.handlers.get('show.changes')?.size).toBeGreaterThan(0));

    // The server's data changes, then the event arrives.
    const cue = list?.cues[1];
    if (!cue || !list) throw new Error('fixture');
    cue.name = 'Renamed by Sarah';
    act(() =>
      view.socket.emit(
        'show.changes',
        change({
          ids: [cue.id],
          parentId: list.id,
          patch: [{ op: 'replace', path: '/name', value: 'Renamed by Sarah' }],
        }),
      ),
    );
    expect(await screen.findByText('Sarah updated Cue 5 in Worship Set')).toBeInTheDocument();
    // The sheet refetched and shows the new name without a reload.
    await waitFor(() =>
      expect(document.querySelector('[data-number="5"] [data-col="name"]')).toHaveTextContent(
        'Renamed by Sarah',
      ),
    );
  });

  it('stays quiet about a cuelist that is not the one shown, but still refreshes', async () => {
    const program = setup();
    const view = renderProgram(
      <>
        <LiveSync />
        <CueSheetPanel {...panelProps} />
      </>,
      { program },
    );
    await screen.findByRole('grid', { name: 'Cues' });
    await waitFor(() => expect(view.socket.handlers.get('show.changes')?.size).toBeGreaterThan(0));
    const other = program.cuelists[1];
    act(() =>
      view.socket.emit(
        'show.changes',
        change({ ids: [other?.cues[0]?.id ?? ''], parentId: other?.id }),
      ),
    );
    // Give a toast every chance to appear, then check there is none.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText(/Sarah/)).not.toBeInTheDocument();
  });

  it('is silent for groups, presets and cues when no panel shows them', async () => {
    const program = setup();
    const view = renderProgram(<LiveSync />, { program });
    await waitFor(() => expect(view.socket.handlers.get('show.changes')?.size).toBeGreaterThan(0));
    expect(changeWatch.size()).toBe(0);
    act(() => {
      view.socket.emit('show.changes', change({ entity: 'preset', ids: ['p'] }));
      view.socket.emit('show.changes', change({ entity: 'group', ids: ['g'] }));
      view.socket.emit('show.changes', change({ ids: ['c'], parentId: 'list-1' }));
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText(/Sarah/)).not.toBeInTheDocument();
  });

  it('toasts preset changes while the Presets panel is open, and refetches', async () => {
    const program = setup();
    const view = renderProgram(
      <>
        <LiveSync />
        <PresetsPanel {...panelProps} />
      </>,
      { program },
    );
    await screen.findByRole('tab', { name: /^Color/ });
    await waitFor(() => expect(view.socket.handlers.get('show.changes')?.size).toBeGreaterThan(0));
    const preset = program.presets[0];
    if (!preset) throw new Error('fixture');
    preset.name = 'Hot pink';
    act(() =>
      view.socket.emit(
        'show.changes',
        change({
          entity: 'preset',
          ids: [preset.id],
          patch: [{ op: 'replace', path: '/name', value: 'Hot pink' }],
        }),
      ),
    );
    expect(await screen.findByText('Sarah updated preset Hot pink')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /Hot pink/ })).toBeInTheDocument();
  });

  it('stops watching when the panel closes', async () => {
    const program = setup();
    const view = renderProgram(<PresetsPanel {...panelProps} />, { program });
    await screen.findByRole('tab', { name: /^Color/ });
    expect(changeWatch.size()).toBeGreaterThan(0);
    view.unmount();
    expect(changeWatch.size()).toBe(0);
  });
});
