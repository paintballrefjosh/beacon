import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The Fixture Controls cards (Intensity, Color, Position, Beam) must not change size or shape when
 * a value is set. jsdom has no layout, so this reads the stylesheet: the highlight may only change
 * the border's color, and the header keeps one height with and without its badge and Release
 * button. The real bounding boxes are measured in e2e/zz-ui-fixes-12.spec.ts.
 */
const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../src/panels/programmer.module.css'),
  'utf8',
);

/** The declarations of the (one) rule whose selector is exactly `selector`. */
function declarations(selector: string): Record<string, string> {
  const escaped = selector.replace(/[.[\]'=>()*]/g, '\\$&');
  const match = new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, 'm').exec(css);
  if (!match) throw new Error(`no rule for ${selector}`);
  const out: Record<string, string> = {};
  for (const line of (match[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '').split(';')) {
    const at = line.indexOf(':');
    if (at > 0) out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

describe('Fixture Controls cards', () => {
  it('always have a border, of the same width, in the normal grey', () => {
    const card = declarations('.section');
    expect(card['border']).toBe('2px solid var(--border-strong)');
  });

  it('the highlight only changes the border color', () => {
    expect(declarations('.sectionActive')).toEqual({ 'border-color': 'var(--accent)' });
  });

  it('keep the header height with and without the badge and the Release button', () => {
    expect(declarations('.sectionHead')['min-height']).toBe('var(--control-h)');
    expect(declarations('.attributeHead')['min-height']).toBe('var(--control-h)');
    // The badge and the button never leave the card: only a card too narrow for the title, the
    // badge and the button together (a very narrow panel) lets them wrap onto a second line.
    expect(declarations('.sectionHead')['flex-wrap']).toBe('wrap');
    expect(declarations('.sectionHead > *')['flex']).toBe('none');
  });

  it('a held attribute only recolors its edge, the edge is always 3 px', () => {
    expect(declarations('.attribute')['border-left']).toBe('3px solid transparent');
    expect(declarations(".attribute[data-active='true']")).toEqual({
      'border-left-color': 'var(--accent)',
    });
  });
});
