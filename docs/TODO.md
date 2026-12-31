# Beacon to-do

Action items, roughly in priority order within each section. Check items off as they are released and
note the version.

## Build queue (agreed 2026-11-26)

Work through these in order. Items that don't touch the same code can run in parallel.

1. **Edit layout mode** in the 2D plan (done, 0.0.6).
2. **Right-click fixture menu**: 2D plan and fixture lists, not 3D (done, 0.0.8).
3. **Show day** (done, 0.0.7).
4. **Faster programming**: group icons with nesting (done, 0.0.10), fan, nudging, carried values and preset previews (done, 0.0.11).
5. **Limits and compliance** (below): done (docs/design/limits.md).

## Up next

- [x] **Vista import: more shows** (§4.1): closed 2026-12-22 without trying more shows or checking
      effect speed and direction and CMY color on the rig; problems are handled as they come up.

- [ ] **Two-way link with the custom slides app** (§9): the church's own app that will replace ProPresenter
      (C#, .NET 10, Avalonia, Skia); Companion maybe later. Triggers and macros go both ways: a slide can
      play a cue, and a cue can trigger a slide or macro. The user chooses per connection: send, receive
      or both. Must not loop when each side triggers the other.
  - [x] Released in 0.35: `cue.events` says who started or released a cue (`by`), and a C# client with an
        example (`integrations/dotnet-client`): plays cues, hears about cues, send/receive/both, reconnects.
  - [x] Macros on cues (§12.2), released in 0.35: an app offers its macros, a cue runs them when it starts,
        and Setup > Integrations > Apps sets send/receive/both. Cuelist setting to also run them on Back and
        direct starts (default off).
  - [x] After 0.35: search and groups in the macro picker, with pictures; apps learn which macros are in use,
        when cuelists change and which direction is set; play requests can expire.

### Found in the review of 2026-12-25

- [ ] OSC: a list of allowed senders, like Network MIDI has. Low priority: OSC is not used here (2026-12-26).
- [ ] Performance, only if shows get much bigger: recompile only what changed, import shows off the main
      thread, serialize live updates once for all screens.
- [ ] Ideas: a pre-service check, a backup server that takes over, undo that survives a restart,
      GDTF-Share downloads, seeing who else edits a cue.

## Released in 0.35

- [x] **Review fixes, first four**:
  - **API tokens follow their creator** (§9.1): deleting a user revokes the tokens they made,
    disabling stops them, and a lower role lowers them too. **Upgrade note for the release:** tokens
    made by accounts that are already deleted stop working; make new ones.
  - **Uploads need a sign-in first** (§9.1): anyone on the network could fill the server's memory.
  - **ProPresenter: a lost connection is noticed**: within about 15 to 20 seconds, with a message,
    and Beacon reconnects by itself.
  - **Back on the air after a crash** (§3.4): the Windows tray starts the server again and the
    running cues, masters and blackout come back.
- [x] **API: playing cuelists** (§9.2): plain addresses to play (`go`), go back, pause,
      resume and release a cuelist, play a cue, set a master and release everything. Every cuelist and
      cue address takes the number as well as the id. Guide with examples: [API.md](API.md).
- [x] **Show Lock lets API tokens play** (§9.3, §11.4): tokens and Companion can run playback
      commands while the show is locked, as control surfaces already could. AI assistants still cannot.
- [x] **Daily backup** to another drive or network folder (§13): Setup > Backups, Back up now,
      a message when one fails, and `restore-backup` to put everything back.
- [x] **Browser tests on GitHub**, in four parts beside the other checks; screenshots of failures are kept 7 days.
- [x] **Cleaning up** (§13): delete snapshots in the Shows panel; the three newest upgrade copies
      of each file are kept.
- [x] **Planning Center secret and data folder** (§14): the secret is encrypted, and other
      accounts on the computer cannot open the data folder (Linux, macOS).
- [x] **Reset a forgotten PIN** from the command line (§14): `reset-pin --name <name>`.
- [x] **Smaller fixes** (§14): browser security headers, a setting for the shortest PIN of Admins,
      a time limit on whole Planning Center replies, limit entries from the last two seconds before a shutdown.
- [x] **Dependency updates and leftover code** (playback). Left for later: TypeScript 7, until
      typescript-eslint supports it.

## Released in 0.34

- [x] **Limits: filters and what admins did** (§4.8): Admin → **Compliance** can be filtered by
      cuelist, Live, presets or masters, and by fixture. A second tab, **Done by admins**, lists changes
      admins made past a limit. The Audit Log has a **Limits** filter and says in words what a limit did.
- [x] **Limits: a change to many lights keeps its details in the Audit Log**: they could be too long to
      keep and were left out.
- [x] **Compliance: Fix all leaves accepted exceptions alone**: one in the same cue or preset as an
      open entry of another limit was fixed along with it.

## Released in 0.33

- [x] **Overlap for spatial effects** (§6): choose **Overlap** instead of **Wave** and the fixtures
      take turns in the order they stand on the plan. Fixtures at the same place go together.
- [x] **Overlap: movers ease** (§6): pan and tilt grow into the movement over the first quarter of a
      turn and settle back over the last quarter, instead of jumping. Not tried on real movers yet.
- [x] **Favorites on the phone remote** (§12.2): in the Presets tab, **Choose favorites** and tap the
      presets to star. They get a **Favorites** button that comes first. Kept on that phone, per user.
- [x] **Layout changes survive a quick reload**: a panel moved or a tab picked in the last three
      seconds before reloading or closing the page could be lost.
- [x] **Menus do not move after signing in**: for an Operator the **File** menu came in late and pushed
      **View** and **Help** aside, so a quick click opened the wrong one.
- [x] **GitHub Actions versions**: `actions/checkout` and `actions/setup-node` v7, `pnpm/action-setup`
      v6, which run on a current Node.js.

## Released in 0.32

- [x] **Presets on the phone remote** (§12.2): a **Presets** tab with a big button per preset. Pick a
      group, **All** or a fixture, then tap a preset to put it on those lights in Live. **Clear**
      takes it off again.
- [x] **Limits, phase 1** (§4.8): Settings → **Limits** holds fixtures, groups or tags inside a range
      (intensity, position, beam or chosen attributes), and masters too. Changes past a limit are held
      at it, with a message that names the limit and any preset the lights were unlinked from. Admins
      are not held, but it is logged. Admin → **Compliance** lists what is past a limit, with Fix and a
      CSV export. Sliders show the allowed range.
- [x] **Limits, phase 2** (§4.8): three more kinds of limit: only these colors, functions that are not
      allowed (such as strobe), and presets only. Lights keep what they had when a change is not
      allowed; the rest of it is made. Admins can approve presets to go past a limit, and accept known
      exceptions on the Compliance page. Cues and presets with values past a limit carry a mark.
- [x] **Limits, phase 3** (§4.8): effects are checked for each light they run on (levels, colors and
      functions), a fifth kind of limit "never these colors", a printed Compliance list, and the number
      of open entries in the Admin menu.

## Released in 0.31

- [x] **No Blind mode for people, one edit permission** (§2.1, §5.4): a person edits Live or a cue,
      running or not. The BLIND banner and **Go live** button, the phone remote's LIVE / BLIND badge,
      the "Blind edits" plan label and the control surface light are gone, and `programmer.setMode`
      refuses `blind` for a signed-in person. **Record and edit** now covers Live too, so the two
      Live / Blind rows are gone from the Roles page. AI assistants keep their own private workspace.
      `programmer.live` stays a separate switch for API tokens. **Upgrade note for the release:** a
      role that could edit cues but not Live can now edit Live.
- [x] **Pan/tilt pad size**: in a wide Fixture Controls panel the pad filled the whole width and ran
      off the bottom. It stays at 280 px or smaller again.
- [x] **Top bar fits again** (§10.1): since the zoom control was added it was too wide with the console
      bell showing, up to 1920 px, and in small windows without it, so the buttons at the right end
      were cut off. It now gives way in steps and fits from 1024 px.
- [x] **Patch grid does not jump while dragging**: in a narrow panel the grid moved up as a drag came
      over it, so the pointer was one row lower than aimed.
- [x] **Effect overlap** (§6): under Phase and grouping, choose **Overlap** instead of **Spread** and
      the fixtures take turns: 0% runs one at a time, 100% all together. Fixtures that wait stay at
      their normal cue value; an intensity swing waits at its low end. The rate gets **Per cycle**
      (default) or **Per fixture**. Not for spatial effects yet. AI assistants can set it too.

## Released in 0.30

- [x] **Art-Net node names, collapsible cards and an offline alert**: a node whose name cannot
      be set from its own software (a CR041R, say) can be named in Beacon; the name is shown in
      the devices window, the flags and the alert. Cards are collapsed by default. A mapped node
      that drops offline raises a red pop-up over the status bar naming it, until clicked or
      dismissed.
- [x] **Art-Net devices window**: it has a Close button, and the status bar light is green when all
      mapped nodes are online.

## Released in 0.29

- [x] **Art-Net: map nodes, never broadcast by itself** (§8.1.1): a node that is found gets nothing
      until an Admin maps it, and a mapped node that goes offline is still sent to at its last
      address. Broadcast is a per-universe choice ("Also broadcast this universe"), off by default,
      and nothing is broadcast right after the server starts. Admins can unmap a node, and forget
      one (it comes back unmapped). Art-Net devices is a window (Setup menu, Output Settings,
      status bar) instead of a tab on the Patch page. The status bar shows "x of y Art-Net nodes
      online" (red when x is not y) and a flag for nodes that are not mapped. **Upgrade
      note:** no node gets Art-Net until it is mapped (nodes with a port override are mapped by
      the upgrade), and universes that relied on broadcast need "Also broadcast this universe".
- [x] **Splash screen**: a start-up screen (mark, name, moving bar) shows from the first byte of
      the page, while Beacon checks who is signed in, and while the server is not answering yet
      (it keeps asking, and the app comes up by itself).
- [x] **RDM on two-port Art-Net nodes**: devices are found when two ports of a node share a
      universe.

## Released in 0.28

- [x] **Effect changes take effect at once** (§10.2): no Update button; a row of the list is
      highlighted only while it is open.

## Released in 0.27

- [x] **Effects panel cleanup** (§10.2): one list of effects with Filter by selection and Stop; a
      click selects an effect's fixtures and opens its settings, which are otherwise hidden.
- [x] **Effects editor tooltips** (§10.2): hovering a choice or setting says what it does.
- [x] **Effects start with the music** (§6): a cuelist's effects now count from the GO that started
      it, and a cue can restart its effects. Effects can have their own BPM (it replaces the Hz
      box). **Upgrade note for the release:** existing cuelists change to "Cuelist start"; choose
      "Shared beat" in the cuelist's settings for the old behavior.
- [x] **Import from Vista** (§4.1): File > Import from Vista… makes a new venue and show from a
      `.v3s` show and its patch export, with a fixture profile picked per type and a list of what
      is left out. Replaces the `scripts/vista-convert` command-line script.
- [x] **Changing a preset's value by hand unlinks it** (§4.6): the lights keep their look, and later
      changes to the preset no longer reach them, from that cue on. A short note says so. An admin
      setting chooses: only that kind of value (default), or the whole preset. Fixture Controls
      shows which preset a value follows. A preset applied in a later cue now wins over values
      changed by hand in an earlier one, and deleting a preset with "Unlink first" keeps the look.
- [x] **Edit a cue's effects without making the cue live** (§6, §10.2, §5.4): with a cue selected, the
      Effects panel adds, updates and removes effects in that cue, from that cue on, for all the
      lights an effect runs on or only the selected ones. An effect from a preset becomes the cue's
      own.
- [x] **HTTPS, optional** (§9.1, Settings > General > Server): protects PINs on the network and lets
      phones keep their screen on. On the same port; this computer itself can keep using http.
      Beacon makes its own certificate, so devices warn until it is installed on them (download in
      Settings), or use your own with `BEACON_TLS_CERT` and `BEACON_TLS_KEY`. Off by default; not
      tried on real phones yet.
- [x] **Import parts of a show** (File > Import parts of a show…): pick cuelists, presets and groups
      of another show or a `.beaconshow` file. They are added as new, with the groups and presets
      they use; values of lights that have no match here are left out. One undo takes it all back.
- [x] **Fixture and MVR files are read outside the main process**, so a heavy or broken file cannot
      hold up the lights or the server. (Show files are still read on the main process.)
- [x] **Unreliable tests** fixed: `shortcuts`, `zz-m9-visualizer`, `m6-exit`,
      `propresenter-runtime`, `operator`, and a message timer that outlived its page.
- [x] **Import a show** (File > Import show…, Shows panel, `POST /shows/import`): a `.beaconshow` file
      comes in as a new show, with its venue as a new venue or using the one already here. Nothing is
      replaced.
- [x] **Network MIDI asks before a computer connects** (§12.1): an Admin allows each computer, and at
      most 16 connect. **Upgrade note for the release:** computers that connected before have to be
      allowed once in Setup > Network MIDI.
- [x] **Change your own PIN or password** (user menu), without an Admin.
- [x] **API documentation works without internet**: the viewer comes with the web app.
- [x] **The phone remote survives an error in one tab** instead of going blank.
- [x] **Setup guide** (the first-run wizard): after the first Admin is created, Beacon asks for a venue
      and show (or a show file) and how the lights are connected, patches lights from the library,
      flashes each one to check it, then asks about network access and a first Operator. Also in the
      Help menu.
- [x] **CI** on GitHub: format, lint, types, build and tests on every push.
- [x] **Fixture and MVR files cannot exhaust the server's memory**: a description that unpacks to more
      than 16 MB is refused (a 200 KB GDTF could crash Beacon).
- [x] **Sign-in lockout counts simultaneous attempts**: a burst of guesses at the same moment gets no
      more tries than guesses one after another.
- [x] **The web app loads faster**: its files are compressed when it is built (about a fifth of the
      size over the network).
- [x] **Audit log** (§11.4): written in batches, and kept for 365 days, at most 500,000 entries. It
      used to grow forever. **Upgrade note for the release:** older entries are deleted.

## Released in 0.20 to 0.26

- [x] **Drag a group onto the 2D plan** (§10.2): in Edit layout, drag a group tile from the Groups
      panel onto the plan to show it there as an icon (click selects its fixtures; right-click has
      Remove from plan). **Record group** is now **Create group**.
- [x] **Nothing selected shows everything greyed out** (§10.2): Fixture Controls (intensity,
      color, position and beam controls), the Effects editor and the Presets tiles stay on screen
      but cannot be used. The "set on the selection" mark on a tab is now the label pulsing
      orange/yellow instead of an underline.
- [x] **Effects panel lists what is applied** (§10.2): with fixtures selected, a table at the top
      of the panel shows every effect that plays on them (Live's, the selected cue's recorded and
      tracked effects, and those of FX presets), tagged Live, Cue or Preset: name. A click shows
      its settings and lights its cards. Fixes the cards staying dark for effects stored in a cue.
- [x] **Shared layouts and a layout per computer** (§10.1): whole-workspace layouts (every page and
      the pop-out screens) saved on the server and loaded on any computer from the Layout menu. The
      layout last loaded on a computer stays through restarts and reboots; the working layout is
      kept per computer. An unsaved change is flagged (dot on the Layout menu, status bar, mark in
      the menu), and loading another layout asks before dropping changes. Not tried in a real
      browser with several monitors yet.
- [x] **Auto play cuelists** (§10.2): an "Auto play when a show opens" checkbox in each cuelist's
      Settings, and an Auto play list in Settings > General that shows every cuelist of the open
      show with the same switch (saved at once). When Beacon starts and the show has opened, or
      when another show is opened, each auto-play cuelist that has cues runs GO by itself.
      Recompiles of the same show, and cuelists made later, do not start anything.

## Released in 0.19

- [x] **Cuelist toolbar** (§10.2): one fixed-height row that never wraps and scrolls sideways,
      also with the mouse wheel over it. Its two groups swap sides: the layout switch, badges and
      cue count on the left; Undo/Redo, the transport buttons and Add/Delete cue on the right.
- [x] **Cuelist panel height**: the horizontal strip has a fixed height (the smallest that shows
      the header and a few cues); the vertical table resizes, but never so short that the tab
      strip and toolbar collapse.
- [x] **Preset tiles are twice as wide**, and hovering one shows its number, name, scope and what
      it holds (colors, positions, level).
- [x] **Smaller panel buttons and faders** (§10): with a mouse, panel buttons are 36 px (44 px on
      touch screens) and dense controls are 30 px. The intensity fader is slimmer. Playback,
      Service and the top bar keep the 44 px operator size.
- [x] **Interface zoom** (§10): a − 100 % + control in the top bar scales the whole interface
      (50 % to 200 %). It is remembered in this browser.

## Released in 0.18

- [x] **Strip cards: the name on its own line** (§10.2) below the number, which keeps the Block and
      M pills.
- [x] **A shorter cuelist area loses the empty space first** (§10.2): the strip is as tall as its
      cards, so the toolbar only starts to shrink once the space below the cards is gone.

## Released in 0.17

- [x] **Network MIDI moved to Setup** (§12.1): its own screen in the Settings window, no longer on
      the Consoles page.
- [x] **MIDI controls… sets up devices** (§12.1): a device that is connected but not set up (a
      computer on Network MIDI, a plugged-in controller) gets a Set up button in the cuelist's
      MIDI controls dialog; with Network MIDI on and nobody connected, it says where to connect.
- [x] **MIDI note-off can be learned** (§12.1): a note-off sent on its own (ProPresenter) becomes a
      note-off control that fires each time it arrives; it used to be ignored by learn.
- [x] **MIDI controls… dialog layout**: wider; Learn sits before the mapped controls, which stay
      on one line; the learning button reads Learning… with an animated border and cancels.
- [x] Strip cards: the click that leaves a value being edited only saves it; it no longer opens the
      value it lands on.

## Released in 0.16

- [x] **Strip cards: the trigger on its own line** (§10.2): Go, Follow, Wait or Timecode under the fade
      time, followed by its time when it has one.
- [x] **Network MIDI (RTP-MIDI / AppleMIDI)** (§12.1): ProPresenter and other show software
      connect over the network; each one is a MIDI port that consoles, bindings and MIDI learn
      use like a USB device. Off by default; set up in the Consoles panel. Not yet tried against a
      real ProPresenter / macOS / rtpMIDI peer.
- [x] **Right-click a panel group's header: Add panel** (§10.1): the new panel joins that group as a
      tab (a panel that can be open only once moves there).

## Released in 0.15

- [x] **What is set on the selected fixtures** (§10.2): the Presets, Groups and Effects panels mark the
      presets the edited cue (or Live) uses for them, the groups they are in and the effects playing
      on them, and the panel's tab (and a Presets category tab) gets an animated underline.

- [x] **Versions have two numbers** (major.minor): the release after 0.0.14 is 0.15, and the server,
      About, the API docs, MCP and the installer zip say `0.14`, `0.15`… `pnpm version:set 0.15`
      writes `0.15.0` into every package.json (npm needs three numbers); the `.0` is never shown.

Cuelists and 2D fades (requested 2026-12-07):

- [x] **Strip cards** (§10.2): number, name and the Block / M pills on the top row; no FX tags; tighter
      padding; the selected card's plain text is yellow.
- [x] **Edit in place on a strip card** (§10.2): with the card selected, a slow second click on the
      number, name, fade or follow/wait time edits it; Enter or clicking away saves. A double-click
      still opens the Edit dialog.
- [x] **Add cue asks where** (§10.2): After cue N or At the end of the cuelist. The Insert after button
      is gone, and Renumber moved to the cuelist tab menu (Renumber cues…).
- [x] **The 2D plan and 3D view show the fade** (§5.4): after GO or Back, while the shown cue fades in,
      the view draws the output as it ramps, then the cue's own look again.

## Released in 0.0.14

- [x] **Import several fixture files at once** (Fixture Library): choosing or dropping more than one
      file imports them all into the user library or the venue, each with its own result; a single
      file is still previewed first.

Cuelists, 2D plan and File menu (requested 2026-12-07):

- [x] **Horizontal cue cards** (§10.2): no fade graphic; the cue name sits beside the number.
- [x] **The selection follows playback** (§10.2): with the running cue selected, GO moves the
      selection to the next running cue. A later cue that is selected stays selected until it runs,
      then follows. Selecting another cue stops the following.
- [x] **2D plan labels** (§10.2): Plan settings choose any of fixture number, name and intensity,
      shown always or only on a hovered or selected fixture.
- [x] **MIDI controls per cuelist** (§12.1): **MIDI controls…** in the cuelist's tab menu learns
      GO, Back, Release and the master. They are ordinary surface bindings (by cuelist number),
      also on the Consoles page.
- [x] **File menu** (§10.1): New show…, Open show…, Save snapshot… (Beacon saves every edit at
      once, so Save takes a named snapshot), Save As… (copies the show under a new name and opens
      it), Export show (a `.beaconshow` download, `GET /shows/{id}/export`), New cuelist…, Open
      cuelist….
- [x] **Cuelist tabs** (§10.2): Close tab and Release in the tab menu, which also opens on a
      right-click. A closed tab is hidden on this computer only (per show); the cuelist is kept and
      keeps playing. File > Open cuelist… brings it back.

Small fixes:

- [x] The cue sheet's vertical/horizontal buttons stay at the right end of the toolbar when the area
      is short; Undo/Redo sit just left of them.
- [x] Ctrl+Z undoes colour and intensity changes to a cue from Fixture Controls and the 2D plan,
      also with focus on a fader (Live values are not on the undo history, so the key is left alone
      while Live is the target).
- [x] The 2D plan rotation handle shows only in Edit layout, with the angle beside it.
- [x] The Fixture Controls Position pad (and the colour wheel) fit panels narrower than 175 px.
- [x] Moving fixtures together with room objects (and group icons) is one undo step: one plan
      gesture's commands share an undo group (`X-Beacon-Undo-Group`).
- [x] The UPSTAGE / AUDIENCE captions of a new venue are in the language of the person creating it.
- [x] 3D: the stage deck is lighter than the floor and outlined, so it reads in the dark view.
- [x] Flaky unit test: the status bar outputs test waits for its socket subscription.

- [x] Colors are stored as each fixture's channel values (SPEC §4.5): a picked color (picker, Home,
      Fan, AI, API) is resolved per fixture when it is set, so it can be trimmed per fixture or
      type. The color picker shows the color held channel values and presets make (it showed white
      for converted and preset colors). Amber/lime use `ColorAdd_RY` / `ColorAdd_GY` when a
      fixture has no `A` / `L`. Presets with no values for the selected fixtures are dimmed and not
      applied; Color presets record per fixture type by default

## Released in 0.0.13

- [x] **AI Review timing problem found and fixed** (§9.6): a request already on its way when a change
      arrived could be kept as current (a cuelist still loading for the first time, or hidden while it
      was refetched), because TanStack Query reuses or ignores such a request and then clears the
      "stale" mark. The app's query cache now cancels those before refetching, for every panel; the
      AI Review panel's extra refetch is gone

- [x] **Pause shortcut** (§5.3): **P** pauses or resumes the cuelist GO acts on; rebindable. Saved
      shortcut settings that use P for something else keep it

- [x] **Double-click a cue for its Edit dialog** (§10.2): on a strip card (and Enter / F2), and on
      a part of a table row that is not edited in place; the Cue Editor panel is **Open in Cue
      Editor** in the cue's right-click menu (and stays in Add panel)

- [x] **Cue Edit dialog stages every tab** (§10.2): Contents and Effects no longer change the cue
      until Apply or OK, which saves all tabs as one `cue.update` (one undo step); Cancel discards,
      Esc asks first. Changes made elsewhere meanwhile show in the dialog and only what you touched
      is written, with a notice when both changed the same setting. `cue.update` gained
      `effectsPatch` and `stopEffectsPatch`

- [x] **Pause on the Service panel** (§10.2): pauses or resumes the Service cuelist, reads Resume
      and shows Paused while paused, off when nothing is moving; same permission as GO and Back.
      GO stays the largest button

- [x] **The "Programmer" role is now "Editor"** (§2.1) everywhere a person sees it; the internal
      key stays `programmer`, so existing users, tokens and layouts need no migration

- [x] **Art-Net output follows discovery, with per-port universe overrides** (§8.1.1): Beacon polls
      continuously while Art-Net output is in use and unicasts each node port the universe it
      listens to; universes no node listens to are still broadcast; unicast outputs set up by hand
      work as before. An Admin can send any single port a different universe (keyed by MAC, bind
      and port; undoable and audited), shown as "Override: universe 17 · Node: universe 1".
      Programming the node (ArtAddress) is removed. New switch in Output Settings, on by default.
      **Upgrade note for the release:** broadcast Art-Net outputs now unicast to discovered nodes;
      receivers that do not answer ArtPoll need a unicast output (or turn the switch off)

- [x] **Preset recording takes the current values, exactly** (§4.6): the Record preset dialog
      follows the edit target and names it. With a cue selected it records the cue's resolved
      values (set, tracked and held; preset references and colors resolved; running or not); with
      Live it records what is playing, with intensity exact before the masters, also with several
      cuelists on one fixture, masters at 0 and Blackout (the engine merges them on request; the
      "raise the master" refusal is gone). Several cues selected records nothing. The preset menu
      item is now **Update from current values...**; `preset.recordFromOutput` (and its MCP tool)
      takes an optional `cueId`

## Released in 0.0.12

- [x] **Patch page: selecting and deselecting** (§10.2): the selection bar of the Patch grid
      ("N fixtures selected, Re-address, Delete selected, Clear") is gone; the universe summary and
      legend stay in place. Nothing was lost: the count is in the Patch toolbar and the Fixture
      Details title, re-addressing several fixtures is the toolbar's **Patch selected...**, Delete is
      the toolbar button, the Delete key and Fixture Details, and Clear is Esc, a click on blank
      space or Fixture Details' **Clear selection**. **Delete** in Fixture Details moved from the
      header to the bottom bar, lower left (danger button), same confirmation and `patch.edit`
      gating. **Esc** clears the selection on the Patch page (also when an Add Fixtures results
      list is on screen: a `role="listbox"` no longer blocks global shortcuts for key presses
      outside it). A **click on blank space** (panel padding, grid gaps and margins, the empty
      part of the list) clears it; controls, headings, scrollbars, modifier clicks and the end of a
      drag do not
- [x] **Tile menus instead of Edit tiles** (§4.4, §4.6, §10.2): the **Edit tiles** button is gone from
      the Groups and Presets panels. Right-click a tile (long-press on a touch screen, or the
      context-menu key / Shift+F10; F2 still opens Edit). Groups: Select fixtures, Edit..., Rename...,
      Color..., **Duplicate**, Add / Remove selected fixtures, Show on plan / Remove from plan, Delete...;
      it is the same menu as a group icon on the 2D plan (one shared hook). Presets: **Apply**, Edit...,
      Update from live output, Duplicate, Delete... New command `group.duplicate` ("<name> copy", next
      free number, same members and color, off the plan, one undo step). Edit tiles only ever turned a
      tap into the edit dialog (nothing else, no reordering), so nothing else had to move
- [x] **A focused cuelist edits its first cue** (§5.4): a cuelist tab that comes to the front with no cue
      selected selects its first cue, so Fixture Controls says "→ Cue 1" (now an accent pill) and edits go
      into it. A selected or focused cue is kept, an empty cuelist stays on Live, the Live tab is unchanged
- [x] **Fixture Controls cards keep their size** (§10.2): the cards always have the same 2 px border; a
      card with a value only changes the border color. The header and attribute rows keep one height
      with and without the badge and Release button
- [x] **One outline for every lit fixture on the 2D plan** (§10.2): no ring around the halo, the body
      outline is always 1.5 px (2.5 px selected); a low-contrast color only changes the outline color,
      and every lit beam gets the same edge

## Released in 0.0.11

- [x] **Fan values across a selection** (§5.4): **Fan...** in the fixture right-click menu and in
      the Fixture Controls header (two or more fixtures). Intensity, color, pan, tilt and any other
      continuous attribute the selection shares; shapes Linear, From center, To center, in
      selection order; From and To as percent, degrees from center for pan and tilt (when the
      profiles state their travel) or two colors blended in linear light; a per-fixture preview;
      Apply is one `programmer.setValues` in Live or one `cue.pasteValues` (one undo step) in a cue,
      with the usual permission and Show Lock rules. Pure maths in `@beacon/core`
      (`program/fan.ts`)
- [x] **Mouse wheel and arrow keys on Fixture Controls** (§5.4): the arrow keys and, while a fader
      has focus, the mouse wheel nudge it by 1 %; Shift is fine (0.1 %), Ctrl coarse (10 %). The
      pan/tilt pad's arrow keys move one degree of the profile's travel. A fader only under the
      pointer leaves the wheel to the page. A burst of nudges in a cue is one undo step
- [x] **Carried-over values in cue contents** (§5.2, §10.2): the Cue Editor and the Cue Edit
      dialog's Contents tab show what a cue carries (tracked from earlier cues, or held from the
      previous one) in lighter italic type with "Carried from cue N", next to the values the cue
      sets. A **Show carried values** toggle (default on, remembered in the browser). Computed with
      the engine's own resolver for the viewed cue only, once per cuelist revision (300 cues x 100
      fixtures resolves in about 60 ms); editing a carried value sets it in the cue
- [x] **Previews on preset buttons** (§4.6, §10.2): a color swatch (up to four stripes), a pan/tilt
      square (up to four dots) and a thin intensity bar on each tile, mixed presets show each; the
      color comes from the visualizer's own mixing (`colorOfAttributeValues`, new in core)

## Released in 0.0.10

- [x] **Group icons on the plan, like Vista, with nested groups** (§4.4, §10.2). Groups can contain
      other groups (ordered members; selecting one selects every fixture inside, depth first, each
      once; no loops, refused by the server and not offered by the UI; deleting a group removes it
      from its parents). A group can sit on the 2D plan as an icon (name, color, group glyph): a
      click selects its fixtures (Shift/Ctrl adds), hover outlines them, icons move only in Edit
      layout (alone or with fixtures, never moving the fixtures; Delete takes the icon off the
      plan), and a box select includes them. Placed from the Groups panel (Show on plan) or
      automatically for a group made from the plan's menu. Right-click an icon: Select fixtures,
      Rename, Color, Add / Remove selected fixtures, Remove from plan, Delete group. The Groups
      panel shows the nesting and edits members (add fixtures and groups, reorder with buttons).
      New commands `group.iconPlace` / `group.iconMove` / `group.iconRemove` (`patch.edit`); old
      groups are migrated (venue schema 8); MCP `describe_rig`, `find_fixtures`, `create_look` and
      effects use the resolved order

## Released in 0.0.9

- [x] **Auto-save** (automatic snapshots), set up in Settings > General settings > Auto-save: on/off
      (default on), every N minutes (default 30, only if something changed), after N changes
      (default off, 50), keep the last N Auto-saves (default 48). Counts one change per successful
      command that edits the open show or venue (undo and redo too, playback and Live values not);
      any snapshot resets the count and timer. Shown in the Shows panel with an "Auto" tag and a
      show/hide switch
- [x] The restore point triggers are options in the new Settings > Restore points group: when Show
      Lock is turned on (now only if something changed, by default), at the start of a service (hours
      of quiet adjustable, default 2) and before a Planning Center import

## Released in 0.0.8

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

## Guardrails and compliance (design approved: docs/design/limits.md)

- [x] **Limits (guardrails)** and the **Compliance page**: all three phases are done.
- [x] The last things from the design: see "Released in 0.34".
- Decided (2026-11-24):
  - Each rule has an admin setting: **report** (flag it on the compliance page, allow it) or
    **restrict** (block or clamp the change).
  - **Admins are not bound by the limits.**
  - **Masters are not part of a fixture's limit check.** They get their own limits, like any other
    value. For example, grand master between 50% and 100%.
  - **Audit log:** record every change that hits a limit (who, what, the value asked for and the value
    allowed) and every admin change that goes outside a limit.

## Open questions

None open.

## Small fixes

None open.
