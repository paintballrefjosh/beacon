import { act, fireEvent, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { actorCan } from '../src/lib/permissions.js';
import { clockPanel, useSecondTick } from '../src/panels/clock.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { PANELS, availablePanels } from '../src/panels/registry.js';
import { groupPanels } from '../src/workspace/panel-groups.js';
import { fakeClient, makeMe, renderWithProviders } from './helpers.js';

const Panel = clockPanel.component;

function setup(
  options: { status?: () => Promise<unknown>; params?: Record<string, unknown> } = {},
) {
  const updateParameters = vi.fn();
  const props = {
    params: options.params ?? {},
    api: { updateParameters },
  } as unknown as PanelProps;
  const client = fakeClient({
    status: options.status ?? (() => Promise.reject(new Error('offline'))),
  });
  renderWithProviders(<Panel {...props} />, { client });
  return { updateParameters };
}

describe('Clock panel', () => {
  it('is registered in the Run group and open to every role', () => {
    expect(PANELS).toContain(clockPanel);
    expect(clockPanel.permission).toBeNull();
    for (const role of ['operator', 'programmer', 'admin'] as const) {
      const { actor } = makeMe(role);
      const ids = availablePanels((permission) => actorCan(actor, permission)).map((p) => p.id);
      expect(ids).toContain('clock');
    }
    const run = groupPanels(PANELS).find((group) => group.id === 'run');
    expect(run?.panels.map((p) => p.id)).toContain('clock');
  });

  it('shows the time with seconds and the date, and says it uses the device clock', async () => {
    setup();
    expect(await screen.findByTestId('clock-time')).toHaveTextContent(
      /^\d{1,2}:\d{2}:\d{2}(\s?[AP]M)?$/,
    );
    expect(screen.getByTestId('clock-date')).toHaveTextContent(/\d{4}/);
    await waitFor(() =>
      expect(screen.getByTestId('clock-source')).toHaveTextContent("Using this device's clock"),
    );
    expect(screen.getByTestId('clock-time')).toHaveAttribute('data-source', 'local');
  });

  it("uses the server's time when the server answers", async () => {
    const skew = 3 * 3_600_000; // the server is three hours ahead of this device
    setup({
      status: () => Promise.resolve({ serverTime: new Date(Date.now() + skew).toISOString() }),
      params: { hours: '24' },
    });
    await waitFor(() =>
      expect(screen.getByTestId('clock-source')).toHaveTextContent('Synced to the Beacon server'),
    );
    expect(screen.getByTestId('clock-time')).toHaveAttribute('data-source', 'server');
    // The corrected reading shows on the next second.
    await waitFor(
      () => {
        const shown = screen.getByTestId('clock-time').getAttribute('datetime');
        expect(Math.abs(Date.parse(shown ?? '') - (Date.now() + skew))).toBeLessThan(1500);
      },
      { timeout: 2500 },
    );
  });

  it('keeps the hour format and the date toggle in the panel params', async () => {
    const { updateParameters } = setup();
    const time = await screen.findByTestId('clock-time');
    fireEvent.click(screen.getByRole('button', { name: '24 h' }));
    expect(time).toHaveTextContent(/^\d{2}:\d{2}:\d{2}$/);
    expect(screen.getByRole('button', { name: '24 h' })).toHaveAttribute('aria-pressed', 'true');
    expect(updateParameters).toHaveBeenLastCalledWith({ hours: '24', showDate: true });
    fireEvent.click(screen.getByRole('button', { name: '12 h' }));
    expect(time).toHaveTextContent(/[AP]M$/);

    fireEvent.click(screen.getByRole('checkbox', { name: 'Show date' }));
    expect(screen.queryByTestId('clock-date')).toBeNull();
    expect(updateParameters).toHaveBeenLastCalledWith({ hours: '12', showDate: false });
  });

  it('restores its saved params', async () => {
    setup({ params: { hours: '24', showDate: false } });
    expect(await screen.findByTestId('clock-time')).toHaveTextContent(/^\d{2}:\d{2}:\d{2}$/);
    expect(screen.queryByTestId('clock-date')).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Show date' })).not.toBeChecked();
  });
});

describe('useSecondTick', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('changes exactly on each second, whatever the offset', () => {
    vi.setSystemTime(1_000_000_300);
    const offset = 400; // a corrected clock: its seconds are not the device's
    const { result } = renderHook(() => useSecondTick(() => Date.now() + offset));
    expect(result.current).toBe(1_000_000_700);
    const seen: number[] = [];
    for (let i = 0; i < 4; i++) {
      act(() => void vi.advanceTimersToNextTimer());
      seen.push(result.current);
    }
    // Every reading is the start of a second (plus the 2 ms hair), exactly 1 s apart.
    expect(seen.map((ms) => ms % 1000)).toEqual([2, 2, 2, 2]);
    expect(seen[1]! - seen[0]!).toBe(1000);
  });

  it('re-reads the clock when a hidden tab comes back', () => {
    vi.setSystemTime(5_000_000);
    const { result } = renderHook(() => useSecondTick(() => Date.now()));
    vi.setSystemTime(5_030_000);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(result.current).toBe(5_030_000);
  });
});
