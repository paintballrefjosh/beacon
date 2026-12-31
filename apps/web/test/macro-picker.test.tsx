import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import '../src/i18n/index.js';
import { MacroPicker } from '../src/panels/macro-picker.js';

const IMAGE = 'data:image/png;base64,iVBORw0KGgo=';
const slide = (id: string, name: string, group?: string) => ({
  app: 'Slides',
  id,
  name,
  ...(group ? { group } : {}),
});

function setup(macros: Parameters<typeof MacroPicker>[0]['macros']) {
  const onPick = vi.fn();
  const view = render(<MacroPicker macros={macros} onPick={onPick} />);
  return {
    onPick,
    view,
    user: userEvent.setup(),
    search: screen.getByRole('searchbox', { name: 'Add a macro' }),
    names: () =>
      within(screen.getByRole('group', { name: 'Macros to add' }))
        .queryAllByRole('button')
        .map((button) => button.textContent),
  };
}

describe('macro picker', () => {
  it('lists macros under their app and group, in the order of the app', () => {
    const { names } = setup([
      slide('next', 'Next'),
      slide('b1', 'Verse 1', 'Be Thou'),
      slide('a1', 'Chorus', 'Amazing Grace'),
      slide('b2', 'Verse 2', 'Be Thou'),
      { ...slide('x', 'Start'), app: 'Video' },
    ]);
    expect(screen.getAllByRole('heading').map((h) => h.textContent)).toEqual([
      'Slides',
      'Slides · Be Thou',
      'Slides · Amazing Grace',
      'Video',
    ]);
    expect(names()).toEqual(['Next', 'Verse 1', 'Verse 2', 'Chorus', 'Start']);
  });

  it('finds every word anywhere, and Enter takes the first one that can be used', async () => {
    const { user, search, names, onPick } = setup([
      { ...slide('old', 'Verse 1', 'Grace Old'), available: false },
      { ...slide('a1', 'Verse 1', 'Amazing Grace'), description: 'How sweet the sound' },
      slide('a2', 'Verse 2', 'Amazing Grace'),
    ]);
    await user.type(search, '{Enter}');
    expect(onPick).not.toHaveBeenCalled(); // nothing was asked for
    await user.type(search, 'SWEET grace');
    expect(names()).toEqual(['Verse 1How sweet the sound']);
    await user.clear(search);
    await user.type(search, 'verse grace{Enter}');
    expect(onPick).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'a1' }));
    await user.type(search, ' nothing');
    expect(screen.getByText('No macro matches.')).toBeInTheDocument();
  });

  it('keeps Enter from the dialog around it, where it means OK', async () => {
    const onEnter = vi.fn();
    const onPick = vi.fn();
    render(
      <div
        onKeyDown={(event) => {
          if (event.key === 'Enter') onEnter();
        }}
      >
        <MacroPicker macros={[slide('a', 'Verse 1')]} onPick={onPick} />
      </div>,
    );
    await userEvent.type(screen.getByRole('searchbox'), '{Enter}verse{Enter}');
    expect(onPick).toHaveBeenCalledOnce();
    expect(onEnter).not.toHaveBeenCalled();
  });

  it('shows a picture, and does not add what the app cannot run now', async () => {
    const { user, view, onPick } = setup([
      { ...slide('v', 'Verse 1'), image: IMAGE },
      { ...slide('old', 'Old song'), available: false },
    ]);
    expect(view.container.querySelector('img')).toHaveAttribute('src', IMAGE);
    const old = screen.getByRole('button', { name: /^Old song/ });
    expect(old).toHaveTextContent('Not available now');
    expect(old).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Verse 1' }));
    expect(onPick).toHaveBeenCalledOnce();
  });

  it('shows the first 200 and says how many more there are', () => {
    const { names } = setup(Array.from({ length: 203 }, (_, n) => slide(`${n}`, `Slide ${n}`)));
    expect(names()).toHaveLength(200);
    expect(screen.getByText('3 more. Search to find them.')).toBeInTheDocument();
  });
});
