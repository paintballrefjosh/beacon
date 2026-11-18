import type { CuelistListItem } from '../src/api/program.js';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HoldButton } from '../src/ui/hold-button.js';
import {
  HOUSE_CUELIST_NUMBER,
  isHouseCuelist,
  loadServiceCuelist,
  pickServiceCuelist,
  saveServiceCuelist,
  serviceCandidates,
} from '../src/state/service-cuelist.js';

describe('HoldButton', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const setup = (extra: { disabled?: boolean } = {}) => {
    const onHold = vi.fn();
    const onEarly = vi.fn();
    render(
      <HoldButton onHold={onHold} onEarlyRelease={onEarly} {...extra}>
        Hold me
      </HoldButton>,
    );
    return { onHold, onEarly, button: screen.getByRole('button', { name: 'Hold me' }) };
  };

  it('fires only after the full hold', () => {
    const { onHold, onEarly, button } = setup();
    fireEvent.pointerDown(button, { button: 0 });
    expect(button).toHaveAttribute('data-holding', 'true');
    act(() => void vi.advanceTimersByTime(999));
    expect(onHold).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(2));
    expect(onHold).toHaveBeenCalledTimes(1);
    fireEvent.pointerUp(button);
    expect(onEarly).not.toHaveBeenCalled();
    expect(button).not.toHaveAttribute('data-holding');
  });

  it('cancels on an early release and reports the tap', () => {
    const { onHold, onEarly, button } = setup();
    fireEvent.pointerDown(button, { button: 0 });
    act(() => void vi.advanceTimersByTime(400));
    fireEvent.pointerUp(button);
    act(() => void vi.advanceTimersByTime(2000));
    expect(onHold).not.toHaveBeenCalled();
    expect(onEarly).toHaveBeenCalledTimes(1);
  });

  it('works from the keyboard and ignores key repeat', () => {
    const { onHold, button } = setup();
    fireEvent.keyDown(button, { key: ' ' });
    fireEvent.keyDown(button, { key: ' ', repeat: true });
    act(() => void vi.advanceTimersByTime(1100));
    expect(onHold).toHaveBeenCalledTimes(1);
  });

  it('cancels when the pointer is cancelled or focus is lost', () => {
    const { onHold, button } = setup();
    fireEvent.pointerDown(button, { button: 0 });
    fireEvent.pointerCancel(button);
    act(() => void vi.advanceTimersByTime(1500));
    expect(onHold).not.toHaveBeenCalled();
    fireEvent.pointerDown(button, { button: 0 });
    fireEvent.blur(button);
    act(() => void vi.advanceTimersByTime(1500));
    expect(onHold).not.toHaveBeenCalled();
  });

  it('does nothing when disabled', () => {
    const { onHold, button } = setup({ disabled: true });
    fireEvent.pointerDown(button, { button: 0 });
    act(() => void vi.advanceTimersByTime(1500));
    expect(onHold).not.toHaveBeenCalled();
  });

  it('ignores the right mouse button', () => {
    const { onHold, button } = setup();
    fireEvent.pointerDown(button, { button: 2 });
    act(() => void vi.advanceTimersByTime(1500));
    expect(onHold).not.toHaveBeenCalled();
  });
});

describe('service cuelist selection', () => {
  const list = (id: string, number: number, name: string) =>
    ({ id, number, name }) as CuelistListItem;
  const house = list('house', HOUSE_CUELIST_NUMBER, 'Anything');
  const lists = [
    house,
    list('b', 3, 'Offering'),
    list('a', 2, 'Worship'),
    list('h2', 9, 'House Lights'),
  ];

  it('treats cuelist 1000 or a name starting with House as the house cuelist', () => {
    expect(isHouseCuelist(house)).toBe(true);
    expect(isHouseCuelist(list('h2', 9, 'House Lights'))).toBe(true);
    expect(isHouseCuelist(list('x', 4, 'Housekeeping'))).toBe(false);
  });

  it('offers non-house cuelists by number, or everything when only House exists', () => {
    expect(serviceCandidates(lists).map((c) => c.id)).toEqual(['a', 'b']);
    expect(serviceCandidates([house]).map((c) => c.id)).toEqual(['house']);
  });

  it('prefers the remembered cuelist, then the focused one, then the lowest number', () => {
    expect(pickServiceCuelist(lists, 'b', 'a')?.id).toBe('b');
    expect(pickServiceCuelist(lists, 'gone', 'b')?.id).toBe('b');
    expect(pickServiceCuelist(lists, null, 'house')?.id).toBe('a');
    expect(pickServiceCuelist([], null, null)).toBeNull();
  });

  it('remembers the choice per user and survives blocked storage', () => {
    saveServiceCuelist('u1', 'b');
    expect(loadServiceCuelist('u1')).toBe('b');
    expect(loadServiceCuelist('u2')).toBeNull();
    const blocked = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(loadServiceCuelist('u1', blocked)).toBeNull();
    expect(() => saveServiceCuelist('u1', 'a', blocked)).not.toThrow();
  });
});
