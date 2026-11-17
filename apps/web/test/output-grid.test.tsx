import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DMX_CHANNELS, dmxFillPercent, formatDmxValue } from '../src/lib/dmx.js';
import { OutputGrid } from '../src/panels/output-grid.js';

function frame(values: Record<number, number>): Uint8Array {
  const data = new Uint8Array(DMX_CHANNELS);
  for (const [channel, value] of Object.entries(values)) data[Number(channel) - 1] = value;
  return data;
}

describe('OutputGrid', () => {
  it('renders all 512 channels with their values', () => {
    render(<OutputGrid values={frame({ 1: 255, 10: 128 })} mode="raw" label="Universe 1" />);
    const grid = screen.getByRole('list', { name: 'Universe 1' });
    const cells = within(grid).getAllByRole('listitem');
    expect(cells).toHaveLength(512);
    expect(cells[0]).toHaveAttribute('aria-label', 'Channel 1: 255');
    expect(cells[0]).toHaveTextContent('255');
    expect(cells[9]).toHaveAttribute('data-value', '128');
    expect(cells[511]).toHaveAttribute('data-channel', '512');
  });

  it('highlights non-zero channels only', () => {
    render(<OutputGrid values={frame({ 3: 1, 4: 200 })} mode="raw" label="U" />);
    const cells = screen.getAllByRole('listitem');
    const lit = cells.filter((cell) => cell.className.includes('lit'));
    expect(lit.map((cell) => cell.getAttribute('data-channel'))).toEqual(['3', '4']);
  });

  it('shows percentages in percent mode', () => {
    render(<OutputGrid values={frame({ 1: 255, 2: 128, 3: 0 })} mode="percent" label="U" />);
    const cells = screen.getAllByRole('listitem');
    expect(cells[0]).toHaveTextContent('100%');
    expect(cells[1]).toHaveTextContent('50%');
    expect(cells[2]).toHaveTextContent('0%');
  });

  it('updates only the cells whose value changed when a new frame arrives', () => {
    const { rerender } = render(<OutputGrid values={frame({ 1: 10 })} mode="raw" label="U" />);
    const before = screen.getAllByRole('listitem');
    rerender(<OutputGrid values={frame({ 1: 10, 2: 99 })} mode="raw" label="U" />);
    const after = screen.getAllByRole('listitem');
    // Same DOM nodes are reused (keyed cells); only channel 2 changed.
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toHaveAttribute('data-value', '99');
  });

  it('treats a short frame as zeros', () => {
    render(<OutputGrid values={new Uint8Array(4)} mode="raw" label="U" />);
    expect(screen.getAllByRole('listitem')).toHaveLength(512);
  });
});

describe('dmx helpers', () => {
  it('formats values', () => {
    expect(formatDmxValue(255, 'raw')).toBe('255');
    expect(formatDmxValue(255, 'percent')).toBe('100%');
    expect(formatDmxValue(1, 'percent')).toBe('0%');
  });

  it('keeps tiny levels visible but zero empty', () => {
    expect(dmxFillPercent(0)).toBe(0);
    expect(dmxFillPercent(1)).toBeGreaterThanOrEqual(6);
    expect(dmxFillPercent(255)).toBe(100);
  });
});
