import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Fader } from '../src/ui/fader.js';

// jsdom has no layout: a 200 px long track whose 28 px thumb sits inside it.
const THUMB = 28;
const TRACK = 200;

function layout() {
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.className.includes('thumb') ? THUMB : TRACK;
  });
  const slider = screen.getByRole('slider');
  slider.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: TRACK, height: TRACK, right: TRACK, bottom: TRACK }) as DOMRect;
  return slider;
}

function press(element: Element, type: string, x: number, y: number) {
  fireEvent(element, new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }));
}

afterEach(() => vi.restoreAllMocks());

describe('Fader thumb at the ends', () => {
  it('maps the pointer onto the thumb centre travel, so the whole thumb is inside the box', () => {
    const onChange = vi.fn();
    render(<Fader value={0} label="Master" orientation="horizontal" onChange={onChange} />);
    const slider = layout();
    // The thumb centre travels from x = 14 (0 %) to x = 186 (100 %).
    press(slider, 'pointerdown', 14, 10);
    expect(onChange).toHaveBeenLastCalledWith(0);
    press(slider, 'pointermove', 186, 10);
    expect(onChange).toHaveBeenLastCalledWith(1);
    press(slider, 'pointermove', 100, 10);
    expect(onChange).toHaveBeenLastCalledWith(0.5);
    // Grabbing the outer half of the thumb at either end (x = 1 and x = 199) stays at the end.
    press(slider, 'pointermove', 1, 10);
    expect(onChange).toHaveBeenLastCalledWith(0);
    press(slider, 'pointermove', 199, 10);
    expect(onChange).toHaveBeenLastCalledWith(1);
  });

  it('does the same for a vertical fader (up is more)', () => {
    const onChange = vi.fn();
    render(<Fader value={1} label="Master" orientation="vertical" onChange={onChange} />);
    const slider = layout();
    press(slider, 'pointerdown', 10, 14);
    expect(onChange).toHaveBeenLastCalledWith(1);
    press(slider, 'pointermove', 10, 186);
    expect(onChange).toHaveBeenLastCalledWith(0);
    press(slider, 'pointermove', 10, 100);
    expect(onChange).toHaveBeenLastCalledWith(0.5);
  });

  it('positions the thumb and fill from --level, not from a percentage of the box', () => {
    const { rerender } = render(<Fader value={0.25} label="Master" onChange={() => undefined} />);
    expect(screen.getByRole('slider').style.getPropertyValue('--level')).toBe('0.25');
    rerender(<Fader value={2} label="Master" onChange={() => undefined} />);
    expect(screen.getByRole('slider').style.getPropertyValue('--level')).toBe('1');
  });

  it('still works from the keyboard at both ends', () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    render(<Fader value={0.5} label="Master" onChange={onChange} onCommit={onCommit} />);
    const slider = screen.getByRole('slider');
    fireEvent.keyDown(slider, { key: 'End' });
    expect(onChange).toHaveBeenLastCalledWith(1);
    fireEvent.keyDown(slider, { key: 'Home' });
    expect(onChange).toHaveBeenLastCalledWith(0);
    expect(onCommit).toHaveBeenCalledTimes(2);
  });

  it('ignores the pointer while disabled', () => {
    const onChange = vi.fn();
    render(<Fader value={0.5} label="Master" disabled onChange={onChange} />);
    const slider = layout();
    press(slider, 'pointerdown', 100, 10);
    expect(onChange).not.toHaveBeenCalled();
  });
});

const wheel = (init: WheelEventInit) =>
  new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });

describe('Fader nudging', () => {
  it('arrow keys move one step; Shift is a tenth of a step and Ctrl ten steps', () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    render(<Fader value={0.5} label="Level" onChange={onChange} onCommit={onCommit} />);
    const slider = screen.getByRole('slider');
    fireEvent.keyDown(slider, { key: 'ArrowUp' });
    expect(onChange).toHaveBeenLastCalledWith(0.51);
    fireEvent.keyDown(slider, { key: 'ArrowDown' });
    expect(onChange).toHaveBeenLastCalledWith(0.5);
    fireEvent.keyDown(slider, { key: 'ArrowRight', shiftKey: true });
    expect(onChange).toHaveBeenLastCalledWith(0.501);
    fireEvent.keyDown(slider, { key: 'ArrowUp', ctrlKey: true });
    expect(onChange).toHaveBeenLastCalledWith(0.601);
    fireEvent.keyDown(slider, { key: 'ArrowDown', ctrlKey: true });
    expect(onChange).toHaveBeenLastCalledWith(0.501);
    expect(onCommit).toHaveBeenCalledTimes(5);
  });

  it('keeps counting from the last nudge when keys arrive before a re-render', () => {
    const onChange = vi.fn();
    render(<Fader value={0.5} label="Level" onChange={onChange} />);
    const slider = screen.getByRole('slider');
    fireEvent.keyDown(slider, { key: 'ArrowUp' });
    fireEvent.keyDown(slider, { key: 'ArrowUp' });
    fireEvent.keyDown(slider, { key: 'ArrowUp' });
    expect(onChange.mock.calls.map((c) => c[0] as number)).toEqual([0.51, 0.52, 0.53]);
  });

  it('uses the step it is given', () => {
    const onChange = vi.fn();
    render(<Fader value={0.5} step={0.05} label="Level" onChange={onChange} />);
    fireEvent.keyDown(screen.getByRole('slider'), { key: 'ArrowUp' });
    expect(onChange).toHaveBeenLastCalledWith(0.55);
  });

  it('reports a fine value to assistive technology', () => {
    render(<Fader value={0.501} label="Level" onChange={() => undefined} />);
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', '50.1');
  });

  it('the wheel nudges a focused fader and does not scroll the page', () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    vi.useFakeTimers();
    try {
      render(<Fader value={0.5} label="Level" onChange={onChange} onCommit={onCommit} />);
      const slider = screen.getByRole('slider');
      act(() => slider.focus());
      const up = wheel({ deltaY: -100 });
      slider.dispatchEvent(up);
      expect(up.defaultPrevented).toBe(true);
      expect(onChange).toHaveBeenLastCalledWith(0.51);
      slider.dispatchEvent(wheel({ deltaY: 100 }));
      expect(onChange).toHaveBeenLastCalledWith(0.5);
      // Shift (browsers send it sideways) is fine, Ctrl is coarse.
      slider.dispatchEvent(wheel({ deltaX: -100, shiftKey: true }));
      expect(onChange).toHaveBeenLastCalledWith(0.501);
      slider.dispatchEvent(wheel({ deltaY: -100, ctrlKey: true }));
      expect(onChange).toHaveBeenLastCalledWith(0.601);
      // The burst ends after a short pause: one commit with the last value.
      expect(onCommit).not.toHaveBeenCalled();
      vi.advanceTimersByTime(200);
      expect(onCommit).toHaveBeenCalledTimes(1);
      expect(onCommit).toHaveBeenLastCalledWith(0.601);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the wheel to the page when the fader does not have focus', () => {
    const onChange = vi.fn();
    render(<Fader value={0.5} label="Level" onChange={onChange} />);
    const slider = screen.getByRole('slider');
    const event = wheel({ deltaY: -100 });
    slider.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
    // After it loses focus again, the page scrolls as usual.
    act(() => slider.focus());
    act(() => slider.blur());
    const later = wheel({ deltaY: -100 });
    slider.dispatchEvent(later);
    expect(later.defaultPrevented).toBe(false);
  });

  it('ignores the wheel when wheel is off or the fader is disabled', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <Fader value={0.5} label="Level" wheel={false} onChange={onChange} />,
    );
    const slider = screen.getByRole('slider');
    act(() => slider.focus());
    const event = wheel({ deltaY: -100 });
    slider.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    rerender(<Fader value={0.5} label="Level" disabled onChange={onChange} />);
    slider.dispatchEvent(wheel({ deltaY: -100 }));
    expect(onChange).not.toHaveBeenCalled();
  });
});
