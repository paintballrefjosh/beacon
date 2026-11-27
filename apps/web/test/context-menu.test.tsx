import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ContextMenu } from '../src/ui/context-menu.js';
import type { ContextMenuItem } from '../src/ui/context-menu.js';

/** The context menu component: a heading, tooltips on disabled items and one level of submenu. */

function setup() {
  const picked: string[] = [];
  const onClose = vi.fn();
  const items: ContextMenuItem[] = [
    { id: 'one', label: 'One', onSelect: () => picked.push('one') },
    {
      id: 'more',
      label: 'More',
      submenu: [
        { id: 'a', label: 'Alpha', onSelect: () => picked.push('a') },
        {
          id: 'b',
          label: 'Beta',
          disabled: true,
          title: 'Not now',
          onSelect: () => picked.push('b'),
        },
        { id: 'c', label: 'Gamma', onSelect: () => picked.push('c') },
      ],
    },
    {
      id: 'off',
      label: 'Off',
      disabled: true,
      title: 'Because',
      onSelect: () => picked.push('off'),
    },
  ];
  render(
    <ContextMenu
      x={10}
      y={10}
      label="Test menu"
      heading="3 fixtures"
      items={items}
      onClose={onClose}
    />,
  );
  return { picked, onClose };
}

describe('ContextMenu', () => {
  it('shows a heading and the reason on a disabled item', () => {
    setup();
    expect(screen.getByText('3 fixtures')).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Off' })).toHaveAttribute('title', 'Because');
    expect(screen.getByRole('menuitem', { name: 'More' })).toHaveAttribute('aria-haspopup', 'menu');
  });

  it('opens the submenu on click, runs an item and closes', async () => {
    const user = userEvent.setup();
    const { picked, onClose } = setup();
    expect(screen.queryByRole('menu', { name: 'More' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('menuitem', { name: 'More' }));
    const sub = await screen.findByRole('menu', { name: 'More' });
    expect(sub).toBeInTheDocument();
    await user.click(screen.getByRole('menuitem', { name: 'Gamma' }));
    expect(picked).toEqual(['c']);
    expect(onClose).toHaveBeenCalled();
  });

  it('opens the submenu on hover', async () => {
    const user = userEvent.setup();
    setup();
    await user.hover(screen.getByRole('menuitem', { name: 'More' }));
    expect(await screen.findByRole('menu', { name: 'More' })).toBeInTheDocument();
    await user.hover(screen.getByRole('menuitem', { name: 'One' }));
    expect(screen.queryByRole('menu', { name: 'More' })).not.toBeInTheDocument();
  });

  it('works from the keyboard: Right opens and focuses, Down skips disabled, Left and Escape step back', async () => {
    const user = userEvent.setup();
    const { picked, onClose } = setup();
    screen.getByRole('menuitem', { name: 'One' }).focus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'More' })).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(await screen.findByRole('menuitem', { name: 'Alpha' })).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    // Beta is disabled and is skipped.
    expect(screen.getByRole('menuitem', { name: 'Gamma' })).toHaveFocus();
    await user.keyboard('{ArrowLeft}');
    expect(screen.getByRole('menuitem', { name: 'More' })).toHaveFocus();
    expect(screen.queryByRole('menu', { name: 'More' })).not.toBeInTheDocument();
    await user.keyboard('{ArrowRight}{ArrowDown}{Enter}');
    expect(picked).toEqual(['c']);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Escape closes only the submenu first, then the menu', async () => {
    const user = userEvent.setup();
    const { onClose } = setup();
    screen.getByRole('menuitem', { name: 'More' }).focus();
    await user.keyboard('{ArrowRight}');
    await screen.findByRole('menu', { name: 'More' });
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu', { name: 'More' })).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does nothing for a disabled item or a disabled submenu entry', async () => {
    const user = userEvent.setup();
    const { picked, onClose } = setup();
    await user.click(screen.getByRole('menuitem', { name: 'Off' }));
    await user.click(screen.getByRole('menuitem', { name: 'More' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Beta' }));
    expect(picked).toEqual([]);
    expect(onClose).not.toHaveBeenCalled();
  });
});
