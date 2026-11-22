import { fireEvent, render, screen } from '@testing-library/react';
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
