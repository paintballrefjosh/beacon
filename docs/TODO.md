# Beacon to-do

Action items, roughly in priority order within each section. Check items off as they are released and
note the version.

## Build queue (agreed 2026-11-26)

Work through these in order. Items that don't touch the same code can run in parallel.

1. **Edit layout mode** in the 2D plan (done, 0.0.6).
2. **Right-click fixture menu**: 2D plan and fixture lists, not 3D (done, 0.0.8).
3. **Show day** (done, 0.0.7).
4. **Faster programming** (below): group icons with nesting first, then the rest.
5. **Limits and compliance** (below): design approved (docs/design/limits.md); build in three phases.

## Released in 0.0.8

- [x] **Auto-save** (automatic snapshots), set up in Settings > General settings > Auto-save: on/off
      (default on), every N minutes (default 30, only if something changed), after N changes
      (default off, 50), keep the last N Auto-saves (default 48). Counts one change per successful
      command that edits the open show or venue (undo and redo too, playback and Live values not);
      any snapshot resets the count and timer. Shown in the Shows panel with an "Auto" tag and a
      show/hide switch
- [x] The restore point triggers are options in the new Settings > Restore points group: when Show
      Lock is turned on (now only if something changed, by default), at the start of a service (hours
      of quiet adjustable, default 2) and before a Planning Center import
- [x] Right-click menu for selected fixtures (2D plan, Patch grid and list, Unplaced drawer, Fixture
      Details chips; Shift+F10 / context-menu key too): Copy settings, Paste, Paste special, Release,
      Home (All / Intensity / Color / Position / Beam), Highlight, Create group, Add to / Remove from
      group, Record preset, Select (same type, invert, odd, even, halves, clear), Fixture details and
      Unplace from plan. Operators only get Select and Fixture details
- [x] A box selection now gives fixtures left to right (it was list order), so a group made from it
      and Odd / Even follow the stage

## Released in 0.0.7

- [x] **Simple Operator view**: a locked page with one cuelist, a big GO, Back, a "next cue" preview,
      and Blackout / Restore, so a volunteer can run a service without seeing setup controls
- [x] **Output status always visible**: a small live indicator per output (DMX, Art-Net, sACN) showing
      it is sending
- [x] **Automatic restore points**: save the show automatically before each service or Planning Center
      plan load, with "Restore to before this morning"

## Released in 0.0.6

- [x] The Edit layout button pulses so it's easy to see
- [x] 2D plan: one **Edit layout** mode replaces Room mode and the plan lock. Outside it the plan only
      selects (a drag from a fixture draws a selection box); inside it fixtures and room objects are
      selected, box-selected (the box now picks fixtures too) and moved together, and the Unplaced
      drawer and the arrange tools are there. The 2D and 3D lock buttons are gone
- [x] 2D toolbar fits one row at 1366 px with the plan at half the screen: removing Lock was not enough,
      so the icon buttons are narrower, the selected count moved to the arrange row in Edit layout,
      and the Unplaced button is an icon with a count that only shows when fixtures are waiting

## Released in 0.0.5

- [x] Live never records: Record, Update cue and the blind commit are gone, and so is the "Clear
      Live after recording" setting. Copy from Live, then paste into a cue
- [x] Ctrl+C / Ctrl+V copy the selected fixtures' settings between cues and Live, with toasts
- [x] Stage, UPSTAGE and AUDIENCE are editable room objects; Ctrl+C / Ctrl+V / Ctrl+D copy room
      objects; the Room button glows while editing
- [x] Lock / unlock the 2D and 3D plans so nothing can be dragged by accident
- [x] No Live / Preview switch: the plans follow what you edit and say "On stage" or "not on stage"
- [x] No vertical scrollbar in the Live / cuelist tab strip; a paste blocked by Show Lock says so

## Released in 0.0.4

- [x] Add Fixtures popup: wider, fields line up, only as tall as it needs, dims the window except
      the patch grid and universe tabs

## Released in 0.0.3

- [x] Cues: played cues stay green; Pause/Resume; Back fades the cue being left; Back from cue 1
      (stay, release or last; per cuelist with an admin default); Release mid-fade no longer jumps
- [x] Patch: drag shows the whole footprint and why it doesn't fit; pending names while adding;
      Add Fixtures refuses used or out-of-range addresses; Add Fixtures is a side popup
- [x] Library: no gap under short results; modes dropdown; one "Patch fixture" button
- [x] Fixture Details: Delete top right, staged Save/Revert, ask before leaving unsaved changes
- [x] Live holds warning in Fixture Controls, "L" badges in 2D/3D
- [x] Top bar: "Show unlocked/locked", page buttons centered, alert for consoles not set up
- [x] Room objects in 2D (Room mode) and 3D
- [x] Art-Net Devices panel: live discovery, ports, assign, mismatch flags

## Released in 0.0.2

- [x] Fixture Controls (was Programmer): remove the programmer concept from the UI; edits go to the
      selected cue or Live; intensity number field on the quick-levels row; no horizontal overflow
- [x] 2D plan: remove the intensity and color controls (they belong in Fixture Controls)
- [x] US spelling: "color", not "colour"
- [x] Presets: record dialog (selected or all fixtures, from live output, pick value types); masters
      do not scale recorded values; right-click Update, Delete, Duplicate, Rename; admin-defined
      categories
- [x] Cues: right-click "Edit…" opens every property of the cue

## Show day

Nothing left; see Released in 0.0.7.

## Faster programming

- [ ] **Group icons on the plan, like Vista**: a group is a container of fixtures that is quick to
      select. The Groups pool panel and `group.record` already exist (§4.4). New:
  - Each group can be placed on the 2D plan as an icon (its name and color). Moving the icon
    doesn't move the fixtures. Like fixtures, icons move only in Edit layout.
  - Click the icon to select the group's fixtures. Shift/Ctrl adds the group to the current
    selection. A selected group shows which fixtures it contains.
  - Make a group from the plan: select fixtures, then "Group" (or a shortcut) creates it and drops
    its icon next to them.
  - Edit a group from its icon: rename, color, add or remove the selected fixtures, change the
    order, delete.
  - Decided (2026-11-26):
    - **Groups can be nested.** A group can contain other groups. Selecting it selects every
      fixture inside, with no duplicates. A group can't contain itself, directly or indirectly.
    - **A group's fixture order is the order the fixtures were selected**, which effects use to
      spread their phase.
    - **Group icons go on the 2D plan only.** The 3D view shows the room, not logical objects.
- [ ] **Selection tools**: ~~select by fixture type, odd/even, first/last half, invert~~ (done: Select
      in the fixture right-click menu); **fan** values (intensity, color, pan) across a selection
- [ ] **Show carried-over values in cues**: in a cue's contents, show values carried from earlier cues
      dimmer than the values the cue sets itself, like Vista
- [ ] **Previews on preset buttons**: color swatch, pan/tilt dot, intensity bar
- [ ] **Mouse wheel and arrow keys on Fixture Controls**: scroll to nudge a value; Shift for fine
      steps, Ctrl for coarse

## Setup and confidence

- [ ] **First-run wizard**: choose the output (USB, Art-Net or sACN), patch from the library, then a
      "flash each fixture" test
- [ ] **Per-computer window layouts**: remember which page goes on which monitor for each booth computer
      (follows the browser multi-window testing)
- [ ] **Tablet and phone remote page**: big touch targets for GO and a few presets

## Guardrails and compliance (design approved: docs/design/limits.md)

- [ ] **Limits (guardrails)**: an admin sets allowed ranges per fixture, group or tag and per
      attribute, e.g. house lights intensity 40–80%, or allowed colors. Manual changes (Fixture
      Controls, Live, cue edits, consoles and remotes, the AI assistant, the API) are kept inside the
      range.
  - Option: **presets only**. Fixtures or attributes can only be set by applying a preset, not by
    hand.
  - Option: **presets may exceed the limits**. An admin-approved preset can go outside the range
    that applies to manual changes.
- [ ] **Compliance page**: an admin-only page, usable remotely, with a quick list of everything that
      doesn't meet the guidelines: which cue, preset or live value, which fixture and attribute
      (intensity, color, any other), and what the rule is. Criteria to be worked out.
- Decided (2026-11-24):
  - Each rule has an admin setting: **report** (flag it on the compliance page, allow it) or
    **restrict** (block or clamp the change).
  - **Admins are not bound by the limits.**
  - **Masters are not part of a fixture's limit check.** They get their own limits, like any other
    value. For example, grand master between 50% and 100%.
  - **Audit log:** record every change that hits a limit (who, what, the value asked for and the value
    allowed) and every admin change that goes outside a limit.

## Open questions

- [ ] AI Review panel: it refetches a cuelist once when it loads without a cue the AI just recorded.
      This is a workaround; the underlying timing problem was not found. Keep, or track it down?
- [ ] Cue Edit dialog: should double-click on a horizontal strip card open the Edit dialog instead of
      the Cue Editor panel?
- [ ] Cue Edit dialog: the Contents and Effects tabs change the cue as you edit (Cancel doesn't undo
      them). Stage them with Apply/Cancel like General and Timing instead?
- [ ] Blind mode: Live can still end up blind (set by the AI assistant, a remote or the API). The
      BLIND banner has a **Go live** button. Auto-switching to live was avoided because it would put
      staged values on stage. Is the button enough?
- [ ] The "Programmer" role keeps its name (it is a role, not the old programmer layer). Rename it?
- [ ] Recording presets with several cuelists controlling the same fixture: the level before the
      masters is estimated. Making it exact needs the engine to publish pre-master values.

- [ ] Art-Net Devices: programming a node (ArtAddress) changes the device permanently, and changing
      its net/sub-net moves every port on it. Should Beacon remember the old address and offer
      Restore? Should it need its own permission instead of output settings?
- [ ] Pause: add it to the ProPresenter trigger actions and the Service panel? Give it a keyboard
      shortcut?

## Small fixes

- [ ] Fixture Controls: the Position pad overflows below about 175px panel width
- [ ] Unit test `shortcuts.test.tsx` (Space runs GO) failed once under full-suite load; passes alone
- [ ] Unit test `artnet-devices.test.ts` (refuses to program a node…) failed once under full-suite
      load; passes alone
- [ ] Edit layout: moving fixtures together with room objects is two undo steps (`fixture.move` and
      `room.move`). One command that moves both would make it one step
- [ ] Stage and caption labels are created in English, not in the venue's language
- [ ] 3D: the stage is hard to see in the dark theme
- [ ] e2e `zz-m9-visualizer` (3D render matches a cue) failed once under full-suite load; passes alone
- [ ] Unit test `effects.test.ts` (tempo.set) fails under load with EADDRINUSE on port 8080; it
      should use a free port
