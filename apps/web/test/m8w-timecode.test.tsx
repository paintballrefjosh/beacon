import type { TimecodeSourceStatus } from '@beacon/core';
import { BUILT_IN_TEMPLATES } from '@beacon/surfaces';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { cuelistTabsPanel as cueSheetPanel } from '../src/panels/cuelist-tabs.js';
import { cuelistTabsPanel as cuelistsPanel } from '../src/panels/cuelist-tabs.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { playbackPanel } from '../src/panels/playback.js';
import { servicePanel } from '../src/panels/service.js';
import { SurfaceDialog } from '../src/panels/surfaces-dialogs.js';
import { timecodePanel } from '../src/panels/timecode.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { DEFAULT_PORTS, makeSurface } from './m7-helpers.js';
import { FakeM8, INTERNAL_SOURCE, renderM8 } from './m8w-helpers.js';
import { pickCuelistOption } from './cuelist-tabs-helpers.js';
import { makeCue, makeCuelist } from './program-helpers.js';

const Cuelists = cuelistsPanel.component;
const CueSheet = cueSheetPanel.component;
const Playback = playbackPanel.component;
const Service = servicePanel.component;
const TimecodePanel = timecodePanel.component;
const props = {} as PanelProps;

const mtc: TimecodeSourceStatus = {
  id: 'surface-1',
  kind: 'mtc',
  name: 'Show computer',
  running: true,
  timecode: '01:00:02:10',
  frames: 108000 + 70,
  rate: 30,
  direction: 'forward',
  lastAt: '2026-11-20T10:00:00.000Z',
};

function runningInternal(over: Partial<TimecodeSourceStatus> = {}): TimecodeSourceStatus {
  return {
    ...INTERNAL_SOURCE,
    running: true,
    timecode: '00:00:12:05',
    frames: 12 * 30 + 5,
    rate: 30,
    direction: 'forward',
    lastAt: '2026-11-20T10:00:00.000Z',
    ...over,
  };
}

beforeEach(() => cueFocus.clear());

describe('Cuelist timecode settings', () => {
  function setup(timecode?: Parameters<typeof makeCuelist>[3]) {
    const fake = new FakeM8();
    fake.timecode = [{ ...INTERNAL_SOURCE }, mtc];
    const list = makeCuelist(1, 'Worship', (id) => [makeCue(id, '1')], timecode ?? {});
    fake.program.cuelists = [list];
    return { fake, list };
  }

  it('saves timecode with source, rate, offset as a timecode and follow mode', async () => {
    const user = userEvent.setup();
    const { fake, list } = setup();
    renderM8(<Cuelists {...props} />, { fake, role: 'programmer' });
    await pickCuelistOption(user, 'Worship', 'Timecode…');
    const dialog = await screen.findByRole('dialog', { name: 'Timecode of Worship' });

    // Both sources are offered, the built-in generator first.
    const source = within(dialog).getByLabelText('Source');
    await waitFor(() =>
      expect(
        within(source)
          .getAllByRole('option')
          .map((o) => o.textContent),
      ).toEqual(['Internal generator', 'Show computer · Running']),
    );
    expect(source).toHaveValue('internal');
    expect(within(dialog).getByRole('checkbox', { name: 'Follow timecode' })).toBeChecked();

    await user.selectOptions(within(dialog).getByLabelText('Frame rate of the cue times'), '25');
    await user.type(within(dialog).getByLabelText('Offset'), '-01:00:00:00');
    await user.click(within(dialog).getByRole('radio', { name: /Trigger only/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fake.callsOf('cuelist.update')).toHaveLength(1));
    expect(fake.callsOf('cuelist.update')[0]?.input).toEqual({
      cuelistId: list.id,
      timecode: {
        enabled: true,
        source: 'internal',
        followMode: 'trigger',
        rate: 25,
        offsetFrames: -90000,
      },
    });
  });

  it('accepts the offset as plain frames and follows an MTC device with chase', async () => {
    const user = userEvent.setup();
    const { fake, list } = setup();
    renderM8(<Cuelists {...props} />, { fake, role: 'programmer' });
    await pickCuelistOption(user, 'Worship', 'Timecode…');
    const dialog = await screen.findByRole('dialog');
    await waitFor(() =>
      expect(within(dialog).getByRole('option', { name: /Show computer/ })).toBeInTheDocument(),
    );
    await user.selectOptions(within(dialog).getByLabelText('Source'), 'surface-1');
    await user.type(within(dialog).getByLabelText('Offset'), '-108000');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fake.callsOf('cuelist.update')).toHaveLength(1));
    expect(fake.callsOf('cuelist.update')[0]?.input).toEqual({
      cuelistId: list.id,
      timecode: { enabled: true, source: 'surface-1', followMode: 'chase', offsetFrames: -108000 },
    });
  });

  it('previews the cue time with the offset and blocks an invalid offset', async () => {
    const user = userEvent.setup();
    const { fake } = setup();
    fake.timecode = [{ ...INTERNAL_SOURCE }, mtc];
    renderM8(<Cuelists {...props} />, { fake, role: 'programmer' });
    await pickCuelistOption(user, 'Worship', 'Timecode…');
    const dialog = await screen.findByRole('dialog');
    await waitFor(() =>
      expect(within(dialog).getByRole('option', { name: /Show computer/ })).toBeInTheDocument(),
    );
    await user.selectOptions(within(dialog).getByLabelText('Source'), 'surface-1');
    const preview = within(dialog).getByTestId('timecode-offset-preview');
    expect(preview).toHaveTextContent('01:00:02:10');
    await user.type(within(dialog).getByLabelText('Offset'), '-01:00:00:00');
    expect(preview).toHaveTextContent('00:00:02:10');

    await user.clear(within(dialog).getByLabelText('Offset'));
    await user.type(within(dialog).getByLabelText('Offset'), 'soon');
    expect(within(dialog).getByText(/Type a timecode like -01:00:00:00/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('edits existing settings, shows the badge and removes them with null', async () => {
    const user = userEvent.setup();
    const { fake, list } = setup({
      timecode: { enabled: true, source: 'internal', followMode: 'trigger', offsetFrames: -30 },
    });
    renderM8(<Cuelists {...props} />, { fake, role: 'programmer' });
    expect(await screen.findByTestId('timecode-badge')).toHaveTextContent('TC');
    await pickCuelistOption(user, 'Worship', 'Timecode…');
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('Offset')).toHaveValue('-00:00:01:00');
    expect(within(dialog).getByRole('radio', { name: /Trigger only/ })).toBeChecked();
    await user.click(within(dialog).getByRole('button', { name: 'Remove timecode' }));
    await waitFor(() => expect(fake.callsOf('cuelist.update')).toHaveLength(1));
    expect(fake.callsOf('cuelist.update')[0]?.input).toEqual({
      cuelistId: list.id,
      timecode: null,
    });
  });

  it('explains chase and trigger only', async () => {
    const user = userEvent.setup();
    const { fake } = setup();
    renderM8(<Cuelists {...props} />, { fake, role: 'programmer' });
    await pickCuelistOption(user, 'Worship', 'Timecode…');
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/last cue at or before the timecode/)).toBeInTheDocument();
    expect(within(dialog).getByText(/never cause a surprise change/)).toBeInTheDocument();
  });

  it('offers Operators no timecode settings in the tab menu', async () => {
    const { fake } = setup();
    renderM8(<Cuelists {...props} />, { fake, role: 'operator' });
    await screen.findByRole('tab', { name: 'Worship' });
    // The menu is there (Release, Close tab) but without the editing items.
    await userEvent.setup().click(screen.getByRole('button', { name: /Options for cuelist/ }));
    expect(await screen.findByRole('menuitem', { name: 'Close tab' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Timecode…' })).toBeNull();
  });
});

describe('Timecode triggers in the Cue Sheet', () => {
  function setup(settings?: { rate?: 24 | 25 | 29.97 | 30; enabled?: boolean }) {
    const fake = new FakeM8();
    fake.timecode = [runningInternal()];
    const list = makeCuelist(
      1,
      'Show',
      (id) => [
        makeCue(id, '1', { name: 'Intro' }),
        makeCue(id, '2', { name: 'Chorus', trigger: { kind: 'timecode', frame: '00:00:30:00' } }),
      ],
      settings
        ? {
            timecode: {
              enabled: settings.enabled ?? true,
              source: 'internal',
              followMode: 'chase',
              ...(settings.rate ? { rate: settings.rate } : {}),
            },
          }
        : {},
    );
    fake.program.cuelists = [list];
    cueFocus.focusCuelist(list.id);
    return { fake, list };
  }

  const rowOf = async (number: string) =>
    (await screen.findAllByRole('row')).find(
      (r) => r.getAttribute('data-number') === number,
    ) as HTMLElement;

  it('adds a timecode column that shows the time of timecode cues', async () => {
    const { fake } = setup({ rate: 30 });
    renderM8(<CueSheet {...props} />, { fake });
    expect(await screen.findByRole('columnheader', { name: 'Timecode' })).toBeInTheDocument();
    const chorus = await rowOf('2');
    expect(
      within(chorus).getByRole('button', { name: /Timecode of cue 2: 00:00:30:00/ }),
    ).toHaveTextContent('00:00:30:00');
    expect(within(chorus).getByRole('combobox', { name: 'Trigger of cue 2' })).toHaveValue(
      'timecode',
    );
    const intro = await rowOf('1');
    expect(within(intro).getByRole('combobox', { name: 'Trigger of cue 1' })).toHaveValue('go');
  });

  it('has no timecode column when nothing uses timecode', async () => {
    const fake = new FakeM8();
    const list = makeCuelist(1, 'Plain', (id) => [makeCue(id, '1')]);
    fake.program.cuelists = [list];
    cueFocus.focusCuelist(list.id);
    renderM8(<CueSheet {...props} />, { fake });
    await rowOf('1');
    expect(screen.queryByRole('columnheader', { name: 'Timecode' })).toBeNull();
  });

  it('sets a timecode trigger with a masked input and saves the frame', async () => {
    const user = userEvent.setup();
    const { fake, list } = setup({ rate: 30 });
    renderM8(<CueSheet {...props} />, { fake });
    const intro = await rowOf('1');
    await user.selectOptions(
      within(intro).getByRole('combobox', { name: 'Trigger of cue 1' }),
      'timecode',
    );
    const dialog = await screen.findByRole('dialog', { name: 'Timecode trigger of cue 1' });
    const input = within(dialog).getByLabelText('Time (HH:MM:SS:FF)');
    await user.type(input, '00010005');
    expect(input).toHaveValue('00:01:00:05');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fake.callsOf('cue.setTiming')).toHaveLength(1));
    expect(fake.callsOf('cue.setTiming')[0]?.input).toEqual({
      cueId: list.cues[0]?.id,
      trigger: { kind: 'timecode', frame: '00:01:00:05' },
    });
  });

  it('validates the frame for the cuelist rate', async () => {
    const user = userEvent.setup();
    const { fake } = setup({ rate: 25 });
    renderM8(<CueSheet {...props} />, { fake });
    const intro = await rowOf('1');
    await user.selectOptions(
      within(intro).getByRole('combobox', { name: 'Trigger of cue 1' }),
      'timecode',
    );
    const dialog = await screen.findByRole('dialog');
    const input = within(dialog).getByLabelText('Time (HH:MM:SS:FF)');
    const save = within(dialog).getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();

    await user.type(input, '00000026'); // frame 26 does not exist at 25 fps
    expect(
      within(dialog).getByText('Frames must be 0 to 24 at this frame rate.'),
    ).toBeInTheDocument();
    expect(save).toBeDisabled();
    await user.clear(input);
    await user.type(input, '00000024');
    expect(save).toBeEnabled();
    // Drop-frame does not apply at 25 fps, even when typed.
    await user.clear(input);
    await user.type(input, '00:00:01;10');
    expect(input).toHaveValue('00:00:01:10');
  });

  it('knows drop-frame at 29.97: the separator and the frames that do not exist', async () => {
    const user = userEvent.setup();
    const { fake, list } = setup({ rate: 29.97 });
    renderM8(<CueSheet {...props} />, { fake });
    const intro = await rowOf('1');
    await user.selectOptions(
      within(intro).getByRole('combobox', { name: 'Trigger of cue 1' }),
      'timecode',
    );
    const dialog = await screen.findByRole('dialog');
    const input = within(dialog).getByLabelText('Time (HH:MM:SS:FF)');
    expect(input).toHaveAttribute('placeholder', '00:00:00;00');
    await user.type(input, '00010000');
    expect(input).toHaveValue('00:01:00;00');
    expect(within(dialog).getByText(/does not exist in drop-frame/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled();
    await user.clear(input);
    await user.type(input, '00010002');
    expect(input).toHaveValue('00:01:00;02');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fake.callsOf('cue.setTiming')).toHaveLength(1));
    expect(fake.callsOf('cue.setTiming')[0]?.input).toEqual({
      cueId: list.cues[0]?.id,
      trigger: { kind: 'timecode', frame: '00:01:00;02' },
    });
  });

  it('types ; for drop-frame when the cuelist has no rate of its own', async () => {
    const user = userEvent.setup();
    const { fake } = setup({});
    fake.program.cuelists[0]!.timecode = { enabled: true, source: 'internal', followMode: 'chase' };
    fake.timecode = [{ ...INTERNAL_SOURCE }];
    renderM8(<CueSheet {...props} />, { fake });
    const intro = await rowOf('1');
    await user.selectOptions(
      within(intro).getByRole('combobox', { name: 'Trigger of cue 1' }),
      'timecode',
    );
    const dialog = await screen.findByRole('dialog');
    const input = within(dialog).getByLabelText('Time (HH:MM:SS:FF)');
    await user.type(input, '00:10:00;05');
    expect(input).toHaveValue('00:10:00;05');
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('captures the current timecode of the source, in the cuelist time', async () => {
    const user = userEvent.setup();
    const { fake } = setup({ rate: 30 });
    fake.program.cuelists[0]!.timecode = {
      enabled: true,
      source: 'surface-1',
      followMode: 'chase',
      rate: 30,
      offsetFrames: -108000,
    };
    fake.timecode = [{ ...INTERNAL_SOURCE }, mtc];
    renderM8(<CueSheet {...props} />, { fake });
    const intro = await rowOf('1');
    await user.selectOptions(
      within(intro).getByRole('combobox', { name: 'Trigger of cue 1' }),
      'timecode',
    );
    const dialog = await screen.findByRole('dialog');
    const use = within(dialog).getByRole('button', { name: 'Use current timecode' });
    await waitFor(() => expect(use).toBeEnabled());
    await user.click(use);
    // The MTC clock reads 01:00:02:10; with the -01:00:00:00 offset the cue time is 00:00:02:10.
    expect(within(dialog).getByLabelText('Time (HH:MM:SS:FF)')).toHaveValue('00:00:02:10');
  });

  it('disables "use current" while the source has no position and warns when timecode is off', async () => {
    const user = userEvent.setup();
    const { fake } = setup({ rate: 30, enabled: false });
    fake.timecode = [{ ...INTERNAL_SOURCE }];
    renderM8(<CueSheet {...props} />, { fake });
    const intro = await rowOf('1');
    await user.selectOptions(
      within(intro).getByRole('combobox', { name: 'Trigger of cue 1' }),
      'timecode',
    );
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Use current timecode' })).toBeDisabled();
    expect(within(dialog).getByText(/Timecode is off for this cuelist/)).toBeInTheDocument();
  });

  it('edits the time of a timecode cue from its chip and can switch back to Go', async () => {
    const user = userEvent.setup();
    const { fake, list } = setup({ rate: 30 });
    renderM8(<CueSheet {...props} />, { fake });
    const chorus = await rowOf('2');
    await user.click(within(chorus).getByRole('button', { name: /Timecode of cue 2/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('Time (HH:MM:SS:FF)')).toHaveValue('00:00:30:00');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    await user.selectOptions(
      within(chorus).getByRole('combobox', { name: 'Trigger of cue 2' }),
      'go',
    );
    await waitFor(() => expect(fake.callsOf('cue.setTiming')).toHaveLength(1));
    expect(fake.callsOf('cue.setTiming')[0]?.input).toEqual({
      cueId: list.cues[1]?.id,
      trigger: { kind: 'go' },
    });
  });
});

describe('Timecode readouts', () => {
  const settings = { enabled: true, source: 'internal', followMode: 'chase' as const };

  it('shows the running timecode of a cuelist in the Playback panel and follows events', async () => {
    const fake = new FakeM8();
    fake.timecode = [runningInternal()];
    fake.program.cuelists = [
      makeCuelist(1, 'Show', (id) => [makeCue(id, '1')], { timecode: settings }),
      makeCuelist(2, 'Plain'),
    ];
    const view = renderM8(<Playback {...props} />, { fake });
    const strips = await screen.findByRole('list', { name: 'Cuelist faders' });
    const show = strips.querySelector('[data-cuelist="1"]') as HTMLElement;
    const value = await within(show).findByTestId('timecode-value');
    expect(value).toHaveTextContent('00:00:12:05');
    expect(show).toHaveTextContent('Internal generator');
    expect(show).toHaveTextContent('Running');
    // A cuelist without timecode has no readout.
    expect(
      within(strips.querySelector('[data-cuelist="2"]') as HTMLElement).queryByTestId(
        'timecode-readout',
      ),
    ).toBeNull();

    await waitFor(() => expect(view.socket.handlers.get('timecode')?.size ?? 0).toBeGreaterThan(0));
    act(() =>
      view.socket.emit(
        'timecode',
        runningInternal({ timecode: '00:00:12:20', frames: 12 * 30 + 20 }),
      ),
    );
    await waitFor(() => expect(value).toHaveTextContent('00:00:12:20'));
    act(() =>
      view.socket.emit(
        'timecode',
        runningInternal({ running: false, timecode: '00:00:13:00', frames: 13 * 30 }),
      ),
    );
    await waitFor(() => expect(show).toHaveTextContent('Stopped'));
    expect(value).toHaveTextContent('00:00:13:00');
  });

  it('shows the cuelist time (offset applied) with the source position beside it', async () => {
    const fake = new FakeM8();
    fake.timecode = [mtc];
    fake.program.cuelists = [
      makeCuelist(1, 'Show', (id) => [makeCue(id, '1')], {
        timecode: {
          enabled: true,
          source: 'surface-1',
          followMode: 'trigger',
          offsetFrames: -108000,
        },
      }),
    ];
    renderM8(<Playback {...props} />, { fake });
    const value = await screen.findByTestId('timecode-value');
    await waitFor(() => expect(value).toHaveTextContent('00:00:02:10'));
    expect(screen.getByText('Source 01:00:02:10')).toBeInTheDocument();
    expect(screen.getByText('Show computer')).toBeInTheDocument();
  });

  it('says so when the source is gone or sends nothing', async () => {
    const fake = new FakeM8();
    fake.timecode = [{ ...INTERNAL_SOURCE }];
    fake.program.cuelists = [
      makeCuelist(1, 'Gone', () => [], { timecode: { ...settings, source: 'surface-9' } }),
      makeCuelist(2, 'Quiet', () => [], { timecode: settings }),
    ];
    renderM8(<Playback {...props} />, { fake });
    await waitFor(() =>
      expect(screen.getAllByTestId('timecode-readout')[1]).toHaveTextContent('No signal'),
    );
    const readouts = screen.getAllByTestId('timecode-readout');
    expect(readouts).toHaveLength(2);
    expect(readouts[0]).toHaveTextContent('Source not found');
    expect(within(readouts[1] as HTMLElement).getByTestId('timecode-value')).toHaveTextContent(
      '--:--:--:--',
    );
  });

  it('shows a big readout in the Service panel for the service cuelist', async () => {
    const fake = new FakeM8();
    fake.timecode = [runningInternal()];
    fake.program.cuelists = [
      makeCuelist(1, 'Sunday', (id) => [makeCue(id, '1')], { timecode: settings }),
    ];
    renderM8(<Service {...props} />, { fake, role: 'operator' });
    const readout = await screen.findByTestId('timecode-readout');
    expect(readout).toHaveAttribute('data-size', 'large');
    await waitFor(() =>
      expect(within(readout).getByTestId('timecode-value')).toHaveTextContent('00:00:12:05'),
    );
  });
});

describe('Timecode panel', () => {
  it('lists the sources with their position and says how to add an MTC device', async () => {
    const fake = new FakeM8();
    fake.timecode = [{ ...INTERNAL_SOURCE }];
    renderM8(<TimecodePanel {...props} />, { fake });
    const item = await screen.findByRole('listitem');
    expect(item).toHaveTextContent('Internal generator');
    expect(item).toHaveTextContent('Built-in generator');
    expect(screen.getByText(/turn on "Receive MIDI timecode \(MTC\)"/)).toBeInTheDocument();
  });

  it('runs the internal generator: start from a position at a rate, stop, go to, reset', async () => {
    const user = userEvent.setup();
    const fake = new FakeM8();
    renderM8(<TimecodePanel {...props} />, { fake, role: 'programmer' });
    const transport = await screen.findByRole('group', { name: 'Internal generator controls' });

    // Start from nothing: only the rate.
    await user.click(within(transport).getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(fake.callsOf('timecode.internal.start')).toHaveLength(1));
    expect(fake.callsOf('timecode.internal.start')[0]?.input).toEqual({ rate: 30 });
    await waitFor(() =>
      expect(within(transport).getByRole('button', { name: 'Stop' })).toBeEnabled(),
    );

    await user.click(within(transport).getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(fake.callsOf('timecode.internal.stop')).toHaveLength(1));
    await waitFor(() =>
      expect(within(transport).getByRole('button', { name: 'Start' })).toBeEnabled(),
    );

    // Go to a position (masked), then reset.
    const position = within(transport).getByLabelText('Position');
    await user.type(position, '00013000');
    expect(position).toHaveValue('00:01:30:00');
    await user.click(within(transport).getByRole('button', { name: 'Go to' }));
    await waitFor(() => expect(fake.callsOf('timecode.internal.locate')).toHaveLength(1));
    expect(fake.callsOf('timecode.internal.locate')[0]?.input).toEqual({ frame: '00:01:30:00' });
    await user.click(within(transport).getByRole('button', { name: 'Reset to zero' }));
    await waitFor(() => expect(fake.callsOf('timecode.internal.locate')).toHaveLength(2));
    expect(fake.callsOf('timecode.internal.locate')[1]?.input).toEqual({ frame: '00:00:00:00' });
  });

  it('starts from the typed position at the chosen rate and validates it for that rate', async () => {
    const user = userEvent.setup();
    const fake = new FakeM8();
    renderM8(<TimecodePanel {...props} />, { fake, role: 'programmer' });
    const transport = await screen.findByRole('group', { name: 'Internal generator controls' });
    await user.selectOptions(within(transport).getByLabelText('Frame rate'), '29.97');
    const position = within(transport).getByLabelText('Position');
    await user.type(position, '00010000');
    expect(position).toHaveValue('00:01:00;00');
    expect(within(transport).getByText(/does not exist in drop-frame/)).toBeInTheDocument();
    expect(within(transport).getByRole('button', { name: 'Start' })).toBeDisabled();
    await user.clear(position);
    await user.type(position, '00010002');
    await user.click(within(transport).getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(fake.callsOf('timecode.internal.start')).toHaveLength(1));
    expect(fake.callsOf('timecode.internal.start')[0]?.input).toEqual({
      rate: 29.97,
      frame: '00:01:00;02',
    });
  });

  it('shows a running position from events', async () => {
    const fake = new FakeM8();
    fake.timecode = [runningInternal()];
    const view = renderM8(<TimecodePanel {...props} />, { fake, role: 'operator' });
    expect(await screen.findByTestId('timecode-value')).toHaveTextContent('00:00:12:05');
    await waitFor(() => expect(view.socket.handlers.get('timecode')?.size ?? 0).toBeGreaterThan(0));
    act(() =>
      view.socket.emit('timecode', runningInternal({ timecode: '00:00:40:00', frames: 1200 })),
    );
    await waitFor(() =>
      expect(screen.getByTestId('timecode-value')).toHaveTextContent('00:00:40:00'),
    );
  });

  it('lists an MTC device that appears', async () => {
    const fake = new FakeM8();
    const view = renderM8(<TimecodePanel {...props} />, { fake });
    await screen.findByRole('listitem');
    await waitFor(() => expect(view.socket.handlers.get('timecode')?.size ?? 0).toBeGreaterThan(0));
    act(() => view.socket.emit('timecode', mtc));
    expect(await screen.findByText('Show computer')).toBeInTheDocument();
    expect(screen.getByText('MIDI timecode (MTC)')).toBeInTheDocument();
  });
});

describe('Surfaces: MTC input', () => {
  const noop = () => undefined;
  const templates = BUILT_IN_TEMPLATES;

  it('turns "Receive MIDI timecode" on for an existing MIDI surface', async () => {
    const user = userEvent.setup();
    const fake = new FakeM8();
    const surface = makeSurface({ name: 'Show computer' });
    fake.surfaces = [surface];
    renderM8(
      <SurfaceDialog
        open
        onClose={noop}
        ports={DEFAULT_PORTS}
        templates={templates}
        surface={surface}
        onSaved={noop}
      />,
      { fake },
    );
    const toggle = await screen.findByRole('checkbox', { name: 'Receive MIDI timecode (MTC)' });
    expect(toggle).not.toBeChecked();
    await user.click(toggle);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fake.callsOf('surface.update')).toHaveLength(1));
    expect(fake.callsOf('surface.update')[0]?.input).toMatchObject({
      surfaceId: surface.id,
      mtcIn: true,
    });
  });

  it('reflects a surface that already receives MTC and can turn it off', async () => {
    const user = userEvent.setup();
    const fake = new FakeM8();
    const surface = makeSurface({ name: 'Show computer', mtcIn: true });
    fake.surfaces = [surface];
    renderM8(
      <SurfaceDialog
        open
        onClose={noop}
        ports={DEFAULT_PORTS}
        templates={templates}
        surface={surface}
        onSaved={noop}
      />,
      { fake },
    );
    const toggle = await screen.findByRole('checkbox', { name: 'Receive MIDI timecode (MTC)' });
    expect(toggle).toBeChecked();
    await user.click(toggle);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fake.callsOf('surface.update')).toHaveLength(1));
    expect(fake.callsOf('surface.update')[0]?.input).toMatchObject({ mtcIn: false });
  });

  it('is not offered for OSC surfaces and is sent on create only when on', async () => {
    const user = userEvent.setup();
    const fake = new FakeM8();
    renderM8(
      <SurfaceDialog
        open
        onClose={noop}
        ports={DEFAULT_PORTS}
        templates={templates}
        onSaved={noop}
      />,
      { fake },
    );
    await user.selectOptions(await screen.findByLabelText('MIDI input port'), 'Other Keys');
    await user.click(screen.getByRole('radio', { name: 'OSC (network)' }));
    expect(screen.queryByRole('checkbox', { name: 'Receive MIDI timecode (MTC)' })).toBeNull();
    await user.click(screen.getByRole('radio', { name: 'MIDI device' }));
    await user.click(screen.getByRole('checkbox', { name: 'Receive MIDI timecode (MTC)' }));
    await user.click(screen.getByRole('button', { name: 'Add surface' }));
    await waitFor(() => expect(fake.callsOf('surface.create')).toHaveLength(1));
    expect(fake.callsOf('surface.create')[0]?.input).toMatchObject({ kind: 'midi', mtcIn: true });
  });
});
