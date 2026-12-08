import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ZOOM_STEPS,
  initUiZoom,
  resetUiZoom,
  setUiZoom,
  stepZoom,
  toZoomed,
  zoomOf,
} from '../src/state/ui-zoom.js';
import { TopBar } from '../src/workspace/top-bar.js';
import type { TopBarProps } from '../src/workspace/top-bar.js';
import { FakeProgram, renderProgram } from './program-helpers.js';

const noop = () => undefined;
const topBarProps: TopBarProps = {
  theme: 'dark',
  onThemeChange: noop,
  onAddPanel: noop,
  layoutNames: [],
  onSaveLayoutAs: noop,
  onSwitchLayout: noop,
  onDeleteLayout: noop,
  onResetLayout: noop,
  onEnablePlacement: null,
  onOpenShortcuts: noop,
};

afterEach(() => {
  setUiZoom(1);
  localStorage.clear();
  resetUiZoom();
});

describe('interface zoom', () => {
  it('steps through the fixed levels and stops at both ends', () => {
    expect(stepZoom(1, 1)).toBe(1.1);
    expect(stepZoom(1, -1)).toBe(0.9);
    expect(stepZoom(ZOOM_STEPS[0], -1)).toBe(ZOOM_STEPS[0]);
    expect(stepZoom(2, 1)).toBe(2);
    // A level that is not a step starts from 100 %.
    expect(stepZoom(1.33, 1)).toBe(1.1);
  });

  it('sets CSS zoom and --ui-zoom on the page, remembers it, and clears both at 100 %', () => {
    setUiZoom(1.25);
    const root = document.documentElement;
    expect(root.style.getPropertyValue('zoom')).toBe('1.25');
    expect(root.style.getPropertyValue('--ui-zoom')).toBe('1.25');
    expect(zoomOf()).toBe(1.25);
    // On-screen pixels become pixels under the zoom.
    expect(toZoomed(250)).toBe(200);
    expect(localStorage.getItem('beacon.uiZoom')).toBe('1.25');

    resetUiZoom();
    root.style.removeProperty('zoom');
    initUiZoom();
    expect(root.style.getPropertyValue('zoom')).toBe('1.25');

    setUiZoom(1);
    expect(root.style.getPropertyValue('zoom')).toBe('');
    expect(root.style.getPropertyValue('--ui-zoom')).toBe('');
    expect(localStorage.getItem('beacon.uiZoom')).toBeNull();
    expect(toZoomed(250)).toBe(250);
  });

  it('ignores a stored value that is not a level', () => {
    localStorage.setItem('beacon.uiZoom', '7');
    resetUiZoom();
    initUiZoom();
    expect(zoomOf()).toBe(1);
  });

  it('is − 100 % + in the top bar; the percentage goes back to 100 %', async () => {
    const user = userEvent.setup();
    renderProgram(<TopBar {...topBarProps} />, { program: new FakeProgram() });
    const group = await screen.findByRole('group', { name: 'Interface zoom' });
    expect(group).toHaveTextContent('100%');

    await user.click(screen.getByRole('button', { name: 'Zoom in' }));
    await user.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(screen.getByTestId('zoom-level')).toHaveTextContent('125%');
    expect(document.documentElement.style.getPropertyValue('zoom')).toBe('1.25');

    await user.click(screen.getByRole('button', { name: /Interface zoom 125%/ }));
    expect(screen.getByTestId('zoom-level')).toHaveTextContent('100%');
    expect(document.documentElement.style.getPropertyValue('zoom')).toBe('');

    for (let i = 0; i < 5; i += 1) {
      await user.click(screen.getByRole('button', { name: 'Zoom out' }));
    }
    expect(screen.getByTestId('zoom-level')).toHaveTextContent('50%');
    expect(screen.getByRole('button', { name: 'Zoom out' })).toBeDisabled();
  });
});
