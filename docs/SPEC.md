# Beacon — Product & Technical Specification

**Status:** Draft v0.2 · **Date:** 2026-11-16 · **License:** GPL-3.0

Beacon is a free, open-source, web-based DMX lighting control application built for church
lighting engineers and volunteers. It is cue/cuelist-centric (in the spirit of Chroma-Q Vista),
API-first, and AI-ready through a built-in MCP server.

---

## 1. Goals & Non-Goals

### Goals
1. **Cue/cuelist-first workflow** that a trained LD finds fast and a volunteer finds safe.
2. **Preview any cue** (in the 2D plan, later 3D) without it being live.
3. **API-first**: every capability is exposed through a public, documented API. The GUI uses
   nothing else.
4. **AI-ready**: a first-class MCP server so churches can connect their own AI tools.
5. **Customizable, multi-monitor UI**: dockable, resizable panels that pop out to other windows/monitors.
6. **Reliable on Sunday**: output never drops because of a UI or integration problem; changes are
   never lost; mistakes are undoable.
7. **Trim scope**: implement the features churches actually use, done well. No feature-matching
   commercial consoles.

### Non-Goals (v1)
- The 3D visualizer (the page exists with a "Coming soon" placeholder; it is the last milestone).
- Importing proprietary fixture libraries, or show files of other consoles. The one exception is
  the limited Vista show import of §4.1.
- Media servers, video playback, video-source pixel mapping.
- LTC (audio) timecode. MTC (MIDI timecode) is supported (M8): a MIDI surface with `mtcIn`, or the internal generator, drives `trigger: timecode` cues of cuelists with `timecode` enabled (chase or trigger follow mode).
- Multi-server tracking backup / redundancy.
- Cloud hosting or accounts. Beacon runs locally.

---

## 2. Users & Roles

| Persona | Description | Primary role |
|---|---|---|
| Lighting Director / Engineer | Knows DMX, builds the rig and programs services | Admin or Editor |
| Trained volunteer | Knows lighting basics and edits looks week to week | Editor |
| Sunday volunteer | Runs the service and presses GO | Operator |

### 2.1 Roles & Permissions

Users have a **name + PIN** (or password) and one role. Admins can toggle individual permissions per
role. The defaults are below.

| Permission key | Description | Operator | Editor | Admin |
|---|---|:-:|:-:|:-:|
| `show.view` | View show data, cues and preview | ✅ | ✅ | ✅ |
| `playback.run` | GO/Back/Pause/Jump, release, masters, blackout, tempo tap | ✅ | ✅ | ✅ |
| `program.edit` | Edit Live, and record/edit cues, cuelists, presets, groups, effects | ❌ | ✅ | ✅ |
| `layout.edit` | Edit their own UI layouts | ✅ | ✅ | ✅ |
| `layout.publish` | Publish default layouts for a role | ❌ | ❌ | ✅ |
| `patch.edit` | Patch, fixture positions, venue edits | ❌ | ❌ | ✅ |
| `library.edit` | Import/create/edit fixture profiles | ❌ | ✅ | ✅ |
| `rdm.control` | RDM discovery, addressing, mode changes | ❌ | ❌ | ✅ |
| `rdm.view` | View RDM devices, status and sensors | ✅ | ✅ | ✅ |
| `output.configure` | Universes, protocols, interfaces | ❌ | ❌ | ✅ |
| `surfaces.configure` | MIDI/OSC/control surface mappings | ❌ | ✅ | ✅ |
| `show.manage` | Create/open/duplicate/delete/export shows and venues; manage preset categories | ❌ | ✅ (open only) | ✅ |
| `integrations.manage` | API tokens, MCP access, integrations | ❌ | ❌ | ✅ |
| `users.manage` | Users, roles, permissions | ❌ | ❌ | ✅ |
| `system.settings` | Server settings, network binding, updates | ❌ | ❌ | ✅ |
| `show.lock` | Toggle Show Lock (see §11.4) | ✅ | ✅ | ✅ |
| `limits.manage` | Set limits, see and fix what is past them (§4.8); an Operator can never be given it | ❌ | ❌ | ✅ |

Editing is **one permission for people**: with `program.edit` a person can edit Live and every cue,
running or not; without it, neither. API tokens have one more key, `programmer.live` (edit values on
the live output), which is its own switch: a token that may edit cues does not get the lights with it.
A token with a role has it when the role has it by default (Editor, Admin).

"Editor (open only)" means the Editor role can open/switch shows but not delete or overwrite them.

The **Editor** role was called "Programmer" up to 0.0.12. Only the name people see changed: the
role's key is still `programmer` in the database, the API, token and user records, saved and
published layouts and exports, so existing users, tokens and layouts keep working without a
migration. The `programmer.*` permission keys and commands (§5) keep their names too. The Editor
role is not the **Cue Editor** panel.

---

## 3. Architecture

```
┌──────────────────────────── Beacon Server (Node.js) ─────────────────────────────┐
│                                                                                   │
│  ┌──────────────┐   ┌──────────────────┐   ┌──────────────────────────────────┐   │
│  │ Persistence  │◄─►│  Show Model &     │◄─►│  Command Registry                │   │
│  │ (SQLite)     │   │  Undo/Redo        │   │  (zod schemas + permissions)     │   │
│  └──────────────┘   └────────┬─────────┘   └──┬───────┬────────┬────────┬─────┘   │
│                              │ snapshots      │       │        │        │         │
│                     ┌────────▼─────────┐      │       │        │        │         │
│                     │ Engine Worker    │      │       │        │        │         │
│                     │ (worker_thread)  │      │       │        │        │         │
│                     │ playback · merge │   REST/WS   MCP   Surfaces  Integrations │
│                     │ fx · output loop │   API      /mcp   MIDI/OSC  (later: PCO, │
│                     └────────┬─────────┘      │       │    DMX in   ProPresenter) │
│                              │                │       │        │                  │
│              ┌───────────────▼──────────┐     │       │        │                  │
│              │ Output: sACN · Art-Net · │     │       │        │                  │
│              │ USB DMX (Enttec) · RDM   │     │       │        │                  │
│              └──────────────────────────┘     │       │        │                  │
└───────────────────────────────────────────────┼───────┼────────┼──────────────────┘
                                                │       │        │
                        Browser UI (React) ─────┘   AI tools   Controllers
                        (booth PC, laptop, phone)
```

### 3.1 Key principles
- **Single Command Registry.** Every action, including UI clicks, MIDI buttons, OSC messages,
  Companion actions and MCP tool calls, is a named command with a zod input schema, a required
  permission, and a description. The registry generates:
  - REST endpoints and the OpenAPI document
  - MCP tools
  - Bindable actions for MIDI/OSC/Companion
  - TypeScript client types for the web UI
- **The UI is just a client.** No private endpoints.
- **The engine is isolated** in a `worker_thread`. It receives immutable show snapshots and
  playback commands and owns the output loop. A slow API request, a busy UI or a crashing integration
  cannot delay a DMX frame.
- **Watchdog.** If the engine worker dies, the server restarts it and the output layer re-sends the last
  good frame until the engine recovers (target < 1 s).
- **Everything persists immediately.** There is no "Save" button. Every committed change is written
  to SQLite in a transaction. Named and automatic snapshots provide version history.

### 3.2 Tech Stack

| Concern | Choice |
|---|---|
| Language | TypeScript (strict) everywhere |
| Runtime | Node.js LTS (24.x) |
| Monorepo | pnpm workspaces |
| HTTP/WS server | Fastify + `@fastify/websocket` |
| Schemas/validation | zod (single source for API, MCP, OpenAPI, UI forms) |
| OpenAPI | Generated from the command registry and resource schemas |
| Persistence | SQLite via `better-sqlite3` (synchronous, fast, transactional) |
| MCP | `@modelcontextprotocol/sdk` (Streamable HTTP transport + stdio shim) |
| sACN / Art-Net | In-house implementations (small protocols; zero-allocation send path) |
| USB DMX | `serialport` (Enttec DMX USB Pro protocol) |
| MIDI | `@julusian/midi` (maintained RtMidi binding, prebuilt binaries) |
| OSC | `osc` package (UDP) |
| Web UI | React + Vite + TypeScript |
| Docking/layout | dockview (drag/drop, split, tabs, floating, pop-out windows) |
| State (UI) | TanStack Query (REST) + a small store fed by the WebSocket |
| i18n | i18next (English first; strings externalized from day one) |
| 2D plan | HTML Canvas 2D (or PixiJS if performance requires) |
| 3D (last) | three.js |
| Tests | Vitest (unit/engine), Playwright (UI e2e) |
| Packaging | Bundled Node runtime + app per OS (Windows installer, macOS .app/.pkg), see §3.4 |

**Supported platforms:** Windows 10/11 and macOS 13+ for the server. The UI is supported in
**Chrome and Edge**, which are needed for multi-monitor window placement. Safari and Firefox
work but can't auto-place windows on specific screens. Beacon is installable as a PWA.

### 3.3 Repository Layout

```
beacon/
├─ apps/
│  ├─ server/            Fastify app: API, WS, MCP, persistence, surfaces, launcher
│  └─ web/               React UI
├─ packages/
│  ├─ core/              Domain types, zod schemas, command registry definitions, IDs
│  ├─ engine/            Playback, merge, effects, color engine, frame builder (pure TS)
│  ├─ protocols/         sACN, Art-Net, Enttec Pro, RDM encoding/decoding
│  ├─ fixtures/          Beacon profile format + OFL / GDTF / QLC+ importers
│  ├─ client/            Typed API + WS client (used by web, Companion, tests)
│  └─ mcp/               MCP server built on the command registry
├─ integrations/
│  └─ companion-module/  Bitfocus Companion module (later milestone)
├─ docs/
└─ bench/                Engine/output benchmarks
```

### 3.4 Packaging & Startup

- Beacon installs as a **background service** (Windows service / macOS launchd agent) plus a
  **tray / menu-bar icon** with Open Beacon, Start/Stop Server, Restart, and Quit.
- **Startup mode** is a setting (`system.settings`):
  - **Start on boot:** the server starts with the computer and DMX output runs even if no browser is open.
  - **Start when opened (default for new installs):** the server starts when the user opens Beacon
    from the app icon/tray and keeps running until it is stopped from the tray.
- Opening the GUI starts the server if it isn't running, then opens the UI in the default supported
  browser (or the installed PWA window).
- Closing browser windows **never** stops DMX output. Only an explicit Stop/Quit does.
- **After an unexpected stop** (a crash, a kill, a power cut) the Windows tray starts the server
  again, at most 5 times in 10 minutes. The server then puts back what was running: every cuelist
  straight on its cue without a fade, cuelist masters, Grand Master, blackout and a held Pause;
  auto-play cuelists are not started on top. Values set in Live are not kept. It does this only
  within 15 minutes of the stop, for the show that was open, and not when it stopped again within a
  minute of doing so. It keeps the state in `<data>/playback.resume.json`; a clean Stop, Quit or
  Restart removes the file, and the show then starts as usual.
- macOS signing/notarization needs an Apple Developer account. Early builds may be unsigned, with
  install instructions (see §17).

---

## 4. Domain Model

All entities have a stable `id` (UUIDv7). User-facing numbers (fixture number, cue number, preset
number) are separate, editable fields.

### 4.1 Venue vs Show

Churches reuse one rig every week while services change. Beacon splits data into:

- **Venue** holds the rig: fixture profiles in use, patch, fixture positions, 2D plan
  (background image, scale), groups, and **venue presets** (focus/position and other
  rig-level looks such as "House Lights" and "Stage Wash").
- **Show** holds one service or event: cuelists, cues, show presets, effects, playback setup
  (masters/faders), tempo, and the venue it uses.

A show references exactly one venue. Patch or focus changes in the venue apply to every show
that uses it. **Export** produces a single portable `.beaconshow` file (zip) that contains
the show, its venue and every embedded fixture profile. **Import** adds the show of such a file as a
new show, never replacing one: its venue comes in as a new venue, or the show uses the venue it was
exported with when that is still here. **Import parts of a
show** (File menu) adds only the cuelists, presets and groups you pick from another show or a show
file, as new items, with the groups and presets they use.

Each venue and show is its own SQLite file inside the Beacon data directory.

**Default house look:** by default, a new venue is created with a **"House Lights"** preset and a
**"House"** cuelist (one cue) that the Operator's "Restore House Look" action fires (§10.3). A
setting (`venue.createHouseLook`, default on) controls this. Each venue also has a setting for which
cuelist/cue counts as its house look, so users can point it at their own.

**Import from Vista** (File > Import from Vista…, `show.manage`). Adds a **new** venue and show from
a Chroma-Q Vista `.v3s` show file and Vista's patch export (a CSV of `number, universe:address,
type, name`). The person picks a fixture profile and mode (library or file) for every type in the
patch. The show is not opened, so output does not change, and nothing existing is replaced: a venue
name that is taken is refused. The file format is undocumented and was worked out from one show
saved by Vista 3.4.1762, so other versions may not read.

- **Comes across:** fixture numbers, names and addresses; 2D plan positions (not to scale, height 0);
  static groups; cuelists and blocked cues with fade and follow; intensity, color, pan, tilt and
  haze values; the presets cues refer to, rebuilt from the cues; wave and two-step swing effects on
  intensity.
- **Does not:** zoom, focus, gobo, prism, color wheel and other settings; color effects; presets no
  cue refers to; Vista's cue numbers (1, 2, 3 unless typed in); dynamic groups, group icons, labels,
  rotation and pan/tilt inversion. Before importing, the dialog lists the fixtures and effects left
  out and counts the values left out.
- **Choices:** which cuelists, their cue numbers, where waves sit against the cue's level (above,
  centered, below), the plan scale, and the top left corner of a matrix whose fixtures are stored
  relative to it.
- **Not confirmed against Vista:** effect speed, wave position, sawtooth and phase direction, and
  color on CMY fixtures.

The server reads the file in the import worker (§15), with a limit on what it may unpack to
(`POST /shows/vista`, then `/shows/vista/{source}/check` and `/import`).

### 4.2 Fixture Profiles (Fixture Types)

```ts
FixtureProfile {
  id, manufacturer, model, shortName, revision, source: 'beacon'|'ofl'|'gdtf'|'qlcplus'|'user',
  sourceRef?: string,                 // e.g. OFL key or GDTF fixture type id
  rdm?: { manufacturerId: number, modelId: number },
  physical?: { panRangeDeg?, tiltRangeDeg?, beamAngleDeg?: [min,max], weightKg?, powerW? },
  emitters?: Emitter[],               // e.g. Red/Green/Blue/White/Amber/Lime/UV with optional CIE xy
  wheels?: Wheel[],                   // color/gobo wheels with slots
  modes: FixtureMode[],
}

FixtureMode {
  id, name, footprint,                // DMX channel count
  cells?: CellDef[],                  // multi-instance heads/pixels (e.g. 12-cell bar)
  channels: ChannelDef[],
}

ChannelDef {
  offset,                             // 0-based within mode
  attribute: AttributeName,           // normalized name (GDTF-derived), e.g. 'Dimmer','Pan','ColorAdd_R'
  cell?: number,                      // which cell this channel belongs to
  resolution: 8|16|24,                // fine/ultra channels are part of one ChannelDef
  default: number, highlight?: number,// normalized 0..1
  capabilities?: Capability[],        // DMX ranges: e.g. 'Strobe slow→fast', 'Gobo 3', 'Open'
  invertable?: boolean,
}
```

- Attribute names follow the GDTF attribute definitions so imports map cleanly.
- **Attribute categories** group attributes for presets, timing and UI: `Intensity`,
  `Position`, `Color`, `Beam` (gobo, prism, iris, zoom, focus, shutter/strobe), `Control`.
- **Virtual dimmer:** fixtures without a dimmer channel get a virtual `Dimmer` that scales the color
  emitters.

### 4.3 Fixtures (Patched Instances)

```ts
Fixture {
  id, number: number,                 // user fixture number, e.g. 101
  name, profileId, modeId,
  patch: { universe: number, address: number } | null,  // null = unpatched
  position: { x, y, z },              // meters, venue coordinate system (z = height)
  rotation: { x, y, z },              // degrees
  invertPan, invertTilt, swapPanTilt: boolean,
  panOffsetDeg, tiltOffsetDeg,
  dimmerCurve: 'linear'|'square'|'s-curve'|'custom',
  notes?, tags?: string[],
}
```

- The **2D plan** is a top-down projection of `position`. Height (`z`) and rotation are edited in
  the inspector, and the 3D view uses the same data.
- **Rotation convention** (`@beacon/core` `geometry.ts`): `R = Rz(z) · Ry(y) · Rx(x)`, degrees,
  right-handed (positive `z` turns counter-clockwise seen from above). Rotation `0,0,0` is the GDTF /
  MVR rest pose: local `-z` is the beam direction (straight down for a hung head), local `-y` the
  front of the fixture (facing the audience). A fixture standing on the floor and shooting up has
  `x = 180`. MVR matrices convert with `matrixToPose` (mm to m, no axis change).
- **3D scene** (venue `scene`, M9): one glTF/GLB **room model** per venue (`POST /venue/scene/model`,
  `venue.scene.update`), plus haze and floor settings. glTF is y-up and Beacon z-up:
  `beaconToGltf(x,y,z) = (x, z, -y)`; the model placement order is units, up axis, uniform scale,
  rotation, translation (documented on `sceneModelSchema`, and `sceneModelMatrix` computes it).
  **MVR import** (`venue.importMvr`, My Virtual Rig, DIN 15801) brings fixtures (embedded GDTF
  profiles, patch, positions, rotations; tagged `mvr:<uuid>` so a re-import can update them) and
  merges the `.glb` geometry into the room model; `.3ds` geometry is reported as skipped. GDTF
  wheel images are kept as profile pictures (`WheelSlot.image`,
  `GET /profiles/{id}/resources/{name}`) so the visualizer can project gobos.
- **Room objects** (set pieces, venue data, table `room_objects`): the things on and around the
  stage that are not fixtures, so the plan and the 3D view show where people, risers and rigging are.

  ```ts
  RoomObject { id, type, name, x, y, widthM, depthM, heightM, rotationDeg, color?, elevationM?,
               locked, order, points?, count?, spacingM? }
  ```

  `type` is one of: `stage` (a rectangular deck or riser; `heightM` is the deck height, 0 = flush with
  the floor); `rectangle`, `ellipse`, `line`, `polyline` (drawing); `truss`, `batten`, `pipe`
  (rigging bars that hang fixtures); `person` (top-down marker, `name` is the label such as "Vocal 1");
  `chair`, `chair-row` (`count` chairs `spacingM` apart; the width follows), `drum-kit`, `piano`,
  `keyboard`, `podium`, `screen`, `label` (`name` is the text). Meters in plan coordinates, the same
  as fixtures. `x, y` is the centre, `rotationDeg` is counter-clockwise seen from above, `elevationM`
  is the height of the underside above the floor (a truss at 5 m, a screen at 0.4 m), `order` is
  drawing order (higher is in front) and `locked` stops moves, resizes and deletes until unlocked.
  **The stage is not special.** The box and the UPSTAGE / AUDIENCE captions the plan used to draw
  from the plan's `widthM` x `depthM` are one `stage` object and two `label` objects, seeded once per
  venue file (venue migration 7, also for a new venue). `venue.create` takes optional `captions`
  (`upstage`, `audience`); the Beacon UI sends its own translation, so a new venue's captions are in
  the language of the person creating it (English otherwise, and for venues made before). They are edited,
  recolored, locked, reordered and deleted like any other object, and a deleted one is never
  re-seeded. More `stage` objects make risers or a thrust (rectangles, rotatable and resizable; there
  is no polygon stage). The plan's `widthM` / `depthM` stay in the plan for compatibility and are
  only the **default view area**: what the 2D plan and the 3D view frame when the venue has no room
  object and no fixture, and the size of a stage seeded for a venue without one. Framing, "Place
  all", "Fit model to stage" and the AI's stage words (`describe_rig`) follow the `stage` objects.
  A `line` has exactly 2 `points` and a `polyline` 2 or more (plan coordinates, rotation 0); their
  size is derived from the points. Commands (all undoable, need `patch.edit` like fixture positions,
  so Operators and Editors can see but not change): `room.create`, `room.update`, `room.move`
  (position and rotation of several objects at once; consecutive drags coalesce into one undo
  step), `room.delete`. Read: `GET /room-objects`, MCP resource `beacon://room`, and `describe_rig`
  includes them. A change emits `show.changes` with entity `roomObject`.
- Patch validation refuses overlaps and footprints that run past address 512, and offers
  "next free address" and "patch N fixtures sequentially".
  - **Addresses are exact.** `fixture.add`, `fixture.patch` and `fixture.update` never move a fixture
    to make room, neither the new ones nor the existing ones. If any address of the planned range is
    taken (at the start of the range or in the middle of a batch), or a run goes past 512 (a batch
    continues in the next universe only with `wrapUniverses`), the command is refused with a
    CONFLICT that names the fixtures in the way, and nothing is written. Double-patching on purpose
    (two identical fixtures on one address) is allowed only with `allowOverlap: true`, and the
    result lists it as a warning; running past 512 is never allowed.
  - **`fixture.update` can change the patch too.** Each update may carry `patch: { universe, address }`
    (or `null` to unpatch) next to `name`, `number`, `modeId` and the other fields. All of it is
    checked against the final state, so a bigger mode and the address that makes room for it go
    through together, and it is one undo step. This is what the Fixture Details panel saves (§10.2).

### 4.4 Groups

```ts
Group {
  id, number, name, color?,
  members: ({ fixtureId } | { groupId })[],   // ordered; fixtures and/or other groups
  planIcon?: { x, y }                         // where its icon sits on the 2D plan (meters)
}
```
- **Nesting.** A group's members are an ordered list of fixtures and/or groups. **Resolving** a
  group (`resolveGroupFixtures` in core) walks the members depth first in member order and keeps the
  first occurrence of each fixture, so a fixture that is in two places is selected once, where it
  comes first. The walk is cycle safe. Everything that expands a group uses it: selecting a group
  (the Groups panel, the plan icon, the fixture menu), effects (the phase spread follows the
  resolved order), presets and cue recording from a group, and the MCP tools below.
- **No loops.** A group cannot contain itself, directly or through other groups. The server refuses
  it (`group.create` / `group.update`, 400) and unknown members (404); the UI does not offer the
  choices. Deleting a group removes it from the groups that contained it (it does not delete them),
  in the same undo step.
- **Order is the selection order.** `group.record` stores the selection in the order it was made,
  and the resolved order is what effects use to spread phase.
- **Icon.** `planIcon` is optional; the group is on the 2D plan only while it has one (§10.2).
  `group.iconPlace`, `group.iconMove` (one or several groups; consecutive moves of the same icons
  merge into one undo step, like `room.move`) and `group.iconRemove` need `patch.edit` (they change
  the venue's layout); the group's content (`group.create`, `.update`, `.record`, `.delete`) needs
  `program.edit`. The icon is part of the venue, so export and import carry it with the members.
- **Migration.** Venue schema version 8 rewrites old groups (`fixtureIds: string[]`) to `members`
  with the same order; the stored-group reader also accepts the old shape, so old exports and old
  undo entries still load.

Groups can be created from the current selection, by tag, or by drawing a selection in the 2D plan.

### 4.5 Attribute Values

```ts
AttributeValue =
  | { kind: 'raw', value: number }                    // normalized 0..1
  | { kind: 'capability', id: string, value?: number }// discrete range on a channel, e.g. Gobo 3
  | { kind: 'color', color: ColorIntent }             // input only (see below); older data
  | { kind: 'preset', presetId: string }              // reference; resolved at playback
```

**Color engine (v1):** a `ColorIntent` is RGB (linear, 0..1) plus an optional saturation-preserving
"white boost" flag. The engine resolves it to RGB, RGBW, RGBA, RGBAW, RGBAL+UV (best-effort), CMY,
and color wheels (nearest slot). Amber is `ColorAdd_A`, or `ColorAdd_RY` when there is no `A`;
lime is `ColorAdd_L`, or `ColorAdd_GY`. Calibrated CIE-based matching using emitter xy data is a
later enhancement.

**Colors are stored as channel values.** Matching a color across fixture types is never exact in
person, so what a cue or Live holds is each fixture's own channel values, which can then be trimmed
per fixture or type. A color intent is only an **input**: when one is set in Live or in a cue
(`programmer.setColor`, the color picker, Color home, Fan, `programmer.setValue(s)` and
`cue.setValues` / `cue.pasteValues` with a `color` value), the server resolves it for each fixture
at that moment and stores the result: every color channel of the fixture is written (emitters the
engine does not use for that color are written as 0, so the color replaces the fixture's earlier
color completely), the fixture's other explicit color values are dropped, and no `color` value is
kept. Cue and preset values that already hold a `color` value (older shows, `cue.create`,
`cue.update`, `preset.record` input) still play back as before, resolved by the engine. The color
picker shows the color the selected fixtures' channel values make (and a color preset's values when
the fixture holds a preset reference), mixed as the 2D plan and preset tiles mix them.

### 4.6 Presets (Palettes)

```ts
Preset {
  id, number, name,
  category: PresetCategoryId,         // 'Intensity'|'Position'|'Color'|'Beam'|'All' or a custom id
  scope: 'venue'|'show',
  values: {
    byFixture: Record<FixtureId, Record<AttributeName, AttributeValue>>,
    byProfile: Record<ProfileId, Record<AttributeName, AttributeValue>>, // fallback ("global")
  },
  effects?: EffectInstance[],         // FX presets
}
PresetCategory {                      // stored in the show (table preset_categories)
  id, name, order,
  families: ('Intensity'|'Color'|'Position'|'Beam'|'Other')[],   // at least one
}
```
Cues store **references** to presets. Updating a preset updates every cue that uses it, and Live,
wherever it was applied. Recording offers "record by reference" (default) or "record as values".

**Unlinking by hand edits.** Changing a value that a preset gives unlinks the changed fixtures from
it: they keep the look, as values of their own, and later changes to the preset no longer reach what
was unlinked. Other fixtures, the preset itself and earlier cues stay as they were; in a cuelist it
counts **from the edited cue on**, until a cue applies a preset again.
- The admin setting **Changing a value that comes from a preset** (`presets.unlink`, Setup > General
  settings) says how much: `type` (default) unlinks only that kind of value (all Color when red
  changes; position stays linked), `preset` unlinks everything the preset gives, its effects too.
- The editor gets a short note once ("Color unlinked from Warm White on 4 lights."), never a question.
  Commands return the same as `unlinked`. Fixture Controls shows the linked preset's name in the
  Intensity, Color, Position and Beam headings while the selection follows one.
- Stored as `except` on the reference (`{ kind: 'preset', presetId, except: ['Color'] }`): the kinds of
  value it no longer gives. A tracking cue that unlinks everything an earlier cue's preset gives
  stores a reference that gives nothing, which ends it.
- **A preset applied in a later cue wins** over values changed by hand in an earlier cue, for
  everything the preset gives.
- Effects: changing an effect a preset gives copies the preset's effects into the cue (or Live), for
  all fixtures running them there, so the pattern stays whole (§6). The copy remembers the preset
  (`unlinkedFrom`) and gives way where that preset is applied again.

**Presets per fixture type.** "Global: apply to any fixture of the same profile" in the Record
preset dialog stores one set of values per fixture type (`byProfile`, from the first recorded
fixture of each type) instead of per fixture. It is ticked by default when the category is Color.
A preset applies only to fixtures it has values for (their own, or their type's); in the preset
pool, a preset that has values for **none** of the selected fixtures is dimmed and Apply is
disabled with the reason ("No values for the selected fixtures").

**FX presets.** A preset can hold effects. The **Effects** family (the default tick of the built-in
**Effects** category, and an option in every Record dialog) records the effects running on the
recorded fixtures (the programmer's own and those of FX presets it references, or a cue's) and
stores them **without targets**. Applied, such a preset is referenced by every fixture it is
applied to, whether or not it has values for it, and its effects run on the fixtures that reference
it, in the order they reference it (so a fan spreads across the selection the way it was applied).
An effect stored with targets (presets recorded before this) keeps them. The Effects panel has
**Save as preset**, which opens the Record dialog in the Effects category.

**Overlapping effects.** A fixture can run several effects at once as long as they drive different
attributes (a color wave and a pan/tilt shape). Starting an effect (`programmer.setEffect`) or
applying an FX preset that would drive an attribute another effect of the caller's already drives
on the same fixture is refused with CONFLICT, naming both effects and the fixture. Re-setting an
effect with its own id is an edit, not an overlap.

**Categories are data.** The five defaults (Intensity, Position, Color, Beam, All) are seeded into
every show by a migration under their old names as ids, so existing presets keep their category;
a later migration adds the sixth, **Effects**.
An admin (`show.manage`) can add, rename, reorder and delete categories and change their
**families**. The families are only the **default ticks** of the Record dialog: a category never
limits what a preset holds, and a preset applies everything it holds when it is used (the older
resolve-time category filter is gone). A custom category gets a generated id (`C` and 12 hex
digits) and holds **show** presets only; the built-in ones may also hold venue presets, because a
venue is shared by many shows that do not share categories. Presets whose category no longer
exists (a venue preset made in another show) are shown in an **Other** tab and still work.
Deleting a category never deletes presets: an empty category is just removed, and one that holds
presets needs a `moveTo` category (the presets are renumbered when a number is taken there; venue
presets can only move to a built-in category). The commands are `presetCategory.create`,
`.update`, `.reorder` and `.delete`; all are undoable and `GET /preset-categories` lists them.

**Recording from the current values.** The rule: the recorded level is whatever the current
value is, whether the current cue sets it, an earlier cue does (no blocking needed) or Live does.
There is no separate programmer step: Record (and the preset's right-click **Update from current
values...**, and **Record preset** in the fixture menu) opens the **Record preset** dialog, and
`preset.recordFromOutput` computes the values on the server. The source follows the **edit target**
(§5.4) at the moment the dialog opens, and the dialog names it ("From Cue 3 in Worship Set" /
"From Live"):

- **A cue** (`cueId`): what the cue resolves to, with the same resolver as the cue contents view
  (§5.2): the values it sets and the values it **carries** from earlier cues (tracked, or held by a
  cuelist that holds unrecorded fixtures), **whether or not it is running**. Preset references and
  color intents are resolved to the values the cue would put out. Released values are not values,
  and a blocked cue only has its own (plus held ones). Live, parked values and masters play no
  part. With the effects option the preset stores the effects the cue runs (its own, tracked ones
  and those of the FX presets it references).
- **Live** (no `cueId`; the Live tab or no cue selected): **what is playing now**, i.e. running
  cuelists (fades and effects included), the Live values and parked values, not the Live buffer
  alone. What an AI assistant has staged in its own workspace is not read; external DMX input and raw channel
  tests are not read either. With the effects option the preset stores the running Live effects.
- **Several cues selected:** there is no single set of values, so the dialog records nothing and
  asks for one cue or Live.

Common to both:
- **Fixtures:** the selected fixtures (default when something is selected) or all fixtures.
- **Value types:** Intensity, Color, Position, Beam and Other are ticked in the dialog; the
  category's families are the default and can be changed for each record.
- The dialog also asks for the name, the category, the slot (number, or the next free one),
  where it is stored (show or venue, built-in categories only), global (by profile), merge and,
  optionally, the effects.
- Only fixtures and attributes that have a value are recorded, and a fixture at 0 intensity is a
  real value (from Live every attribute has a value; from a cue only what it sets or carries).
  Nothing to record (no selection, no ticked type with a value) is refused.
- **Masters do not scale a recording.** From Live, intensity is **exact before the masters** in
  every case, including masters at 0 and Blackout: on request the engine merges the frame once
  more without the Grand Master and Blackout and with **every cuelist master at full**, so a
  fixture at 100% with a master at 50% or 0 records 100%. Where several cuelists control one
  fixture, priority and HTP / LTP apply to those unscaled levels (HTP: the highest level of the
  cues, not of the scaled contributions). The extra merge happens only when asked for; frames cost
  nothing more.
- The API: `cueId` is optional, so older callers (and MCP clients, which have no edit target)
  record from Live unless they name a cue. Permission and Show Lock rules are the same for both
  sources.

### 4.7 Cuelists & Cues

```ts
Cuelist {
  id, number, name,
  priority: number,                   // higher wins (LTP); default 0
  intensityMerge: 'HTP'|'LTP',        // default HTP
  unrecordedFixtures: 'release'|'hold',// default 'release' (see §5.2)
  releaseTimeSec: number,             // default 2
  wrap: boolean,                      // after last cue, GO returns to first
  backFromFirst: 'default'|'stay'|'release'|'last', // what Back does on cue 1 (default: use the general setting)
  masterLevel: number,                // 0..1 scales intensity contribution
  cues: Cue[],                        // ordered by cue number
}

Cue {
  id, number: string,                 // up to 2 decimal places: "1", "1.5", "10.25" (validated)
  name, notes?,
  mode: 'blocked'|'tracking',         // default 'blocked'
  values: Record<FixtureId, Record<AttributeName, AttributeValue>>,
  effects: EffectInstance[],
  timing: {
    fadeSec,                          // default 2; ONE time for every parameter, no delays
    curve?: 'linear'|'ease'|'snap',
  },
  trigger:
    | { kind: 'go' }                                  // manual
    | { kind: 'follow', waitSec: number }             // after previous cue completes
    | { kind: 'wait',   waitSec: number }             // after previous cue starts
    | { kind: 'timecode', frame: string },            // HH:MM:SS:FF (`;` = drop-frame); see Cuelist.timecode (MTC / internal generator)
  link?: { cueId: string, loopCount?: number },       // jump after completion
  markEnabled: boolean,                               // move-in-black (default true)
}
```

### 4.8 Limits and Compliance

An admin sets what may be programmed on some fixtures, for every show in the venue. The full design
is in [design/limits.md](design/limits.md); all three phases are built.

- A **limit** (`limitRule`, venue data) covers fixtures, groups (followed as they change) and tags. It
  says one of five things (`constraint`): a lowest and/or highest **level** of Intensity, Position,
  Beam or named attributes; **only these colors** (exact, close or loose, at any brightness); **never these colors**;
  **functions that are not allowed** (any strobe, or one gobo); or **presets only**: nobody sets the
  value by hand, only a preset (of some categories, if named) gives it. A **master limit** does the same for the Grand Master or a cuelist master, and can forbid Blackout.
- **Report** only lists what goes past it. **Restrict** also holds new changes at the nearest allowed
  value: Live, cues, presets, effects, masters and (per limit) Highlight, whoever makes the change.
  Two restrict limits that no value can meet together cannot be saved.
- A preset past a limit is applied and held at the limit. Those lights are **unlinked** from the
  preset for that kind of value, and a message names the preset and the limit.
- A color, a function or a value by hand that is not allowed has no nearest allowed value: those
  lights **keep what they had**, still linked to the preset that gave it. The rest of the change
  is made, also for the other lights, and a message says what was not changed.
- An admin can **approve** a preset (Presets menu). A limit can let approved presets go past it. The
  approval ends when anybody but an admin changes what the preset holds; a copy is not approved.
- Swatches and functions that are not allowed are crossed out, the allowed colors are offered, and a
  control that only presets may set says so. Presets that would be held back, and cues with values
  past a limit, carry a mark with the limit's name.
- **Effects** are worked out for each light they run on: the levels they swing between, every color of
  a chase or wave, and the functions they pass. A swing past a range is made smaller. A relative
  effect swings around what its cue holds or tracks; in Live, around what Live and the running cues
  give. An effect with a color or function that is not allowed, or a hand-made one where only presets
  may set the value, is refused, and so is a preset that brings one along.
- What an effect swings around can change later (another cue, a fader). The effect is not changed
  then; the cue is listed on the Compliance page, and so is Live. An effect is listed as **not
  checked** when nothing says what it swings around, or when it gives color channels random levels.
  Each effect is checked by itself, not several on top of each other.
- **Only the Admin role is exempt**, for people, API tokens and AI assistants alike. What an admin
  does past a limit is allowed, shown and logged. Consoles act as Operators.
- **Playback is never stopped or changed.** Values that were there before the limit play as recorded.
  Saving a limit offers to fix them all at once. A minimum is not a guarantee: a light no cue
  controls, a release or Blackout can still go below it.
- **Compliance** (`#/compliance`, Admin menu) lists every value in Live, cues, presets and masters
  that is past a limit, with Open, Fix (cues and presets, one undo step) and a CSV export. Fix gives
  a color (also in a chase) the nearest allowed one; a function, or a value that must come from a preset, is changed by
  hand. **Accept** marks an entry as a known exception with a note (`complianceAccepted`, show
  data): it is listed apart until its values go further past the limit. Presets whose approval ended
  are listed too. The list can be filtered by limit, place (a cuelist, Live, presets, masters) and
  fixture; Fix all, the CSV file and the printed list follow the filters. A second tab, **Done by
  admins**, lists the changes admins made past a limit. **Print** puts the list on paper. The Compliance item in the Admin menu shows how
  many entries are open.
- **Audit:** `limit.hit` entries hold who, what was asked and what was allowed. Hits within 2 seconds
  of each other from the same person and command are one entry, with the furthest value. The Audit
  Log has a **Limits** filter: everything, held or not made, listed only, or past a limit by an admin.

---

## 5. Playback Engine

### 5.1 Layers & Merge Order (lowest → highest)

1. **Defaults:** each channel's profile default.
2. **Cuelists:** each active cuelist produces a state. Merged by priority. At equal priority,
   intensity uses HTP (or LTP per cuelist) and all other attributes use LTP (most recent
   activation wins).
3. **Live (the programmer):** what is set by hand: the user's manual override layer, shown in the Cuelists panel's Live tab. Overrides cuelists until cleared. Live is for overriding the cuelists and for testing without changing cues; it **never records**. To keep Live's settings in a cue, copy them from Live and paste them into the cue (§5.4).
4. **Parked values:** values pinned by an admin (e.g. a fixture parked at 0 while it's under repair).
5. **Masters:** cuelist masters scale cuelist intensity. Then the **Grand Master** and **Blackout**
   scale all intensity. The virtual dimmer scales emitters where applicable.
6. **Output transform:** inverts, offsets, dimmer curve, then 8/16/24-bit encoding into universe
   buffers.

### 5.2 Cue Modes

- **Blocked (default):** the cue is a complete, self-contained look. It contains exactly what was
  recorded. When a blocked cue is recorded by the AI assistant (`cue.record`, below), Beacon captures a
  **full snapshot**: every attribute of every fixture contributing to the cuelist's current look,
  plus the assistant's own staged values.
  Fixtures in the cuelist but not in this cue follow `unrecordedFixtures` (`release` by default).
- **Tracking (per-cue toggle):** the cue stores only changes. Its state is the previous cue's state
  overlaid with this cue's values. A tracking cue records only the staged values.
- **Resolving cue N:** walk backwards to the nearest blocked cue (or the start of the list, which is
  empty), then apply each tracking cue forward to N. Results are cached and invalidated per cuelist
  on edit.
- **UI cues:** every value in the cue sheet is color-coded as **recorded here**, **tracked from cue X**,
  or **released**.
- **Carried values in a cue's contents:** the Cue Editor and the Cue Edit dialog's Contents tab list
  what a fixture has in the cue, the values the cue sets and the ones it carries over: tracked
  from an earlier cue (in a tracking cue), or held from the previous cue (`unrecordedFixtures:
  'hold'`). They come from the engine's own resolution (`resolveCuelist`), so what is shown is what
  plays; a blocked cue carries nothing, a fixture the cue releases shows no values, and removing a
  value from a tracking cue brings the earlier cue's value back as carried. Carried values are
  shown lighter and in italic type (the muted text color, 4.5:1 or better in every theme) with the
  source badge ("Tracked from cue 3") and a tooltip "Carried from cue 3", so it never depends on
  color alone. Editing a carried value sets it in this cue. The **Show carried values** toggle
  (on by default, only offered when the cue carries something, remembered in this browser) hides
  them. Only the viewed cue is resolved (up to that cue), once per revision of the cuelist.

### 5.3 Timing & Transitions
- A cue has one **Fade time** (`timing.fadeSec`, default 2 s). It applies to every parameter:
  rising intensity, falling intensity and all LTP attributes (position, color, beam, control)
  cross-fade together over it. There are no separate in/out times and no delays; split timing
  was removed on purpose to keep cue programming simple for volunteers. Show databases from
  before this change are migrated to `fadeSec = max(old fade in, old fade out)`. Old API/MCP
  input that still sends `fadeInSec`, `fadeOutSec`, `delayInSec`, `delayOutSec` or `byCategory`
  is rejected with a validation error naming `fadeSec`.
- The `snap` curve jumps to the new value as soon as the cue starts (the fade time then only sets
  when the cue counts as complete for follow triggers). Discrete (capability) values snap at the
  start of the fade, or at 50% of it (configurable).
- **Mark (move-in-black):** if a fixture is at 0 intensity in the current cue and receives non-intensity
  changes in the next cue, those changes are preset during the current cue (after its fade completes).
  The cue sheet shows this as an "M" indicator. It can be disabled per cue.
- **Follow/Wait** triggers chain automatically. **Link** jumps with an optional loop count.
- **Back** fades to the previous cue over the fade time of the cue it lands on (or the configurable
  `playback.backTimeSec`). The cue it leaves is reported as the **leaving** cue; the cue sheet draws
  its green fill receding right to left over the back fade, and the cue landed on is solid green.
  **Back on the first cue** is a choice (`backFromFirst`): `stay` (the default, today's behavior:
  nothing happens, or the last cue if the cuelist wraps), `release` (release the cuelist, over its
  release time) or `last` (go to the last cue). Each cuelist can choose its own or use the general
  setting (`playback.backFromFirst`, Setup > General settings, default `stay`).
- **Pause** (`cuelist.pause`, same permission and Show Lock rules as GO/Back) freezes everything
  the cuelist is doing: fades, effects and the follow/wait timers. Pressing it again resumes, and
  every running time is moved on by the paused span so a fade carries on from where it stopped.
  **GO while paused only resumes** (it does not advance; the next GO does), and Back, Jump and
  Release resume first and then act. Pause does nothing on a cuelist that is neither fading nor
  running. A paused cuelist is marked on its tab, on the running row and in the cue strip, and its
  Pause button reads Resume. The keyboard shortcut **P** (rebindable; the same cuelist, permission
  and Show Lock rules as Space for GO) pauses or resumes it. A user whose saved shortcuts already
  use P for another action keeps that, and Pause has no key for them until they pick one. Pause is on the Cuelists panel, the Playback panel, the Service panel, the phone remote,
  the MCP (`pause`, `beacon_cuelist_pause`), control-surface bindings and the Companion module. The
  paused state is runtime only: it is lost when the program is reloaded or the worker restarts.
- **Release** fades the cuelist out over `releaseTimeSec` and restores lower layers. It starts from
  the level the cuelist has at that moment: releasing in the middle of a fade-in (or after a GO or
  Back during a fade) never jumps to full. The engine reports the fill the cue had when the release
  began (`leavingFrom`) and the cue sheet drains from there.
- **Cue backgrounds:** every cue before the running one is solid green (it has been played), the
  running cue fills over its fade and then stays solid, the selected cue keeps its yellow border and
  hovering lightens the green, in every theme.
- **Jump/Load:** go directly to any cue (from the UI, API, MIDI or MCP).

### 5.4 Preview and the edit target
- `GET /api/v1/cuelists/{id}/cues/{cueId}/state` returns the **resolved** fixture state for
  any cue: fully resolved values, effects and the source of each value.
- The 2D plan and the 3D view have no Live / Preview switch: **what they show follows what is being
  edited**, and a label in the toolbar says what that is. The Live tab (or a cuelist with no cue
  selected, which only happens when it has no cues, or after you deselect them) shows the output, labelled **"On stage"** (green). One selected cue shows that cue's
  look as the cue itself (never merged with what is live), labelled **"Cue 3 · Worship Set — not on
  stage"** (**"— on stage"** when it is the running cue). While the cue shown is fading in on stage
  (after GO or Back, until the fade completes; also while paused mid-fade) the view draws the real
  output instead, so the fade is seen as it happens (a fixture going from 0 to 100% ramps over the
  fade time); when the fade completes it shows the cue's own look again. "Preview this
  change" in AI Review or the Cue Editor shows that cue until the selection changes, with a **Show
  stage** button in the label. The plan's "L" badges (fixtures Live holds, §5.4 below) stay.
- **The plan only selects, except in Edit layout.** In the 2D plan a click selects a fixture and a drag
  draws a selection box, so nothing is moved by accident during a service (there is no plan lock).
  Fixtures and room objects are moved, arranged and drawn only in the plan's **Edit layout** mode
  (`patch.edit`, §10.2).
- **There is no blind mode for people.** A person edits what is on stage (the Live tab or the
  running cue) or a cue that is not running; `programmer.setMode` refuses `blind` for a signed-in
  person. Only API tokens have a blind workspace of their own, staged and previewed without
  affecting output (`GET /preview/programmer`). It is the default for MCP: the AI assistant builds
  its look there and stores it as a cue pending review with `cue.record`, which clears that
  workspace afterwards unless asked to keep it (`clearProgrammer: false`; MCP `keepProgrammer`).
  A token without `programmer.live` is always blind.

#### Copying and pasting fixture settings

Live never records into a cue or a preset. Settings move between cues and Live by copy and paste:

- **Ctrl+C / Ctrl+V** (rebindable in the Shortcuts dialog as *Copy / Paste fixture settings*) copy the
  **selected fixtures'** values from the edit target (the one selected cue, or Live) and paste them
  into the edit target, **merged per attribute** (`cue.pasteValues` for a cue, one undo step;
  `programmer.setValues` for Live). Everything else in the cue stays, and fixtures not in the clip
  are untouched. Preset references stay references; effects that touch only the copied fixtures
  come along (effects aimed at a group do not). Pasting never clears Live.
- Both toast what happened ("Copied 4 fixtures (18 values) from Cue 3", "Pasted 18 values into Live",
  or "Nothing to copy: the selected fixtures have no values in Cue 3").
- **Where the values land.** A clip of one fixture goes onto every selected fixture of the same
  profile (copy one fixture, select several, paste); otherwise the values go back onto the fixtures they
  were copied from. Attributes a fixture's profile does not have are skipped.
- **Scope.** In the cue sheet with cues selected, Ctrl+C / Ctrl+V keep copying and pasting cues (the
  most recent copy wins: after copying fixtures, Ctrl+V pastes them). Everywhere else (Fixture Controls,
  the plans, the Live tab, cue contents) they are fixture copy / paste. They never act while typing in a
  text box, with text selected on the page, in a dialog, or in the 2D plan's Edit layout while room objects
  are selected (they copy and paste room objects there).
- **Live tab: Copy.** The Live tab's **Copy** button (and Ctrl+C there with no fixtures selected)
  copies everything Live holds, values and effects, onto the cue clipboard as a *Live clip*. In the cue
  sheet, **Paste** merges its values into the selected cues (nothing else on a cue changes), or makes a
  new cue with just those values when no cue is selected. **Paste Special** offers only Intensity,
  Color, Position and Beam values and Effects, never fade, trigger, link, mark, mode or name.
  Toast: "Copied 12 values from Live".
- **Right-click menu.** Right-clicking a fixture (or pressing the context-menu key or Shift+F10 with
  the list or plan focused) opens one menu for the **selected fixtures**: in the 2D plan (normal mode
  and Edit layout; in Edit layout a click on a room object keeps the room-object menu) and in the
  fixture lists (Patch grid and list, the Unplaced drawer, the chips of Fixture Details). It is not
  in the 3D view. A fixture that is not selected becomes the selection first (as in a file manager);
  a selected one keeps the whole selection. The header says "3 fixtures". Items that cannot be used
  are shown disabled with the reason as a tooltip (nothing to paste, Show Lock is on, several cues
  selected, loading, no Live permission), using the edit target rules above. Groups of items:
  1. **Copy settings** (Ctrl+C), **Paste** (Ctrl+V) and **Paste special...**: pick Intensity, Color,
     Position, Beam and Effects; only those parts of the clip go into the edit target, merged as a
     normal paste (one `cue.pasteValues`, one undo step; Live for the Live tab), with the same toasts.
  2. **Release** (the selected fixtures' values leave the edit target: `cue.setValues` release for a
     cue, or Live's release; Live is not undoable) and **Home** > All, Intensity, Color, Position,
     Beam (one `cue.pasteValues` or one `programmer.setValues`). Home sets Intensity, Position and
     Beam attributes to the profile channel's **default** (a multi-cell fixture gets one bare key
     when its cells agree, else a key per cell); control channels (reset, lamp, macros) are never
     touched. **Color home is open white** (the intent `r g b = 1`, white boosted), not the
     emitters' raw defaults (those are 0, which is black): it is resolved per fixture type
     (RGB full, CMY open, wheel white) into channel values (§4.5), replaces the fixture's color,
     and only fixtures with a color model get it. **Fan...** (two or more fixtures) opens the Fan dialog,
     described below.
  3. **Highlight** (toggle).
  4. **Create group...** (the Create group dialog, filled with the selection in its order),
     **Add to group** (appends the selected fixtures, skipping members) and **Remove from group**
     (only groups that hold a selected fixture); all are `group.update` with an ordered
     `fixtureIds`, one undo step.
  5. **Record preset...** (the usual dialog).
  6. **Select**: Same type (adds every fixture of the selected types), Invert selection, Odd (1st,
     3rd, ...), Even, First half (the middle fixture of an odd count goes here), Second half and
     Clear selection. Odd, Even and the halves work on the selection **order** and need two fixtures.
  7. **Fixture details...** (opens the panel) and, in Edit layout with `patch.edit`, **Unplace from
     plan** (`fixture.move` to 0,0,0 for all of them, one undo step).

  Permissions: without `program.edit` only Select and Fixture details show; cue, group and preset changes need
  `program.edit`.
- **Selection order.** A box selection on the plan gives the fixtures **left to right** (by screen x,
  positions less than a pixel apart count as one column, then top to bottom), not fixture-number
  order; a click or Shift/Ctrl-click appends. That order is what Create group stores (effects
  spread phase along it) and what Odd, Even and the halves use. Ctrl+A keeps the fixture order.

#### Edit target (editing a cue directly)

Where a color, intensity, position or beam change goes is the **edit target**. It follows the
selection in the Cuelists panel, the way a lighting console edits the cue you have opened:

| Cuelists panel | Edit target | What an edit does |
|---|---|---|
| **Live** tab, or a cuelist tab with no cue selected (an empty cuelist, or the selection was cleared by hand) | **Live** | Sets the user's Live values (the server-side programmer buffer): live output at the highest priority (§5.1). |
| A cuelist tab with **exactly one** cue selected: **the first cue is selected for you** when a cuelist tab comes to the front with no cue selected | **That cue** | Stores the value **inside the cue** (`cue.setValues`). The output does not change, unless that cue is the running cue of its cuelist (below). |
| A cuelist tab with **several** cues selected | **None** | The controls are disabled and say "Select one cue to edit it". |

- **A focused cuelist edits its first cue.** When a cuelist tab becomes the visible tab and no cue is
  selected in it (and no cue of it is focused elsewhere), its **first cue** is selected, so the edit
  target is that cue ("→ Cue 1") and not Live. It happens once per visit: a cue already selected or
  focused is kept, an empty cuelist selects nothing (Live), and deselecting by hand is respected.
  **Back to Live** and the Live tab still edit Live. In Fixture Controls the "→ Cue N" label is drawn
  as an accent pill (red while that cue is the running cue), so nobody edits a cue by accident
  believing it is Live.
- **Cue modes are respected.** A *blocked* cue is a complete look: an edit changes the given
  attributes and keeps every other value of the look. A *tracking* cue stores only what was
  changed; the controls still show the values it tracks from earlier cues, and later tracking
  cues that do not set the attribute follow the change (that is what tracking means).
  Setting a color replaces the fixture's color in that cue, as in Live: it is stored as the
  fixture's channel values (§4.5). A fixture that does not have the attribute is skipped.
- **Fan.** Spreads one attribute across the selected fixtures **in selection order** (a box
  select is left to right, a group is in member order, §4.4; Select tools keep that order). It is
  the **Fan...** item of the fixture menu (shown with `program.edit`, disabled with the reason when
  fewer than two fixtures are selected, Show Lock is on, several cues are selected, or Live is not
  allowed) and the **Fan...** button in the header of Fixture Controls. The dialog offers every
  attribute that at least two selected fixtures share: **Intensity**, **Color**, **Pan** and
  **Tilt**, and other continuous channels (Zoom, Iris, CTO and similar position, color and beam
  attributes; channels that are only discrete slots such as gobo and color wheel slots, and
  control channels such as reset and lamp, are not offered). Fixtures without the attribute are
  left out and the fan is spread over those that have it. Choose a **Shape**:
  **Linear** (first fixture From, last To, even steps), **From center** (the middle gets From, both
  ends get To, mirrored; with an even count the two middle fixtures share the lowest weight) or
  **To center** (the reverse). A one-fixture "fan" is From (To for To center). The **From** and
  **To** values are a percent of the channel for intensity and generic attributes; for Pan and Tilt
  they are **degrees from the center of travel** (0 is the middle, raw 0.5) when every selected
  profile states `physical.panRangeDeg` / `tiltRangeDeg`, so one angle points the same way on a
  540 and a 270 degree head and a head that cannot reach it stops at its end; without those
  ranges they are a percent of the travel. **Color** takes two colors (a picker and a hex box)
  that are **blended in linear light**, per component, because a color intent is linear RGB and
  linear mixing is how two lamps really add (red to blue passes through a bright magenta, not a
  muddy purple); white boost goes with the nearer end. A **preview list** shows each fixture in
  order with its value (a bar and a number, or a swatch and hex). **Apply** writes every fixture's
  value in **one** command to the edit target, the same path as Home and Paste: Live gets one
  `programmer.setValues` (the programmer is not undoable, as always), a cue gets one
  `cue.pasteValues` and so **one undo step**; permissions and Show Lock follow the edit target
  rules above. The maths is pure and tested (`fanWeights`, `fanValues`, `fanAngles`, `fanColors`
  in `@beacon/core`).
- **Mouse wheel and arrow keys on controls.** A fader (`role="slider"`; intensity, other
  attributes, brightness, and the faders of the Playback, Service and remote pages) nudges with
  the **arrow keys** (Up/Right more, Down/Left less; Page Up/Down 10 %, Home/End the ends) and with
  the **mouse wheel while it has focus** (click it, drag it or Tab to it; scroll up is more).
  One nudge is 1 % of the fader; **Shift is fine** (0.1 %, the finest step) and **Ctrl is coarse**
  (10 %). The pan/tilt pad takes the arrow keys the same way, one nudge being **one degree** of the
  profile's travel (1 % when the travel is unknown or differs between the fixtures; Fine mode makes
  it a tenth), Shift a tenth of that, Ctrl ten degrees. The wheel is deliberately **not** active on
  a fader that is only under the pointer, so scrolling a panel past the controls never changes a
  level; the wheel listener is non-passive only while the fader has focus, stops the page from
  scrolling (and Ctrl+wheel from zooming) only then, and the panel footer says so. A wheel notch is
  one nudge; a trackpad adds its movement up to one nudge per 100 pixels. Browsers send Shift plus
  the wheel sideways, which is read as fine, not as a horizontal scroll. A burst of wheel ticks
  reports its final value once (the throttled sender sends the rest as a drag does). With several
  fixtures selected a nudge sets the **same absolute level on all of them**, exactly as dragging the
  fader does (use the +/-10 % buttons for relative steps). Each nudge goes through the normal edit
  target path, so in a cue a burst of nudges (each within one second of the last) is **one undo
  step** (`cue.setValues` coalescing); Live has no undo. `aria-valuenow` reports one decimal so a
  fine nudge is announced.
- **Releasing a value.** The Fixture Controls sections, the Inspector's "values in the cue" list and the
  release buttons remove a value from the cue (`cue.setValues` with `release`). In a
  blocked cue the fixture then follows `unrecordedFixtures` (§5.2); in a tracking cue it goes back
  to what earlier cues give it.
- **A running cue updates live.** Every cue edit recompiles the program (debounced, §5.5) and the
  engine keeps the running cue by id and snaps it to the new values, so editing the active cue of
  a running cuelist shows on the output within a frame or two. The 2D plan then shows
  the cue as running. A cue that is not running is never output by an edit.
- **The plan shows the target.** Selecting a cue makes the 2D plan and the 3D view show that cue
  ("Cue 5 · Worship Set — not on stage", shown in blue) so the change is visible; going back to the
  Live tab returns them to the output ("On stage"). Fixture Controls shows one quiet line in its header saying where edits go
  (**"→ Live"** or **"→ Cue 5"**, or why the controls are off: several cues selected, no permission,
  Show Lock). The Inspector keeps a banner reading **"Live"**, **"Editing Cue 5 · Worship Set (not
  live)"**, **"Editing Cue 5 · LIVE"** (red) or **"Select one cue to edit it"**, with one click back to
  Live (**Back to Live** also brings the Live tab forward). The 2D plan has no banner and no value
  controls of its own.
- **Nothing is lost when the target changes.** Every gesture is committed as it happens (one
  command per fader move, merged into one undo step, §9.5); switching tab or cue only changes where
  the *next* gesture goes. The shared state lives in one small store (`state/edit-target.ts`) that
  the Cuelists panel publishes to and the plan, Fixture Controls, Inspector and Presets pool read.
- **Permissions.** Editing a cue needs `program.edit` and Show Lock off. Without `program.edit` the
  plan shows the cue's preview and Fixture Controls say "You can look but not edit", with no editing. With Show Lock on the
  controls are disabled and say why.
- **Live holds the fixtures (the warning).** Edits to a cue are blocked by nothing, but while a cue
  is the edit target Live (§5.1) still outranks it on the output: a fixture that Live holds a value on
  will not show the cue's edit. Fixture Controls says so in a warning card above the controls: how many
  of the selected fixtures Live holds, with a **Release from Live** button that releases those values
  (it keeps what Live holds on fixtures that are not selected; the release is a series of programmer
  commands, not one undo step). The card is not shown when the target is Live itself, and does not
  animate when the person prefers reduced motion. The **2D plan** and the **3D visualizer** mark a
  fixture that Live holds with a small **"L"** badge (the same count as the card, shown while a cue is
  the edit target), so the cause is visible where the fixture is.
- **Effects follow the edit target** too: the Effects panel's Apply, Update and Remove act on the
  selected cue or on Live, and its buttons say which (§6).
- **Not covered by the edit target:** highlight and Clear (they always act on Live; Clear is in the Cuelists panel's Live tab), and cue timing, trigger and
  mode (the Cuelists panel). Applying a preset from the Presets pool follows the target (stored as
  a reference in the cue).

### 5.5 Engine Implementation
- Runs in a dedicated `worker_thread`. Default frame rate 44 Hz (configurable 1–44).
- All per-frame state lives in **preallocated `Float32Array`s**. The frame loop does not allocate
  objects.
- **Dirty tracking:** only fixtures with an active fade or effect, or a changed source, are recomputed.
- The main thread sends compiled show snapshots and playback commands via `postMessage`. Output universe
  buffers live in a `SharedArrayBuffer` read by the output layer.
- Publishes throttled state (≤ 30 Hz) to subscribed clients for the UI, visualizers and output monitor.

### 5.6 Performance Targets

| Metric | Target |
|---|---|
| Supported universes (v1) | 16 (designed to scale further; see benchmark) |
| Frame jitter (16 universes, p99) | < 2 ms |
| Frame compute (64 universes, all fixtures fading + FX) | < 5 ms |
| GO → first changed DMX frame | < 30 ms |
| Server cold start → output | < 5 s |
| Benchmark | `bench/` runs 16/64/256/512 universes with full fades + FX on CI and reports frame time and jitter |

---

## 6. Effects (FX)

```ts
EffectInstance {
  id, name, targets: { groupId?: string, fixtureIds?: string[] },
  kind: 'waveform'|'position-shape'|'color-chase'|'spatial',
  attributes: AttributeName[] | AttributeCategory,
  waveform?: 'sine'|'triangle'|'square'|'sawUp'|'sawDown'|'ramp'|'random'|'step',
  shape?: 'circle'|'figure8'|'panWave'|'tiltWave'|'square',
  colors?: ColorIntent[],             // for color-chase
  rate: { mode: 'hz', hz: number } | { mode: 'tempo', multiplier: number }, // e.g. 1/2, 1, 2, 4
  size: number, offset: number,       // amplitude and base (relative effects add to underlying value)
  mode: 'relative'|'absolute',
  phase: { start: number, spreadDeg: number },        // 0–360 across target order
  grouping: { blocks: number, wings: number, direction: 'forward'|'reverse'|'bounce'|'center-out' },
  overlap?: { amount: number, per: 'cycle'|'fixture' }, // 0..1: the fixtures take turns (below)
  duty?: number, fadeInSec?, fadeOutSec?,
  spatial?: { axis: 'x'|'y'|'radial', widthM: number }, // phase derived from fixture position
}
```

- **Tempo:** a global tempo master with tap tempo, a BPM entry field, and MIDI clock input.
  Ableton Link is not planned. Effects in `tempo` mode run at its speed. The app calls the two rate modes
  **Follow tempo** and **Own BPM** (`hz` = BPM / 60).
- **Overlap** (`overlap`, replaces the spread while it is set): the
  fixtures take turns, and each runs the effect once per pass. 0 %: one at a time, the next starts
  when the one before it has finished. 100 %: all start and run together. In between, each starts
  before the one before it has finished (50 %: halfway through it). The next pass starts when the
  last fixture has finished. Blocks, wings and direction decide who runs together and in what order.
  - **Spatial effects** take turns in the order the fixtures stand along the axis (from the center
    out for **radial**), or the other way with **Reverse direction**. Fixtures within 10 cm of each
    other along the axis go together. Only the order counts, not how far apart they are, so the
    width of one cycle is not used.
  - **Waiting** fixtures sit at the underlying value, except in an intensity waveform, where they sit
    at the low end of the swing (0 % for a swing from 0 % to 100 %).
  - **Movers ease:** pan and tilt do not jump into a turn. The movement grows from the waiting
    position over the first quarter of the turn and shrinks back to it over the last quarter. Turns
    keep their timing. At 100 % nobody waits, so nothing eases.
  - **Speed** (`per`): **Per cycle** (default), one cycle of the rate is a whole pass over the
    fixtures; **Per fixture**, one cycle is one fixture's turn, so less overlap makes the pass longer.
    At 100 % the two are the same.
- **Where effects count from** (cuelist setting `effectSync`, **Effects count from**):
  - `cuelist` (default): the GO that starts the cuelist. Every effect of the cuelist, also one that
    a later cue adds, is on the same count. An effect whose speed changes is counted from the same
    start at its new speed. A tap moves tempo effects onto the tapped downbeat.
  - `tempo` (**Shared beat**): tempo effects stay on the global beat; other effects start at the GO
    of the first cue that runs them and keep their phase from cue to cue.
- **Restart effects** (cue setting `restartEffects`): firing the cue starts its effects from their
  beginning, also those already running. In a `cuelist` cuelist the count of the whole cuelist
  starts again there.
- **Spatial effects** use fixture positions from the venue (e.g. a wipe across the stage left to
  right), which makes effects that suit a pixel bar or wash rig easy to build.
- Effects live in cues (starting/stopping with the cue) and in presets (FX presets).
- **Editing an effect in a cue** (`cue.setEffect`, `cue.removeEffect`): the Effects panel changes the
  edit target (§5.4), so a cue's effects can be changed while it is not running. A change counts from
  that cue on: a tracked effect is stored in the cue under the same id, a removed one is listed in its
  `stopEffects`. It applies to every fixture the effect runs on, or, with **Update the selected lights
  only**, splits off the selected ones and leaves the rest as they were.

---

## 7. Fixture Library

- **Native format:** Beacon JSON (versioned schema in `packages/fixtures`).
- **Importers** (all convert to native and are embedded in the venue when patched):
  - **Open Fixture Library (OFL):** a bundled snapshot plus "update library" from the OFL GitHub
    releases. Includes RDM IDs for auto-matching.
  - **GDTF** (`.gdtf` upload). Includes 3D models and wheel images for later 3D use.
    Downloading from GDTF-Share is a later feature, pending its access terms.
  - **QLC+** (`.qxf` upload).
- **Profile editor:** create from scratch, clone and edit, channel/capability editor, wheel editor,
  validation (overlapping ranges, footprint mismatch), and a **live test** that drives each channel on a
  patched test fixture.
- **RDM-assisted creation:** read the device's personalities and slot info (where supported) to
  pre-fill a profile.
- No proprietary console libraries (Vista, ETC, MA, Avolites) are imported.

---

## 8. Output, Input & RDM

### 8.1 Universes & Outputs
- Beacon universes (1…n) map to one or more **outputs**:
  - **sACN (E1.31):** multicast (default) or unicast, per-universe priority (default 100),
    source name, optional E1.31 sync, preview-data flag for preview streams.
  - **Art-Net 4:** unicast, or automatic (the stored mode `broadcast`): unicast to the nodes an
    Admin has mapped that listen to the universe (§8.1.1). Beacon never broadcasts by itself;
    broadcast is a per-universe choice, off by default. ArtSync is optional.
  - **USB DMX:** Enttec DMX USB Pro / Pro Mk2 (and protocol-compatible DMXking ultraDMX).
- A network interface can be selected per protocol. Keep-alive resend is supported for static universes.
- **Output monitor panel:** live channel values per universe, with highlighting of the fixture that owns each channel.
- **Output status (status bar).** The status bar at the bottom of the window shows a small
  indicator for each configured kind of output, in the order **USB DMX, Art-Net, sACN** (a kind with no
  output configured is not shown; with none at all the bar falls back to one "Output running" item).
  An indicator is a dot, the name and a state in words, so color is never the only signal:
  **sending** (a green dot that blinks once a second, no blink with reduced motion; Art-Net and sACN
  add the frame rate, "44 fps"; USB just says "Sending"), **idle** (grey dot: configured but nothing
  goes out, the engine is stopped or starting, or no universe is routed to it) and **error** (red dot,
  "Error", the tooltip carries the reason). It reads on the dark, dim and light themes.
  - *Measuring.* The network sinks (in the engine worker) report cumulative `packetsSent`, `errors`
    and `frames` with a timestamp about once a second (`output-stats`). The server keeps the latest two
    reports per transport and derives frames and packets per second from the difference. An output is
    `sending` when packets went out in the latest interval and its error counter did not grow, `error`
    when the counter grew (the text is the latest failure) or when the engine could not start, and
    `idle` otherwise, including when its reports stop for 3.5 s. A USB widget is `sending` while the
    engine runs and the widget is connected, `error` (with the reason) when it is not.
  - *Pushed.* The status is added to the existing `engine.stats` topic (about 1 Hz, plain scalars) as
    `output<Kind><Field>` keys (`outputArtnetState`, `outputArtnetFps`, `outputSacnCount`, ...; kinds
    `usb`, `artnet`, `sacn`; fields `count`, `state`, `fps`, `pps`, `error`), so no new topic or poll
    exists and `GET /status` carries it too. `@beacon/core` has the key names and the reader.
  - *Click.* With `output.configure` an indicator opens Setup > Output Settings; with only
    `show.view` it opens the Output Monitor panel; for a user whose layout an Admin locked (§10.3) it
    is a plain readout.

#### 8.1.1 Art-Net devices
Art-Net output follows discovery, but only for nodes an Admin has **mapped**: Beacon reads from each
mapped node which Port-Address every port listens to and sends that universe to the node by unicast.
**A node that is found but not mapped gets nothing**, and **Beacon never broadcasts by itself.** An
Admin can send any single port a different universe. **Beacon never changes a node** (it sends only
ArtPoll, ArtDmx and ArtSync, plus RDM when RDM is used; there is no ArtAddress).

- **Mapped nodes.** A newly discovered node is *not mapped*: Beacon lists it and sends it nothing,
  so a node another controller drives (a DMX kiosk, say) is never taken over. An Admin maps it
  (`artnet.mapNode`) or unmaps it later (`artnet.unmapNode`; the node stays in the list and its
  port overrides are kept but do nothing). A mapped node is sent to **also while it is offline, at
  its last address**, with no fallback to broadcast; Beacon keeps the last ports each mapped node
  reported (in the system database), so it is sent to again right after a restart, before it has
  answered, and shows as offline until it does. **Forget** removes a node from the list and unmaps
  it; if it is discovered again it is not mapped. Controllers, configuration tools and this
  computer cannot be mapped. Stored in the system database (table `artnet_mapped_nodes`, keyed by
  MAC address like overrides): undoable, audited, `output.configure`, UI-only under Show Lock, not
  offered over MCP. A node that already had a port override when this was added (0.29) starts out
  mapped; every other node must be mapped once.
- **Names.** Some nodes cannot be named from their own software, so an Admin can give any node a
  name in Beacon (`artnet.setAlias`, `output.configure`, undoable, audited, UI-only under Show
  Lock, not offered over MCP; empty removes it). It is shown instead of the node's own name in the
  Art-Net devices window, the flags and the offline alert; the node's own name stays in its details
  ("Name on the node"). Stored in the system database (table `artnet_aliases`, keyed by MAC like
  mapped nodes), so it is kept while the node is away and also for a node that is not mapped. The
  node itself is never changed.

- **Discovery.** The server sends **ArtPoll** every 3 seconds while Art-Net output is in use
  (automatic node routing on and an enabled universe with an Art-Net output) or a client watches the
  `artnet` WebSocket topic (the Art-Net Devices panel). Otherwise it sends nothing. ArtPoll goes to
  the broadcast address of each Art-Net output interface (of every non-loopback interface when an
  output names none, or there is no output). Replies from one device (one per bind index) are merged
  into a single device keyed by MAC address (IP address when the node reports none); its ports are
  numbered 1.. across the binds. A device is **offline** after 4 polls without a reply (one missed
  reply changes nothing) and is kept in the list, with its last known ports, until it is forgotten.
  Routing uses the devices heard since polling started, and the mapped ones whether or not they
  have answered.
- **Port-Address.** A Beacon universe is sent as Port-Address universe minus one, unless its output
  sets its own `portAddress`. The same mapping is read backwards for discovery and overrides: a
  node port's universe is the lowest universe whose Art-Net output sets the port's Port-Address,
  else the Port-Address plus one. The page shows the Port-Address as `net:sub-net:universe` too.
- **Which ports are sent to automatically.** Mapped nodes only (online or not); output ports that carry DMX only
  (not input ports, not ports switched to sACN, not other protocols); never a device of style
  **StController** (0x01) or **StConfig** (0x05), and never this computer (any address of its own
  interfaces). Beacon sends only universes that have an enabled Art-Net output: a node asking for
  another universe never starts it.
- **Routing rules.** What can differ is decided per (IP address, Port-Address), which is all an
  ArtDmx packet names. Each pair gets its data from the first of:
  1. an **override** of one of its ports (the lowest numbered overridden port wins);
  2. the **unicast** outputs that list the address, exactly as configured (interface, custom
     `portAddress` and UDP port included);
  3. **discovery**: one universe whose automatic output uses that Port-Address and whose interface
     reaches the node (an output with no interface reaches every node). Of several, an output that
     sets that `portAddress` itself comes before the default mapping, then the lowest universe, then
     the output bound to an interface.

  The same data never goes twice to one IP address and Port-Address: a node that a unicast output
  already covers is not added again by discovery.
- **Automatic outputs** (mode `broadcast`), per output:
  - sends by unicast to the mapped nodes rule 3 gave it, and **nothing else**: with no mapped node
    that listens to it, the universe is not sent at all, also right after the server starts;
  - **Also broadcast this universe** (`broadcast` on the Art-Net output, default off) is the only
    way Beacon broadcasts, for receivers that cannot be discovered (some software receivers and
    monitors). It broadcasts the universe as configured, to every node, mapped or not, whatever
    discovery finds, and needs no discovery.
- **Unicast outputs are honored as configured.** They are never extended to other nodes, never fall
  back to broadcast, and keep being sent to an offline address. The one exception is an override
  that takes over the same IP address and Port-Address (the page says so).
- **Port overrides.** An Admin sets "send universe N to this port instead". Beacon sends universe
  N's data by unicast to the port's IP address as the Port-Address the port listens to, through an
  Art-Net output of universe N that reaches the node (an automatic one before a unicast one, one
  without a custom UDP port before one with); nothing is added when a unicast output of N already
  sends exactly that. The node's own universe is not sent to that IP address and Port-Address, and
  its automatic output is not broadcast while nothing else takes it. Ports of one node that listen
  to the same Port-Address cannot get different universes (`artnet.setOverride` refuses with a
  conflict; if the node is re-addressed so that two overrides collide, the lowest port wins and the
  page says so). If universe N has no Art-Net output (or none that reaches the node) the port gets
  **nothing** until it does; the page says so and offers **Add an Art-Net output** (not added by
  itself: starting to transmit a universe is the Admin's decision, and the override dialog has the
  box checked by default). The override of a node that is not mapped does nothing; a mapped node that
  is offline keeps its override, sent at its last address.
  - Stored in the server's system database with the output configuration (table `artnet_overrides`),
    keyed by the node's **MAC address** (IP address only for a node that reports none), bind index
    and port slot, so it survives a change of IP address, restarts and forgetting the device.
    Commands `artnet.setOverride` and `artnet.clearOverride`: `output.configure`, undoable,
    audited, UI-only under Show Lock like other configuration, not offered over MCP.
- **Switch.** Output Settings > Art-Net routing > **Send Art-Net to mapped nodes automatically**
  (`artnetDiscovery` in the output configuration, default **on**). Off: only unicast outputs and
  outputs that broadcast send, overrides are kept but not applied, and discovery runs only while
  the window is watched. A `PUT /outputs` that omits the field turns it on.
- **Runtime changes** reach the running output between two frames: no restart, no gap, and packet
  sequence numbers continue. The send path allocates nothing per frame.
- **Upgrading** to 0.29 or later: existing automatic Art-Net outputs stop broadcasting and send
  only to mapped nodes, so **after the upgrade no node gets Art-Net until it is mapped** (Setup >
  Art-Net devices; the status bar says "No Art-Net nodes mapped"). A receiver that cannot be
  discovered needs **Also broadcast this universe** on its output, or a unicast output. Nodes that
  already had a port override are mapped by the upgrade.
- **Page.** A port shows its universe, and the Beacon universes that reach it and how (override,
  unicast, automatic, broadcast). An overridden port reads **"Override: universe 17 · Node:
  universe 1"**, carries an "Overridden" badge and a double bar (not color alone), and has **Clear
  override**. Overrides of ports that are not on the network are listed with Clear override.
- **Flags** (short sentences, with one-click fixes where one exists):
  - *port not fed*: a DMX output port gets nothing (add an Art-Net output, or add the node to the
    universe's unicast output);
  - *universe not heard*: a unicast output to a node none of whose ports listens to it;
  - *duplicate output* (notice): two ports output a universe Beacon sends;
  - *node offline*: a mapped device, or one a unicast output sends to, has stopped answering (or no
    device answers at a unicast address). Nothing is flagged for a node that is not mapped: it is
    not sent to on purpose;
  - override problems: no Art-Net output, not reachable, collides with another port's override; and
    notices when it also applies to a port sharing the address or replaces a unicast output.
- **Permission:** `output.configure` for the topic, the panel, the commands and the endpoints.
- **Window.** **Art-Net Devices** opens as a wide window over the page, with room to view and manage
  the list: from the **Setup** menu, from Setup > Output Settings > Art-Net nodes, and from the
  status bar. It lists the nodes that are **not mapped** first (with a **Map** button each), then
  the **mapped nodes** (**Unmap**), then other devices (controllers, this computer). The panel is
  still registered (a saved layout that has it keeps working) but is no longer on the Patch page.
  Every node is a **collapsible card**, all collapsed when the window opens: collapsed shows the
  online light, name, address, badges, last seen and the Map/Unmap button; opened shows the name in
  Beacon, the ports with what Beacon sends each, the details and Forget.
- **Status bar.** Next to the output indicators, when Art-Net output is configured: **"x of y
  Art-Net nodes online"**, counting the mapped nodes, red when x is not y (and "No Art-Net nodes
  mapped" in red while none is); and, when nodes were found that are not mapped (controllers and
  this computer do not count), a red **"n nodes not mapped"** flag. Both open the window, the flag
  scrolled to the nodes that are not mapped with the first one focused; with `output.configure`
  only, a plain readout otherwise. The counts are `artnetNodesMapped`, `artnetNodesOnline` and
  `artnetNodesUnmapped` in `engine.stats` (and `GET /status`).
- **Offline alert.** When a **mapped** node that was online drops offline, a red pop-up appears
  above the Art-Net item in the status bar, reading "<name> went offline" (the name in Beacon,
  else the node's; several nodes are listed together). A red wave keeps passing across its
  background (the sweep of the "set" mark on the Effects and Fixture Controls tabs; steady red with
  reduced motion). It stays until the user clicks it (which also opens the Art-Net devices window,
  unless the layout is locked) or its X, also if the node answers again meanwhile. A node that has
  not answered since the server started, or is not mapped, raises nothing. Shown to users with
  `output.configure` (it follows the `artnet` topic, which needs that permission).

- **sACN/Art-Net input**, mappable to:
  - A merge source (HTP/LTP/priority) so an existing console can feed Beacon.
  - Triggers (channel value thresholds → commands).
  - Visualization of external sources (useful later for the 3D view).

### 8.3 RDM
- Transports: **Art-Net (ArtRDM / TOD)** and **Enttec DMX USB Pro**. RDMnet (E1.33) is future work.
- Features: discovery; device list with manufacturer/model/label; **identify**; set DMX start address;
  change personality (mode); set device label; read sensors, status messages, lamp hours and software version.
- **Auto-match** discovered devices to library profiles by RDM manufacturer and model ID.
- **Patch from RDM:** create fixtures from discovered devices at their current addresses, or
  re-address devices to match Beacon's patch.

---

## 9. API

Base path: `/api/v1`. JSON throughout. The OpenAPI spec is served at `/api/v1/openapi.json` and
interactive docs at `/api/docs`.

### 9.1 Authentication
- **UI sessions:** user + PIN/password login creates an HTTP-only session cookie.
- **API tokens:** created by an Admin, each bound to a role (or custom permission set), sent as
  `Authorization: Bearer …`. Used by integrations, Companion and MCP clients. A token never has more
  than its creator has now: it follows a role change, does not work while that account is disabled,
  and is revoked when the account is deleted.
- **Uploads** are refused before the body is read when the caller is not signed in or lacks the
  permission; only upload routes accept more than 1 MB.
- **Network binding:** `localhost` only by default. The Admin enables LAN access explicitly (needed for
  phones/tablets and other machines).
- **HTTPS (optional):** the `network.https` setting (default off, applied on restart). HTTP and HTTPS
  share the port: the first byte of a connection tells them apart. The server machine itself may keep
  using HTTP; for everyone else pages redirect to HTTPS and API, WebSocket and MCP requests over HTTP
  are refused (403). Beacon makes its own authority (`<data>/tls/`, 10 years, limited by name
  constraints to private addresses and local names) and signs a certificate for this computer's names
  and addresses with it, renewed when those change or it is about to end. Devices that install
  `GET /tls/ca.crt` (public) see no warning; `GET /tls` gives its state and fingerprint.
  `BEACON_TLS_CERT` and `BEACON_TLS_KEY` (PEM files) use a certificate of your own and turn HTTPS on.
  If it cannot be set up the server starts over HTTP and says why. The session cookie over HTTPS is
  `beacon_session_https` (`Secure`).

### 9.2 Resources (REST)

| Resource | Endpoints |
|---|---|
| Shows | `POST /shows/vista`, `/shows/vista/{source}/check` and `/import` (`show.manage`, §4.1), `POST /shows/import` (`show.manage`: the body is a `.beaconshow` file; `?venue=copy\|existing`), `GET/POST /shows`, `GET/PATCH/DELETE /shows/{id}`, `POST /shows/{id}/open`, `/duplicate`, `GET /shows/{id}/export` (`show.manage`: a `.beaconshow` file, a zip of `show.sqlite`, `venue.sqlite` and `manifest.json`, copied with SQLite's online backup so the open show exports while in use), `GET /shows/{id}/parts` and `POST /shows/parts` (what `show.importParts` can bring in from a show here or an uploaded file) |
| Venues | `GET/POST /venues`, `GET/PATCH/DELETE /venues/{id}` |
| Snapshots | `GET/POST /shows/{id}/snapshots`, `POST /shows/{id}/snapshots/{sid}/restore` |
| Profiles | `GET/POST /profiles`, `GET/PATCH/DELETE /profiles/{id}`, `POST /profiles/import` |
| Library | `GET /library/search?q=`, `POST /library/update` |
| Fixtures | `GET/POST /fixtures`, `GET/PATCH/DELETE /fixtures/{id}`, `POST /fixtures/bulk` |
| Groups | `GET/POST /groups`, `GET/PATCH/DELETE /groups/{id}` |
| Presets | `GET/POST /presets`, `GET/PATCH/DELETE /presets/{id}` |
| Preset categories | `GET /preset-categories` (changes through the `presetCategory.*` commands) |
| Cuelists | `GET/POST /cuelists`, `GET/PATCH/DELETE /cuelists/{id}`, `POST …/duplicate`. In every cuelist and cue address `{id}` and `{cueId}` are the id or the number (`/cuelists/1/cues/2.5`) |
| Playing cuelists | `GET /cuelists/{id}/playback`, `POST /cuelists/{id}/go`, `/back`, `/pause`, `/resume`, `/release`, `POST /cuelists/{id}/cues/{cueId}/go`, `PUT /cuelists/{id}/master`, `POST /playback/release-all` (`playback.run`; examples in `docs/API.md`) |
| Cues | `GET/POST /cuelists/{id}/cues`, `GET/PATCH/DELETE /cuelists/{id}/cues/{cueId}`, `GET …/state` |
| Effects | `GET/POST /effects`, `GET/PATCH/DELETE /effects/{id}` |
| Outputs | `GET/PUT /outputs`, `GET /outputs/nodes` (discovered) |
| Art-Net devices | `GET /outputs/artnet/devices` (snapshot: devices, ports, flags), `POST /outputs/artnet/poll`, `POST /outputs/artnet/assign` (`mode: beacon`, `beacon-remove` or `add-output`), `DELETE /outputs/artnet/devices/{id}` (forget). Overrides: the `artnet.setOverride` and `artnet.clearOverride` commands. All need `output.configure` |
| RDM | `POST /rdm/discover`, `GET /rdm/devices`, `GET/PATCH /rdm/devices/{uid}` |
| Surfaces | `GET/POST /surfaces`, `GET/PATCH/DELETE /surfaces/{id}`, `GET /surfaces/devices` |
| Layouts | `GET/POST /layouts`, `GET/PATCH/DELETE /layouts/{id}` |
| Users/Tokens | `GET/POST /users`, `…/{id}`, `GET/POST /tokens`, `DELETE /tokens/{id}` |
| Audit | `GET /audit?since=&actor=` |
| Connected apps | `GET /apps`, `GET /apps/me/macros-in-use`; the `app.announce` and `app.setDirection` commands (§12.2) |
| Commands | `POST /commands/{name}` (see §9.3), `GET /commands` (registry listing) |

All mutating requests are commands under the hood and are undoable where applicable.

### 9.3 Command Set (initial)

Commands are dot-namespaced. Each has a zod schema, a permission, an "undoable" flag and a
description (used for OpenAPI, MCP and surface binding).

- **Playback:** `cuelist.go`, `cuelist.back`, `cuelist.jump`, `cuelist.release`, `cuelist.releaseAll`,
  `cuelist.setMaster`, `master.grand.set`, `master.blackout.toggle`, `tempo.tap`, `tempo.set`
- **Selection & Live values (the `programmer.*` commands):** `selection.set`, `selection.add`, `selection.clear`, `selection.next`,
  `selection.prev`, `programmer.setAttribute`, `programmer.setValues` (merge a whole set of per-fixture values and effects into Live: what pasting into Live does), `programmer.applyPreset`, `programmer.highlight`,
  `programmer.clear`, `programmer.setMode` (live/blind, API tokens only)
- **Recording:** `cue.record` (the caller's staged values into a cue; used by the AI assistant, which clears its workspace afterwards unless `clearProgrammer: false`), `cue.update` (`valuesPatch`, `effectsPatch` and `stopEffectsPatch` change only the values and effects they name), `cue.pasteValues` (merge per-fixture values and effects into cues in one undo step: what pasting fixture settings does), `cue.delete`, `cue.move`, `cue.setMode`,
  `cue.setTiming`, `cue.setValues` (set or release attribute values of some fixtures inside one cue; the edit target, §5.4), `cue.setEffect` / `cue.removeEffect` (one effect that plays in a cue, from that cue on, for all or some of its fixtures; §6), `cue.paste` (several cues added and/or changed in one undo step), `preset.record`, `preset.recordFromOutput` (the current values of Live, before the masters, or of a given cue; selected or all fixtures, chosen value types; §4.6), `preset.update`, `preset.duplicate`, `presetCategory.create` / `.update` / `.reorder` / `.delete` (admin, `show.manage`), `group.record` (and `group.create`, `group.update`, `group.duplicate`, `group.delete` with nested members, `group.iconPlace`, `group.iconMove`, `group.iconRemove`, §4.4), `effect.create`, `effect.update`
- **Patch:** `fixture.add`, `fixture.patch`, `fixture.unpatch`, `fixture.move`, `fixture.update`,
  `fixture.delete`
- **RDM:** `rdm.discover`, `rdm.identify`, `rdm.setAddress`, `rdm.setPersonality`, `rdm.setLabel`
- **Limits:** `limit.create`, `limit.update`, `limit.delete`, `limit.reorder`, `masterLimit.set`,
  `compliance.fix`, `compliance.accept`, `compliance.unaccept`, `preset.approve`,
  `preset.unapprove` (`limits.manage`; not offered to MCP clients). `GET /limits`, `GET /compliance`,
  `GET /compliance/activity` and `POST /limits/preview` read them (§4.8)
- **System:** `undo`, `redo`, `show.lock`, `show.unlock`, `snapshot.create`, `show.open`
- **Administration:** `user.create`, `user.update`, `user.delete`, `user.setPin` and
  `role.setPermissions` (`users.manage`), `token.create` and `token.revoke` (`integrations.manage`),
  `settings.update` (`system.settings`). The REST routes for these run the same commands, so they are
  audited, rate-limited and listed in `GET /commands`. PINs, passwords and token secrets are
  declared as secret fields: they never reach the audit log or `show.changes` events. There is no
  separate `audit.view` permission; reading the audit log (`GET /audit`, the `audit` topic) needs
  `users.manage`.
- **Layouts:** `layout.save`, `layout.delete` (`layout.edit`; a user's own layouts, API tokens have
  none), `layout.publish`, `layout.unpublish` (`layout.publish`; one default per role). Layouts are
  opaque JSON (max 512 KB). `users.layoutLocked` stops a user changing their own layouts.
- **Operator:** `playback.restoreHouseLook` (`playback.run`) releases every cuelist over
  `playback.restoreHouseReleaseSec` and jumps to the venue's house cue. `playback.confirmReleaseAll`
  and `playback.confirmRestoreHouse` are settings the UI uses to decide whether to ask first.
- **Show deletion:** `show.delete` refuses the open show (CONFLICT) unless `force: true`, which
  closes it first (releases playback, unloads the program).

**Show Lock policy.** While locked, a command is refused with `SHOW_LOCKED` when it affects live
output or edits the show and the caller is not the UI (`via: 'ui'`). Control surfaces and API tokens
(such as Companion) may still run playback commands; AI assistants (MCP) may not. Administration commands count as show edits, so they are UI-only while locked.
Never blocked: reads, `app.announce`, `show.lock`, `show.unlock`, `snapshot.create`, `layout.*` (personal workspace
preferences) and `playback.restoreHouseLook` (the operator's "get the house lights back" action).
MCP clients can lock but cannot unlock. `GET /show-lock` (also `/status`) tells who locked it and
when; the change is pushed as `settings` events (`showLock`, `showLockedBy`).

### 9.4 WebSocket

`GET /api/v1/ws` with a session cookie or `?token=`.

```jsonc
// client → server
{ "type": "subscribe", "topics": ["playback", "show.changes", "output:1-4", "state:fixtures", "rdm", "artnet", "audit"] }
{ "type": "command", "id": "c1", "name": "cuelist.go", "input": { "cuelistId": "…" } }
// server → client
{ "type": "result", "id": "c1", "ok": true, "output": { … } }
{ "type": "event", "topic": "playback", "data": { "cuelistId": "…", "activeCue": "5", "progress": 0.42 } }
{ "type": "event", "topic": "show.changes", "data": { "entity": "cue", "op": "update", "ids": ["…"], "actor": { … }, "patch": [ … ] } }
```

- `show.changes` sends JSON patches so every client (other monitors, other users) stays in sync live.
- `state:fixtures` streams resolved fixture attribute state (≤ 30 Hz) for visualizers. Per fixture it carries intensity, color, pan/tilt and, where the profile has the channels, the beam fields `zoom` (0 narrow .. 1 wide), `strobeHz`, `shutterClosed`, `gobo` (`{wheelId, slotIndex, rotationDeg?, spinHz?}`), `prism` and `iris` (closed fraction), all omitted at their defaults. Cue state previews use the same derivation.
- `output:N` streams raw DMX for the output monitor. `GET /outputs/{universe}/values` returns the
  current 512 values once.
- `artnet` pushes the Art-Net device snapshot (§8.1.1: devices, ports, flags) on every change and
  after every poll (`output.configure`). Subscribing starts the polling; the last unsubscribe stops it
  unless Art-Net output is in use (§8.1.1).
- `limits` tells a person what a limit did to their own changes (§4.8), and whoever runs playback what
  it did to those of a console.
- `cue.events` tells when a cue started, completed its fade or was released, with `by`: whose command
  caused it, or null for a follow, a link or auto play. `direct` says it was started by Back or by
  going straight to it. A program that also plays cues skips its own.
  `integrations/dotnet-client` is a client for C# apps.
- The `playback` topic also carries `{ "type": "masters", "grandMaster": 1, "blackout": false }`
  events (the current values arrive right after subscribing).

### 9.5 Undo/Redo
- **Per user, per show.** Your undo only reverses your own changes, never another user's or an AI
  token's. Histories are kept on the server, so they survive browser refreshes. Each API token
  (including MCP) has its own history.
- Each undoable command stores an inverse patch. If someone else has changed the same data since,
  undo applies the inverse to the current value and warns the user.
- Playback commands (GO, faders) are not undoable. Data edits are.
- A command can ask for **coalescing**: consecutive calls by the same actor with the same key within
  a short window become one undo step. A fader or pad drag that edits a cue (`cue.setValues`, 1 s
  window, keyed by cue, fixtures and attributes) is therefore one step, and undoing it restores the
  cue as it was before the drag.
- **Undo groups:** a client can send `X-Beacon-Undo-Group` (1-64 letters, digits, `-`, `_`) with
  command calls; undoable calls with the same group within 10 s become one undo step, even across
  different commands, and the step's summary names each of them. The 2D plan sends one group per
  gesture, so a drag that moves fixtures, room objects and group icons is undone at once.
- **Ctrl+Z** (Mod+Z; redo Shift+Mod+Z or Mod+Y) works in the programming panels and, while a cue is
  the edit target, in Fixture Controls and the 2D plan (also with focus on a fader, a checkbox or a
  colour input; only a text field keeps the browser's own text undo). Live values are not on the
  undo history, so with Live as the target the key is left alone there.

### 9.6 Concurrent Editing
- **Last write wins, with live sync.** All sessions receive `show.changes` events and update instantly.
- **Change notifications (v1, simple):** when another user, token or AI changes data that a session is
  currently looking at (an open cue sheet, cue editor, preset pool, patch panel, etc.), that session
  shows a toast: *"Sarah updated Cue 5 in Worship Set"* / *"AI assistant recorded Cue 12"*. Each
  `show.changes` event carries the actor and affected entity IDs. The UI compares these against the
  entities shown in the open panels.
- **No stale answers:** a change event (and the refetch after one's own command or after a
  reconnect) also supersedes requests already on their way. A request sent before the change that
  is still loading for the first time, or whose panel is no longer on screen, is cancelled so the
  data is asked for again; its old answer is never kept as current. Every panel gets this from the
  shared query cache (`api/query-client.ts`). A pushed value that holds a whole answer (the
  consoles waiting to be set up, Art-Net devices, Live) likewise cancels the request on its way.
- **Revisit later:** tune this behaviour, e.g. grouping or throttling bursts of changes,
  per-user notification preferences, highlighting changed cells, soft "someone else is editing this
  cue" presence indicators, and whether conflicting edits should prompt instead of silently winning.

---

## 10. User Interface

### 10.1 Workspace & Layout
- **Pages.** The workspace is a few top-level **pages**, chosen with prominent tabs at the left of the
  top bar, beside the menu bar: **Patch · 2D · 3D · Consoles · Custom**. Each page is a dockview
  workspace of its own with its own layout, so changing one never changes another. The page is in the
  URL hash (`#/patch`, `#/2d`, `#/3d`, `#/consoles`, `#/custom`): a bookmark, a reload and a new window
  open the page the hash names, and the browser's back button steps between pages. **Ctrl+Alt+1 to 5**
  (⌘+Option on a Mac, rebindable in the Shortcuts dialog) go to a page; Ctrl+1 to 9 are not used because
  browsers keep them for their own tabs. A page is built the first time it is shown and then stays mounted
  (hidden), so scroll positions, selections, a half-typed value and the panels' own state are still there
  when the user returns; DMX output and playback never depend on which page is shown.
- **Main panels.** Every page but Custom has a **main panel** that makes the page what it is: `patch`
  on Patch, `plan2d` on 2D, `visualizer3d` on 3D, `surfaces` (control surfaces) on Consoles. The main
  panel starts with about three quarters of the width, can be resized and moved inside its page, and
  **cannot be closed**: its tab has no close button, and if it is missing from a layout (an old or damaged
  one, or something closed it by code) it is added again as a tab of the active group. Every other panel
  can be added, moved and closed. Custom has no main panel.
- **Default page layouts.**
  - **2D:** a left column of about 75% with the **Cuelists** panel on top (about 30% of the height) and
    the 2D plan below it, in the style of a lighting console's plan view, and a right column of about 25%
    with Fixture Controls above the Playback masters. **3D** is the same with the 3D visualizer as the main
    visual.
  - **Consoles:** the control surfaces manager at about 75%, with the Playback masters and, as a tab, the
    Output Monitor beside it. The manager lists every configured surface with its connection status
    ("2 of 3 connected"), so what is attached is visible at a glance; adding, mapping and MIDI learn
    happen here (they used to be in the Settings window, and Setup > Control Surfaces now goes to this
    page).
  - **Patch:** the patch table (universe tabs and a grid of the patched fixtures) at about 70%, the
    selected fixture's details under it, and the Fixture Library and (with `output.configure`)
    Art-Net Devices as tabs of a column of about 30%. Adding fixtures is a **popup** (§10.2), not a
    panel of this page; the Add Fixtures panel is still registered and in Add panel for anyone who
    wants it docked. A panel that does not exist in this build is left out and the rest stays
    connected.
  - **Custom:** the free-form workspace of before pages existed. It starts as the role's classic layout
    (§10.3), and a user who had a layout keeps it here.
- **The Cuelists panel on 2D and 3D has no outer tab.** While the Cuelists panel is alone in its group the
  group is drawn without the dockview tab header, so the panel's own **LIVE** and cuelist tabs are the
  top-level tabs of that area (the header used to repeat the name of the selected cuelist). Dragging
  another panel into the group brings the header back so the tabs can be switched, and it goes away again
  when that panel leaves. The group stays resizable.
- **The top bar.** From the left: the Beacon logo and name, the menus (§10.4), the **page switcher**,
  then at the right **Show unlocked / Show locked** (the Show Lock button says which it is, §11.4), the
  **console alert** (below), the layout undo/redo, Add panel, Layout and the user menu. The page
  switcher is **centered between the end of the Help menu and the start of Show Lock** (a three-part
  grid: the middle column takes the space between the two ends and centers the pages in it) and nothing
  overlaps at 1024, 1366 or 1920 px wide, also with the console alert showing. When the window gets
  narrower things give way in this order: below 2100 px the icons of pages other than the one shown and
  some space between the menus; below 1900 px the show name (the Shows panel has it too); below 1680 px
  the labels of Add panel, Layout and the user button; below 1500 px the zoom percentage (− and + stay)
  and some space inside the buttons (they stay 44 px); below
  1340 px the labels of the other pages; below 1240 px the name beside the logo and all page labels
  (pages are icons with the name as tooltip and for screen readers; the page shown keeps its
  underline); and only below 1024 px the bar scrolls sideways.
- **Console alert.** A person with `surfaces.configure` sees a **bell with a count** to the right of
  Show Lock when a MIDI controller is plugged in that is not set up. The server keeps the list
  (`GET /surfaces/pending`, pushed as `{ type: 'pending' }` events on the surfaces topic, so there is no
  polling in the browser): a device's input and output ports are paired by name, a device that any
  surface already uses is not listed, system ports ("Midi Through") are ignored, and the matching
  built-in template is suggested. The bell's popover lists each device ("APC mini mk2 · not set up") with
  **Set up**, which opens the Consoles page and its add-surface dialog already holding the port and the
  template, and **Dismiss**, which remembers the device by port name in the system setting
  `surfaces.ignoredPorts` (`PUT /surfaces/pending/ignore`). Dismissed devices are listed under
  **Ignored devices** on the Consoles page, each with an undo. A short toast says when a device first
  appears. Without `surfaces.configure` the bell is not shown at all. The real MIDI driver looks again
  for ports every few seconds, and backs off for 30 s after a failure to open the system's MIDI
  (a server with no ALSA keeps quiet).
- **Layouts:** saved per user **per page**, plus named layouts. "Save layout as" names the page being
  shown, and a named layout is offered on that page only. Admins publish default layouts per role.
  - *Stored format (version 2):* the working layout is one document, `{ version: 2, pages: { <page>:
    <layout> }, activePage }`, saved on the server (or in the browser without an account) with the
    existing autosave. A page with no entry has not been changed from its default. A layout saved before
    pages (version 1, one snapshot) is read as the **Custom** page and the user starts on it, so nothing
    is lost; it is written in the new format with the next change.
  - **Changed built-in layouts.** A saved page records the revision of the built-in layouts it was
    saved under (`defaultsRev`; none means 1). When a built-in layout changes, a page saved under an
    older revision is brought along when it is loaded, but only where the user never arranged it.
    Revision 2: the Patch page lost its Add Fixtures tab, so an Add Fixtures panel that sits as a
    background tab beside the Library alone is closed; one in front, in a group of its own or with
    other panels is left as the user has it.
  - **Layout menu:** *Reset this page to default* (the published layout of the role for that page, else the
    built-in one; other pages are untouched), save, switch, rename and delete named layouts of the page,
    and publish. **Add panel** adds to the page being shown (as a tab of the active group). A **right-click on a group's header** (its tabs or the empty space beside them) opens **Add panel ›** with every panel the user may open: the panel joins that group as a tab, and a panel that can be open only once moves there. Not with a locked layout, nor on the header-less Cuelists group. **Undo/redo of the layout** (Ctrl+Alt+Z) has
    a history per page. Pop-out windows work from every page, and a page's pop-outs are saved with it.
  - **Shared layouts (whole workspace).** The Layout menu lists **layouts** that hold every page and
    the pop-out windows with the screen each is on. They are stored on the server (`scope: shared`,
    no owner), so every user sees them and any computer can load one: *Save as new layout…*, *Save
    changes to "X"*, rename and delete need `layout.edit` (and an unlocked layout). Loading one
    rearranges the pages that are open and the rest follow when they are shown. Where a pop-out's screen
    is not there the window opens on the main screen (the multi-monitor rule below).
  - **The layout stays on the computer.** The working layout is kept **per user and per computer**
    (`computerId`, an id the browser makes up once and keeps in `localStorage`; the working layout of
    before computers had one seeds a computer that has none), and it records the shared layout it was
    loaded from (`sharedId`). The layout last loaded on a computer therefore stays through a browser
    restart and a reboot until another one is chosen, and two computers signed in as the same user
    do not overwrite each other. The older per-page layouts are still there, renamed *Save this page
    as… / Rename page layout / Delete page layout*.
  - **A layout that cannot be loaded is never overwritten.** While the server cannot be reached the page
    waits and keeps asking. If the server answers with errors (asked 4 times), the default layout opens
    with a message, and changes to it are not saved until a shared layout is loaded or the page is
    reloaded.
  - **Unsaved changes are flagged.** When the arrangement differs from the shared layout loaded on this
    computer, the Layout menu button shows an amber dot, the loaded layout is marked *(changed)* in the
    menu, and the status bar says *Layout: X (unsaved changes)*. "Differs" compares which panels are
    in which groups, how the splits are shared (to 5%, so resizing the window is not a change), and the
    pop-outs with their screens; the selected tab, titles, panel settings and pixel sizes do not count.
    Loading another layout while there are unsaved changes asks first.
  - **Roles and locked layouts.** A page is shown only to a user who may use its main panel: Patch, 2D
    and 3D need `show.view` (editing the patch is guarded separately, so a viewer sees Patch read-only),
    Consoles needs `surfaces.configure`; Custom is always there. A published role layout holds every
    page the Admin had open plus the page they published from; it is the starting layout of each page for
    users of that role who have none of their own. A user whose layout is **locked** (§10.3) gets no page
    switcher at all: they see the single published page, with its layout, and cannot change it (the
    Service layout of an Operator is the Custom page). Show Lock is unaffected.
- **Multi-monitor:** in Chrome/Edge, the Window Management API saves and restores which screen each
  pop-out window lives on. Other browsers fall back to manual placement.
- **Theme:** dark by default for booth use, with a dim/"stage-dark" mode and a light mode. Touch-friendly
  hit targets (≥ 44 px) in Operator layouts.
- **Control sizes:** with a mouse, buttons inside panels are 36 px tall and dense controls 30 px, so
  single-line buttons don't waste space. On a touch screen (coarse pointer) both are 44 px. The top
  bar, Playback and Service keep 44 px everywhere because they are operated live.
- **Interface zoom:** a − 100 % + control in the top bar scales the whole interface of the main window
  (panels, dialogs and menus), from 50 % to 200 % in browser-like steps. Clicking the percentage
  (shown from 1500 px wide) goes back to 100 %. The zoom is remembered in this browser. Pop-out windows use the browser's own zoom.
- **Keyboard:** configurable shortcuts (GO = Space by default in Operator mode, Pause / resume = P).
- **Setup guide:** opens once after the first Admin is created, and from Help for anyone who manages
  shows, outputs, settings and users. Its steps are a venue and show (or a show file to import), how
  the lights are connected, adding lights from the library, a test that flashes each patched light
  with Highlight, network access and a first Operator. Every step can be skipped and is applied when
  its Next button is pressed; nothing flashes until the person starts the test.
- **Menu bar and Settings window:** screens that are used rarely and never beside other panels
  are not panels. A desktop-style **menu bar** at the left of the top bar (see §10.4) opens them
  in a modal **Settings window**. Panels are for what a person keeps on screen while working. The menu
  bar and the Settings window are global: they are the same on every page.

### 10.2 Panels

| Panel | Purpose |
|---|---|
| **Patch** | The main panel of the Patch page: fixtures by universe. **Grid** view (default): one tab per universe in use (with a fixture count and a conflict mark), a 32 x 16 grid of the 512 addresses, and a "Not patched (N)" list. Hovering a cell outlines the whole fixture; click selects it (the shared fixture selection); Ctrl/Shift-click selects several. There is **no selection bar**: the count is in the toolbar ("N fixtures · M selected") and in the Fixture Details title, **Patch selected...** (re-address several fixtures one after another), **Renumber...** and **Delete** are in the toolbar, Delete asks first and is also the Delete key, and the selection is cleared with Esc, a click on blank space, or Fixture Details' **Clear selection**. **Esc** clears the fixture selection from anywhere on the page, except while a dialog or menu is open or a text field has focus (they take the key first; a list of results inside a panel does not count as a menu). A **click on blank space** also clears it: the panel's padding, the margins and gaps of the universe grid, the empty part of the list below its rows, the empty strip beside the tabs. It does not clear when the click is on a control, a tab, a column or section heading, a fixture, row or cell, on a scrollbar, with Ctrl, Shift, Alt or Meta held, or when a drag or text selection ends on blank space. Double-click or Enter opens the edit dialog; arrow keys move between fixtures; Delete asks before removing. Admins drag a fixture (or an unpatched one, or a Library type) to a new start address: while dragging, **every address the fixture would take is outlined** (in the mode the drop would use), green when it fits and red with the reason when it does not (past 512, or on top of another fixture, which is named); a drop never moves or clamps anything, it is refused. **Right-click** a fixture (cell, list row or unpatched entry) opens the fixture menu (§5.4). A **double-click on a free cell opens the Add fixtures popup** at that universe and address (a single click sets the address of the popup or panel when one is open). Overlapping addresses are marked. **List** view: the spreadsheet-style fixture list with inline editing and conflict highlighting. Without `patch.edit` the grid is read-only |
| **Fixture Details** | Follows the selection: number, name, profile, mode, universe and address range, footprint, channel list (offset, absolute address, attribute, category), tags, position and RDM device. **Delete** is in the bottom bar, at the lower left, opposite **Save** (a danger button; `patch.edit`; asks first, and with several selected deletes them all). There is no Edit button: the fields are the editor, and their changes are **staged**. **Save** (lower right, with **Revert**) applies everything staged as **one** `fixture.update` (name, number, tags, mode and address together, one undo step); a small **Unsaved changes** marker shows while something is staged. A taken number, an address that overlaps another fixture or runs past 512 shows under its field at once (red, `aria-invalid`, Save disabled); a refusal from the server shows on the field and the changes stay staged. Enter in a field saves. With several fixtures selected it shows a summary and the bulk fields (tags, and mode when they share a type), staged and saved the same way (one `fixture.update` for all). With none it explains what to do. Without `patch.edit` it is the same layout with the fields disabled and no Delete, Save or Revert, only "Read only". **Leaving with unsaved changes** (selecting another fixture or several in the Patch grid, the 2D plan or anywhere, switching page, closing the panel) asks **Apply / Discard / Cancel**: Apply saves them (and stays if the save is refused), Discard throws them away. **Cancel keeps the fixture being edited and puts the shared selection back on it** (rather than letting the panel "pin" a fixture the rest of the workspace no longer has selected), so every panel agrees on what is selected. A browser reload or close warns too. With several selected, right-clicking a fixture chip opens the fixture menu (§5.4) |
| **Add fixtures (popup)** | Every way of adding or patching opens this popup: the Library's **Patch fixture** button (type and mode filled in), a double-click on a free address of the Patch grid (universe and address filled in), and the **Add fixtures** buttons. It is a **non-modal side sheet** hung on the right edge of the window, below the top bar, about 420 px wide, with no overlay: the grid beside it stays visible and clickable (on the default Patch page it covers the Library column, not the grid), a click on a free cell sets its start address, and Esc or the close button closes it. When it opens with a type already chosen it shows only the settings, with **Change type**. It holds the same form as the Add Fixtures panel: mode, quantity, name pattern, first number, universe, start address (or **Use next free**), gap between fixtures, a "continue in the next universe" checkbox, and a live preview. While it is open the addresses it will fill are outlined on the Patch grid **with the names the fixtures will get in their first cells**, and the **start address is exact**: if any address of the planned range is taken, or the run goes past 512, the Start address field turns red with the reason ("Addresses 1.003–1.006 overlap 1 Mover 1", "Needs 12 channels from 505; only 8 left in universe 1"), the cells in the way are marked, and Add is disabled; nothing is shifted. The server refuses the same cases. There is no "double-patch anyway" in the form. Admin only |
| **Add Fixtures (panel)** | The same form docked as a panel (Add panel). It stays registered, but it is not in the default Patch layout. When it is open, the Library, the grid and the Add fixtures buttons send their request to it instead of opening the popup |
| **Fixture Library** | Search, import (OFL/GDTF/QLC+), profile details; filter to custom (user-added) profiles. Import takes one file or several (file picker or drop). One file is previewed before anything is saved. Several are imported without review into your library or this venue, with a result per file; a file that fails does not stop the others. The result list takes only the height its results need (up to about four rows, then it scrolls) and the details card follows directly under it, whether there is one result or fifty. The card shows the type's identity and licence, then **Channel configuration**: a dropdown of the modes (name and channel count) with "Uses N channels" and the channel list of the chosen mode under it. One primary **Patch fixture** button at the lower right opens the Add fixtures popup with the type and the mode chosen here (with `patch.edit`). The old buttons on the card are gone: *Edit / Edit a copy*, *Save to my library*, *Remove from venue* and *Delete* (custom types) moved to a **"…" menu on each result row** (also the right-click menu; with `library.edit`), because they are the way into the Profile Editor and the library's housekeeping. Types can be dragged onto the Patch grid to patch one fixture (Admin), with the footprint outlined as above |
| **Profile Editor** | Create/edit profiles; live channel test |
| **2D Plan** | The main panel of the 2D page. Top-down plan of fixture positions; background image and scale; box selection; a label says what it shows (the stage or the selected cue, §5.4; there is no Live / Preview switch); shows intensity, color, beam direction and FX animation. It has no value controls: intensity and color are set in Fixture Controls. Room objects (§4.3), the stage and its UPSTAGE / AUDIENCE captions among them, are drawn under the fixtures. **Edit layout** is the one mode that moves things (the toggle needs `patch.edit`; it replaces the old Room mode and the plan lock). Outside it the plan is for selecting only: a click selects a fixture, a drag (even one that starts on a fixture) draws a selection box (Shift or Ctrl adds to the selection), Pan, zoom and fit work, and nothing can be moved by accident during a service. Room objects cannot be selected there, and the position, align, distribute and arrange tools, the Unplaced drawer, the arrow-key nudges and **R** turns are not available (a nudge key says "Turn on Edit layout to move fixtures", at most once every few seconds). In Edit layout (the button stays filled with the accent color and gently pulses, the plan gets an accent rim; no pulse with reduced motion) fixtures and room objects are edited together. A box drag from empty space selects every fixture and every room object whose center is inside it (Shift or Ctrl adds); a click selects one fixture or one object; Ctrl+A selects all of both. Dragging a selected fixture or object moves everything selected by the same offset (snapped to the grid, Alt for free): the fixtures with `fixture.move` and the room objects with `room.move`, sent in one undo group (§9.5), so one undo puts everything back. The arrange toolbar works on the selected fixtures, and the Unplaced drawer (drag a fixture onto the plan, or Place all) appears when fixtures are waiting, in Edit layout only. Selecting fixtures here still sets the shared fixture selection, so Fixture Controls and the other panels follow it. The room tools are a palette to draw shapes by dragging and place icons by clicking, select, move, resize (handles), rotate (handle, Shift for 15 degree steps; handles show for a lone selection). A lone selected fixture's rotation handle is drawn in Edit layout only, with its angle (0-359°) beside it, following a drag, duplicate, delete, a properties panel, and a right-click menu (rename, copy, paste, duplicate, delete, bring forward / send back, lock). **Ctrl+C / Ctrl+V / Ctrl+D** copy, paste (one grid step down-right of the originals, or centered on the pointer; each paste in one undo step) and duplicate room objects while room objects are selected in Edit layout, never while typing in a field; with only fixtures selected Ctrl+C / Ctrl+V are the normal fixture settings copy and paste (§5.4). **Right-clicking a fixture** (or the context-menu key / Shift+F10) opens the fixture menu (§5.4); fixtures win over room objects underneath, and a right-click on a room object in Edit layout keeps the room menu. A right-button drag still pans. It snaps to the plan grid when the plan has one. **Fixture outlines are the same for every color**: a lit fixture's body has a 1.5 px outline (2.5 px when selected), never thicker, and its halo has no ring. A color too close to the stage color (contrast below 3:1: deep blue or red on the dark theme, white or a light color on the light theme) only changes the outline's **color** to the strong text color, and a moving head's beam gets the body's outline color on its edges whatever its color. **Group icons**: a group with a `planIcon` (§4.4) is drawn as a compact rounded label, a fixed 26 px high at every zoom (so it stays legible), with the group color as a chip on its left edge, a small group glyph and the name, on the theme's raised surface (dark, dim and light). Icons are drawn above the room objects and below the fixtures. **Normal mode:** hovering an icon rings the group's fixtures with a dashed outline in the group color; a click selects the group's fixtures (Shift or Ctrl adds them to the selection) and a selected group's icon is drawn highlighted; icons cannot be moved and a drag that starts on one draws a selection box. **Edit layout:** an icon is selected by a click (Shift or Ctrl toggles) and moves alone or together with the selected fixtures and room objects, by the same offset, snapped to the grid like them; moving an icon never moves the group's fixtures. The drag is sent as one `group.iconMove` when it ends (one undo step), arrow keys nudge it, **Delete / Backspace** takes the icon off the plan (the group stays), Ctrl+A and a box select include icons. **Placing:** the Groups panel's Show on plan (`patch.edit`) puts the icon just above the group's fixtures; **Create group** in the plan's fixture menu places the new group's icon automatically, centered above the selected fixtures' bounding box and clear of other icons. **Right-click an icon** opens the same group menu as a tile of the Groups panel: Select fixtures, Edit..., Rename..., Color..., Duplicate, Add selected fixtures, Remove selected fixtures (direct members; `program.edit`), Remove from plan (`patch.edit`) and Delete... (asks first; `program.edit`). The fixture menu's Add to group / Remove from group keep acting on a group's direct fixture members. **Fixture labels** (Plan settings, stored with the venue plan): any of fixture number, name and intensity (percent, as shown), drawn under each fixture **always** or **only on a hovered or selected fixture**. The header (view label, pointer tools, zoom, Edit layout, settings) stays on one row when the plan is half of a 1366 px screen, with the icon buttons kept narrow |
| **3D Visualizer** | The 3D view of the rig and its output; the main panel of the 3D page. Room objects appear as simple low-poly solids at their height (the stage deck, flat at height 0 with an amber downstage edge, a slate color lighter than the near-black floor and a light outline so it reads in the always-dark view; boxes for risers, cylinders for people, a lattice for trusses, drum kit and piano shapes); their names float above them as billboards (the view's Labels toggle). Editing them is 2D only |
| **Fixture Controls** | Attribute controls for the selected fixtures (with the "Live holds these fixtures" warning, §5.4): intensity (fader, quick levels and a number box that applies on Enter or when it loses focus), color picker (wheel, RGB, swatches), position pad, beam controls; shows the selection and a small "→ Live" / "→ Cue 5" label, and a **Fan...** button (two or more fixtures, §5.4). Faders and the pad nudge with the arrow keys and, for a focused fader, the mouse wheel (§5.4). The controls edit the **edit target** (§5.4): Live, or the one selected cue. It has no Prev/Next, Highlight, Deselect, Live/Blind, Fade, Clear or Record buttons: Clear and Copy are on the Cuelists panel's Live tab. Ctrl+C / Ctrl+V copy and paste the selected fixtures' settings between cues and Live (§5.4). The cards (Intensity, Color, Position, Beam) always have the same 2 px border and the same size: a card that holds a value only changes its border color to the accent (no change of width, shape or height, even though its badge and Release button appear). Saved layouts still use the panel id `programmer` |
| **Groups** | Group pool: one tile per group (number, name, color, the **resolved** fixture count, "Contains N groups" when it holds other groups, and "On plan" when it has an icon). Tap a tile to select the group's fixtures (all of them, depth first in member order, each once); Shift or Ctrl adds them to the selection. There is no Edit tiles button: **right-click a tile** (or long-press on a touch screen, or press the context-menu key / Shift+F10; F2 opens Edit) for the **group menu**, the same menu as the group's icon on the 2D plan: **Select fixtures**, **Edit...**, **Rename...**, **Color...**, **Duplicate**, **Add selected fixtures**, **Remove selected fixtures**, **Show on plan / Remove from plan** (needs `patch.edit`; a group tile can also be dragged onto the 2D plan in Edit layout, and its icon lands where it is dropped, snapped to the grid unless Alt is held) and **Delete...** (asks first; parent groups lose the member, the fixtures stay). Everything but Select fixtures needs `program.edit`; an unavailable item stays and says why in its tooltip. **Duplicate** (`group.duplicate`, one undo step) makes "<name> copy" with the lowest free number, the same members and color, and no plan icon. **Edit...** opens the group's dialog: name, number, color, an ordered **member list** of fixtures and groups (Move up / Move down buttons, so it works from the keyboard, and Remove), **Add selected fixtures**, an **Add a group** list that offers only groups that would not make a loop (and says why when none can be added), **Show on plan / Remove from plan** (needs `patch.edit`) and Delete (asks first; the fixtures and parent groups stay). Create group makes a group from the selection, in selection order |
| **Presets** | Preset pools, one tab per category (the show's own: defaults plus any an admin adds; an **Other** tab for presets whose category is gone): tap to apply, Record opens the Record preset dialog (source, value types, name, category, slot). There is no Edit tiles button: right-click a preset (or long-press on a touch screen, or press the context-menu key / Shift+F10) for **Apply** (disabled, with the reason as a tooltip, when no fixtures are selected, the preset has values for none of them (its tile is dimmed too, §4.6), several cues are selected or Show Lock keeps the cue as it is), **Edit...** (F2: name, number, delete), **Update from current values...**, **Duplicate** and **Delete** (asks first, shows how many cues use it); each is one undo step, and no menu opens without `program.edit`. With `show.manage`, the **+** after the tabs adds a category, and right-clicking a tab offers Edit (name and families), Move left / right and Delete (asks where its presets go). Each tile previews what the preset holds, in the space of the tile's top row so tiles keep their size: **Color** a swatch of up to four distinct colors as stripes (emitters mixed with the visualizer's primaries, CMY subtracted, a color wheel shows its slot color, at full intensity), **Position** a small square with a dot per pan/tilt target (up to four), **Intensity** a thin level bar (two tones when the fixtures differ, lowest to highest). A mixed preset shows each part, a preset with none of them shows nothing extra, and every part has a text label for screen readers and the tooltip |
| **Cuelists** | One tab per cuelist plus a **Live** tab (Live shown like a cue, with Clear and Copy: Live never records, copy its values and paste them into a cue, §5.4); each tab has its own menu (the ⋮ button of the selected tab, or a right-click on any tab): Rename and settings…, Duplicate, Renumber cues… (from a start number with a step), Timecode… (`program.edit`), MIDI controls… (`surfaces.configure`, §12.1), Release (`playback.run`), **Close tab** and Delete… (`program.edit`), and a running dot (two bars while paused). **Close tab** hides the tab on this computer only (kept per show in the browser); the cuelist, its cues and its playback are untouched, and File > Open cuelist… brings it back. The toolbar has **Add cue** (with a cue selected it asks where: **After cue N** or **At the end of the cuelist**; with none it adds at the end) and Delete; there is no Insert after or Renumber button (Insert cue before/after stay in the cue's right-click menu, Renumber is in the tab menu). The selected cuelist's cues in a table or a horizontal strip with timing. **Strip cards**, kept compact (the strip is as tall as its cards: a shorter area loses the empty space below the cards before the toolbar above shrinks): the top row has the number and the pills **Block** (a blocked cue; a tracking cue has none) and **M** (mark), the name on the line below (cut with an ellipsis), then a line with the fade time, a line with the trigger (Go, Follow, Wait or Timecode) followed by its time when it has one (the follow/wait time, the timecode frame), then Link when linked; effects are not shown on the card. A selected card has a yellow border and its plain text (number, name, labels and times, not the pills) in yellow. **Editing in place:** with a card selected, a second, slow click on its number, name, fade time or follow/wait time edits that value in place (after the double-click time, 500 ms, so a double-click still opens the Edit dialog); Enter or clicking away saves, Escape cancels, Tab moves to the next value. The click that leaves an editor only saves it (the card stays selected): it never opens the editor of the value it lands on, even another value of the same card. Both show timing (one Fade time), trigger and mode (blocked/tracking), with GO/Back/Pause/Release (played cues solid green, a Back recedes the cue it leaves, Pause freezes the fills); selecting a cue drives Preview. **The selection follows playback:** when the selected cue is the running one, the next running cue (GO, Back, a follow) becomes the selection; a later cue that is selected stays selected until it runs and follows from then on; selecting another cue stops the following. The toolbar keeps Undo/Redo and the vertical/horizontal switch at its right end, also when the area is too short for the hint line. Right-click a cue for Edit… (the cue's Edit dialog, below), Open in Cue Editor (the Cue Editor panel, which also stays in **Add panel**; needs `program.edit`), Copy, Cut, Paste, Paste Special (choose fade, trigger, link, mark, mode, notes, effects and the intensity/color/position/beam values), Delete, Insert cue before/after and Duplicate; Ctrl+C/X/V work on the selected cues, between cuelists too, and every change is one undo step (`cue.paste`); a clip copied from Live pastes as a merge of its values (`cue.pasteValues`). Drag a cue (or press Alt+Up/Down, Alt+Left/Right) to reorder it: it is renumbered between its new neighbours (3 and 4 give 3.5), and if no number fits the panel offers to renumber the cuelist first |
| **Cue Editor** | Per-fixture values in a cue, with tracked/recorded/released coloring |
| **Cue Edit dialog** | Right-click a cue (Cue Sheet table or strip, the Cuelists tabs of every page) and choose **Edit…**: a modal with every property of the cue in tabs. **General**: number (renumbering; a taken number is refused), name, mode (blocked/tracking), Mark (move in black), notes; read only: the Planning Center item the cue was made from and a pending AI review. **Timing**: the single Fade time and the fade curve (linear/ease/snap; no split timing), trigger (Go, Follow, Wait, Timecode) with its wait seconds or timecode frame (validated for the cuelist's frame rate), link to another cue and its loop count. **Contents**: the fixture values, the same editable table as the Cue Editor panel. **Effects**: the effects the cue runs or stops (remove, stop, resume). **Every tab is staged**: nothing changes the cue, the stage or Preview until **Apply** or **OK** writes everything changed on all tabs as **one** `cue.update` (one command, one undo step; an error such as a taken number keeps the dialog open with the changes still staged). The tabs, the effect count and the carried values (**Show carried values**) show the cue as it will be once saved, and an **Unsaved changes** marker shows while something is staged. **Cancel** discards; **Esc** or a click outside asks **Discard unsaved changes?** first (Esc inside a value cell only ends that edit). **Changes made meanwhile** (another user, the AI, a pop-out window or undo) show in the dialog at once, and only what you touched is written, on top of the cue as it is by then (single values by fixture and attribute, effects by id; trigger with its wait or frame, and link with its loop count, count as one setting each). If somebody else changed a setting you also changed, the dialog says that saving replaces theirs. If the cue is deleted the dialog closes and says so; if editing stops being allowed (Show Lock, role) the staged changes stay visible but cannot be saved. The dialog is modal, so Fixture Controls behind it cannot be used while it is open; a change they make to this cue from a pop-out window is saved at once, like anyone else's. The **Cue Editor panel** is not staged: it saves each edit as you make it. It needs `program.edit` to change anything; without it, or with Show Lock on, the dialog opens read only with a Close button. A **double-click** (or Enter / F2) on a strip card opens this dialog, and so does a double-click on a part of a table row that is not edited in place (a double-click on a number, name, fade, wait or notes cell still edits that cell). Both follow Edit…: read only without `program.edit` or with Show Lock on |
| **Effects** | Effect editor with a live waveform/phase preview |
| **Set on the selection** (Presets, Groups, Effects) | Like Fixture Controls marks the attributes the edited cue (or Live) holds, the pools mark what is set on the **selected fixtures**: a preset that the edit target uses for one of them (a preset reference in its values), a group one of them is in (nested groups included), and a running effect that plays on one of them (directly or through its group). A marked tile or row gets an accent border and an accent line along its bottom edge. A tab with something marked inside it, the panel's own tab in the dock (Presets, Groups, Effects, and Fixture Controls when a selected fixture holds a value or an effect) and a Presets category tab, gets a **wave of orange and yellow light across the tab background, three times 250 ms apart, while the label turns to the accent color, then the label pulsing** between the orange and yellow of the accent (a steady accent color with reduced motion); screen readers hear "set on the selected fixtures". With no selection nothing is marked. Fixture Controls and the Presets pool then show all their controls greyed out and out of reach (every kind of control in Fixture Controls; a preset's menu still opens). |
| **Effects panel** | One list at the top: every effect of the edit target (Live, or the selected cue; over a cue also the effects Live runs on top of it, tagged **Live**), each with its icon, name, waveform and speed, a **Preset: name** tag when it comes from an FX preset, and **Stop** (from that cue on, in a cue). **Filter by selection** (on by default, remembered in the browser) lists only those playing on the selected fixtures. A click on a row selects the fixtures the effect runs on and opens its settings; one from a preset is changed as a copy. A row is highlighted only while its settings are open. Changes to a playing effect **take effect at once**, like a level or a color (no Update button); with only some of its lights selected they change for those alone. **Add effect** (needs a selection) opens a new one. Nothing else shows until then: the editor, its preview and the effect library appear with it, and close on **Close**, on another edit target, or on a selection the effect does not play on. |
| **Playback / Faders** | Cuelist masters, grand master, blackout, tempo/tap |
| **Output Monitor** | Universe channel grid |
| **RDM** | Device discovery, identify, addressing, status |
| **Art-Net Devices** | Live list of Art-Net nodes (§8.1.1): online state and last seen, details (MAC, firmware, manufacturer, type, bind index), and per output port its `net:sub:universe`, the node universe and what Beacon sends it. Nodes that are not mapped are listed first with **Map**; mapped nodes have **Unmap**. A per-port **Override** dialog sends the port another universe (shown as "Override: ... · Node: ...", with **Clear override**); a "Needs attention" list has one-click fixes that change Beacon only; offline devices can be forgotten. Opens as a window from the Setup menu, Output Settings and the status bar. Needs `output.configure` |
| **Channel Test** | Raise single channels to test wiring and patch |
| **Timecode** | Timecode sources, triggers and the running clock |
| **Shows** | Shows and venues: open, create, duplicate, delete; and the open show's snapshots and restore points (§13): the latest "before service" one in a highlighted "Restore to before this morning" card, then the list of every snapshot with a Restore… button (`show.manage`) |
| **Control Surfaces** | MIDI/OSC devices with their connection status, templates, mappings and MIDI learn; the main panel of the Consoles page (§12). Needs `surfaces.configure` |
| **Service (Operator)** | Large GO, with Back and **Pause** stacked beside it (GO is by far the biggest; Pause pauses or resumes the Service cuelist, reads **Resume** while it is paused, is off when nothing in it is fading, releasing or waiting to follow, and needs the same permission as GO and Back, §5.3), the current cue (number, name, notes, fade progress, and **Paused** while paused) and the next cue (number, name, notes and a small look preview: a swatch for each distinct color the next cue records), masters, blackout, Restore House Look, Release All, Show Lock. Now and Next sit side by side on a wide panel, so the cue to come is in view with GO on a 1024 x 768 tablet |

### 10.3 Operator ("Sunday") Mode
- A pre-built role layout using the **Service** panel, which is the **Custom** page of an Operator (an
  Operator starts on Custom; Consoles is hidden because they cannot configure surfaces). Where an Admin
  locks the layout (§10.1) the Operator sees that one page only, with no page switcher, no Setup or
  Admin menu, no Add panel and no Layout menu. No editing controls are visible, and the server
  refuses every edit anyway (`program.edit` and the rest are not in the Operator role, §2.1). This
  **simple Operator view** is how a volunteer runs a service: Admin > Users > "Lock this user's
  layout" on an Operator account. The page holds one service cuelist (the lowest-numbered one that is
  not House; a picker appears only when the show has several, and the choice is remembered in the
  browser), a big GO and Back (at least 120 px tall), Blackout (tap again to restore), Restore House
  Look (hold) and Release All (asks first). Space is GO, P pauses and the other shortcuts keep working. Every
  control is at least 56 px tall.
- A panic action, **"Restore House Look"**, releases all cuelists and fires a configured house cue.
- Confirmation prompts for destructive playback actions (Release All) are configurable.

### 10.4 Menu Bar and Settings Window
A traditional **menu bar** sits next to the Beacon logo in the top bar: text menus with drop-downs.

| Menu | Items (each is shown only to a role that may use it) |
|---|---|
| **File** | New show… (`show.manage`; creates and opens it), Open show… (`show.open`), Save snapshot… (`program.edit`: Beacon saves every edit at once, so Save takes a named snapshot, §9), Save As… (`show.manage`: copies the open show under a new name and opens the copy), Export show (`show.manage`: downloads a `.beaconshow` file, `GET /shows/{id}/export`), New cuelist… (`program.edit`), Open cuelist… (shows a cuelist's tab, reopening a closed one), Import show… (`show.manage`), Import from Vista… (`show.manage`, §4.1), Import parts of a show… (`program.edit`: chosen cuelists, presets and groups of another show or show file, added as new with what they use; one undo). Save, Save As, Export and the cuelist items need an open show; Open cuelist is not offered with a locked layout |
| **Setup** | Output Settings (`output.configure`), Art-Net Devices (`output.configure`; goes to the Patch page and shows the panel), Control Surfaces (`surfaces.configure`; goes to the Consoles page, §10.1, rather than opening the window), ProPresenter Triggers (`program.edit`), Integrations (`surfaces.configure`), General Settings (`system.settings`; groups Playback, Venue, Auto-save, Restore points and Server, see §13) |
| **Admin** | Users, Role Permissions, Audit Log (`users.manage`), API Tokens (`integrations.manage`) |
| **View** | Theme (dark, dim, light), Phone Remote (`program.edit`) |
| **Help** | Keyboard Shortcuts, API Documentation (the server's interactive docs at `/api/docs`, opened in a new tab), About Beacon (version, GPL-3.0, credit to the Open Fixture Library) |

- **Menu behaviour:** ARIA `menubar` / `menu` semantics. Left/Right move between menus, Down or
  Enter opens, Up/Down move within a menu, Escape closes and returns focus to the menu title. While a menu is
  open, moving the pointer over another title opens that menu, and Left/Right inside a menu step to the
  neighbouring one. Drop-downs are clamped to the viewport and scroll when they do not fit.
- **Permissions:** the same permission that guarded the old panel guards the menu item, and a menu with
  no visible item is not shown. An Operator therefore sees File (Open show, Open cuelist), View and Help only. A user whose layout an
  Admin locked (`users.layoutLocked`) gets **no Setup or Admin menu** either: the locked workspace
  never offered those screens, and the menu bar must not hand them out. The server still enforces the
  real permission on every call.
- **Settings window:** picking a Setup or Admin item opens one large modal window (about 90% of the
  viewport, at most 1180 × 860 px; full-screen and with a section select instead of the sidebar below
  720 px width). It has a title bar with a close button, a sidebar of sections grouped Setup and
  Administration (filtered by permission) and the section itself. Switching sections does not close it.
  Escape and the close button close it, focus stays inside while it is open and returns to the menu it
  was opened from. Dialogs a section opens (new user, new token) stack above the window.
- **Unsaved changes:** a section with edits that are not saved (Output Settings, Role Permissions,
  General Settings) asks "Discard unsaved changes?" before the window switches section or closes.
  The Cue Edit dialog asks the same on Esc or a click outside (§10.2).
- **Layouts:** the settings sections are not dockable panels, so they are not in Add panel and not in
  the default role layouts. A saved, named or published layout that still holds one (a layout saved
  before the menu bar existed) loses that panel when it is loaded, the rest of the arrangement stays
  as it was, and a short notice says where the screens went. Code that used to open such a panel (a
  toast action, the Planning Center error banner) opens the window at that section instead.

---

## 11. MCP Server

### 11.1 Transport & Auth
- **Streamable HTTP** at `/mcp`, authenticated with a Beacon API token (bearer).
- **stdio shim:** `npx @beacon/mcp --url http://host:port --token …` for MCP clients that only
  support stdio.
- Each token is tied to a role, so an AI can never exceed the permissions it was given.

### 11.2 Tools
Generated from the command registry (§9.3), plus higher-level read tools designed for LLMs:

| Tool | Purpose |
|---|---|
| `describe_rig` | Summary of fixtures, groups (each with its resolved fixtures in order and the groups it contains), positions (stage left/right/center), capabilities |
| `list_cuelists` / `get_cuelist` | Cuelists and cues with names, numbers, timing |
| `get_cue_state` | Resolved look of any cue (human-readable + structured) |
| `get_live_state` | What's on stage right now |
| `find_fixtures` | Search by name, type, group (a group matches every fixture inside it, nested groups included), position region, capability (e.g. "has color mixing") |
| `create_look` | Build a look in a **blind** workspace from high-level intent (groups, nested ones resolved to their fixtures, + intensity + color + position preset) |
| `record_cue` | Record the blind workspace into a cuelist at a cue number |
| `apply_preset`, `set_attribute`, `select` | Edit the blind workspace |
| `go`, `back`, `jump`, `release` | Playback (needs `playback.run`) |
| `rdm_status` | Devices with errors, warnings, lamp hours |
| `undo` | Undo the token's last change |

### 11.3 Resources & Prompts
- **Resources:** `beacon://show`, `beacon://venue`, `beacon://cuelists/{id}`, `beacon://presets`,
  `beacon://groups`, `beacon://fixtures`, `beacon://room` (room objects), `beacon://limits` (§4.8).
- **Prompts:** "Build a look for a song", "Create a service cuelist from an order of service",
  "Diagnose fixture problems".

### 11.4 Safety
- **Blind-first:** MCP edits default to blind. Affecting live output requires a token
  with `programmer.live`, and **Show Lock** must be off.
- **Show Lock:** a one-tap toggle in the top bar that reads **Show unlocked** and **Show locked** (Operator-accessible) that blocks all non-UI changes to live output
  and all show edits from integrations/MCP during a service. Playing cues from control surfaces and API tokens still works; AI assistants cannot.
- **Audit log:** every MCP/API action records actor, token, command, input and result, and can be undone.
  Entries are written in batches (within a quarter of a second) and kept for 365 days, at most
  500,000 of them; older ones are deleted.
- **Rate limiting** per token, to protect the engine from runaway agents.

---

## 12. Control Surfaces & Integrations

### 12.1 Mapping Model
```ts
Binding {
  id, surfaceId,
  input: { kind: 'midi-note'|'midi-note-off'|'midi-cc'|'midi-pitchbend'|'midi-program'|'osc'|'dmx'|'key', address: … },
  command: string, args: object,      // any registry command
  behavior: 'trigger'|'toggle'|'fader'|'relative',
  feedback?: { kind: 'midi-note'|'midi-cc'|'osc', source: 'cuelist.active'|'master.level'|… },
}
```
- **MIDI learn:** click a target, move a control, done. A press is learned from its note-on (its
  release is ignored). A note-off that arrives on its own while a button (GO, Back, Release…) is
  learning is learned as a **note-off control** (`midi-note-off`, also a note-on at velocity 0),
  which fires every time that note-off arrives: show software such as ProPresenter can send just
  a note-off. A fader never learns a note-off. A cuelist's tab menu has **MIDI controls…**
  (`surfaces.configure`): pick a device and learn GO, Back, Release or the master (a fader) for
  that cuelist (a wide dialog: control, its Learn button, then the controls mapped to it, each on
  one line with Remove). While learning, that button reads **Learning…** with a light running
  around its border, the row says to move a control, and clicking the button cancels. They are ordinary bindings with
  `args.cuelistNumber`, also shown on the Consoles page. Devices connected but not set up yet
  (plugged in, or a computer that joined over Network MIDI) are listed there with **Set up**,
  which adds the console at once; while Network MIDI is on and no computer has joined, the dialog
  says so and where to connect.
- **Built-in templates** (shipped as JSON, community-contributed): Akai APC40 mkII, APC mini mk2,
  Novation Launchpad (Mini/X), Behringer X-Touch Compact/Mini, Korg nanoKONTROL2. LED/motor-fader
  feedback where supported.
- **MIDI Show Control (MSC):** GO/STOP/RESUME/LOAD for cue numbers.
- **MIDI clock in** for tempo.
- **OSC:** server (incoming commands, e.g. from TouchOSC or QLab) and outgoing feedback.
- **Network MIDI (RTP-MIDI / AppleMIDI)**, for show software that sends MIDI over the network
  (ProPresenter, a Mac's Network MIDI, rtpMIDI on Windows), with no driver to install on the Beacon
  machine. Off by default; an Admin turns it on in the Network MIDI section of Setup (Settings window,
  `system.settings`)
  (`midi.network.enabled`, `midi.network.port` = 5004 with data on the next port,
  `midi.network.name` = "Beacon", the session name the other computer sees). Beacon answers
  invitations and never invites: on the other computer, add a session to Beacon's address and
  port and connect. Each computer that joins becomes a MIDI port **Network: <its session name>**
  (a second one with the same name gets its address added), so it shows up like a plugged-in
  device ("console waiting to be set up") and is used like any MIDI console: bindings, MIDI
  learn, MSC, MTC, and feedback sent back over the session. A computer that says goodbye or sends
  nothing (not even a clock sync) for 60 s is dropped; its console shows not connected until it
  joins again. Like OSC it listens on the LAN only while the server does (§9.1), else only on this
  computer. The section shows the address and port to connect to, the connected computers, and
  why it is not listening (port taken). The recovery journal is not used (lost packets are not
  recovered), and SysEx split across packets is dropped.
  **The computer's own network MIDI works too**, instead of this: a macOS MIDI Network Setup
  session or an rtpMIDI session on Windows is an ordinary MIDI port of the machine, listed and
  used like a USB device (useful when other software shares the connection). Both default to
  port 5004: the section says so, and a port it cannot open suggests changing it or using that
  session instead. While Beacon's own session is off, `GET /surfaces/ports` checks whether
  another program holds its port or the next one (`networkMidi.portInUse`, the panel asks again
  every 10 s): then the switch is disabled with that explanation, and the port can still be
  changed to a free one.
  An Admin allows each computer, recognized by name and address (`midi.network.allowed`); one that
  is not allowed is listed as waiting and gets no answer. Programs on this computer need no approval.
  At most 16 computers connect at once.
- **Bitfocus Companion module** (Stream Deck and more): actions from the registry, feedbacks and variables
  over the WebSocket API.

### 12.2 Later Integrations
- Planning Center Services (import an order of service → cuelist scaffold with cue names/notes).
- ProPresenter (network API triggers on slide/presentation changes).
- **Connected apps** (the slides app): a program with an API token offers macros with `app.announce` each
  time it connects, and listens on the `macros` topic. The app's name is its token's. A cue lists the
  macros it runs when it starts (`macros`: app name, macro id and name; at most 20; Edit cue, Macros), so
  a new token or a second computer with the same name takes over. They run when GO, a follow, a link or
  timecode starts the cue. Back and going straight to a cue skip them unless the cuelist's
  `macrosOnDirect` is on (default off). The app that started a cue is not asked to run its macros. When no
  such app is connected the cue plays all the same and everybody gets a message naming what did not
  run (`apps` topic, `missed`). Setup > Integrations > Apps lists the apps and sets the direction of
  each: **send** (cue events and macros go to it), **receive** (it may run playback commands), both
  (default) or off, and the app hears its own direction on `app.changed`. A macro may have a `group`,
  `description`, small `image` and `available: false` (kept for the cues that have it); the picker lists
  macros under app and group and searches them. `GET /apps/me/macros-in-use` tells an app which cues of
  every show run its macros. For choosing a cue in an app: `GET /cuelists?include=cues&fields=id,number,name`
  and the `cuelists.changed` topic. Playing takes `?expiresAt=` (Beacon's clock) and is refused with
  CONFLICT after it.
- MTC timecode cues.
- Phone/tablet remote (`/remote`), three tabs: **Focus** (select a fixture, identify/highlight, simple
  attribute control), **Presets** and **Playback** (GO, Back, Pause, release).
  - **Presets**: a big button per preset, by category. Pick the lights (a group, **All**, or what is
    selected on the Focus tab), then tap: the preset is applied to them in the user's Live, by
    reference, as in the Presets panel. A preset with nothing for those lights is dimmed, one they use
    is marked, **Clear** empties Live. Needs `program.edit`; recording is only in the full app.
    **Favorites** is the first category once a preset has a star: **Choose favorites** turns a tap
    into adding or removing one, and applies nothing until **Done**. They are kept on the phone, per
    user, in the order they were added.

---

## 13. Persistence, Backup & Recovery

- Data directory per OS (`%APPDATA%\Beacon`, `~/Library/Application Support/Beacon`), configurable.
- SQLite in WAL mode. Each schema version has a migration. Migrations never run without first taking an
  automatic backup.
  The three newest of these copies are kept per file (`<dataDir>/backups`); older ones are deleted when
  the server starts.
- **Daily backups** (**Settings > Backups**, `system.settings`; off by default): everything is copied to a
  folder on another drive or a network folder (`backup.folder`, a full path on the server's computer), at
  `backup.time` (03:00), and the newest `backup.keep` (14) are kept.
  - A backup is a folder `Beacon <date> <time>` with `data/` (the system database, venues, shows, and the
    user's fixture library), `Shows/` (a `.beaconshow` per show for File > Import) and `backup.json`.
    Left out: the Planning Center secret and its key, sign-ins, the HTTPS key, snapshots, logs.
  - The copies are made and checked (`quick_check`) in the data folder, copied to `<name>.partial`, and
    renamed when complete, so a folder with a backup's name is a whole backup.
  - The folder is never created. If it had backups and its `How to restore Beacon.txt` is gone, the drive
    is taken to be unplugged and nothing is written; **Back up now** starts afresh there.
  - A backup missed while the server was off is made 10 minutes after it starts. A failed one is tried
    again every hour, and Admins get a message. A folder on the same drive as the data gives a warning.
  - Only backups with this server's id are ever deleted, so servers can share a folder.
  - Restoring everything: `restore-backup --from <folder>` with the server stopped. The present data is
    moved to `replaced-<time>` in the data folder.
  - `GET /backups` gives the state; `backup.run` makes one now.
- **Snapshots:** named manual snapshots and automatic ones. A snapshot copies the show file and its
  venue (made with SQLite's online backup, safe while the show is open) and is kept under
  `<dataDir>/snapshots/<id>/`. An automatic snapshot has a `reason`: `service`, `import`, `restore` or `auto`
  (manual ones have none). Listing and creating them needs `show.view` and `program.edit`;
  **restoring one needs `show.manage` (Admin by default)**. `snapshot.delete` (`show.manage`)
  deletes the ones ticked in the **Shows** panel, of any kind. (A snapshot on show open is not built.)
- **Auto-save (automatic snapshots).** Beacon writes every edit at once, so nothing is ever
  "unsaved"; Auto-save keeps older versions of the open show and its venue to go back to. An Admin
  (`system.settings`) sets it up in **Settings > General settings > Auto-save**; the values are
  system settings changed with `settings.update`, take effect at once (no restart) and are stored
  without a migration (a missing value reads as its default).

  | Setting | Meaning | Default | Range |
  |---|---|---|---|
  | `autosave.enabled` | Master switch for the Auto-save group | on | |
  | `autosave.intervalEnabled`, `autosave.intervalMinutes` | Every N minutes | on, 30 | 5-1440 |
  | `autosave.onlyIfChanged` | Skip the timed one when nothing changed since the last snapshot | on | |
  | `autosave.changesEnabled`, `autosave.changes` | After N changes | off, 50 | 5-10000 |
  | `autosave.keep` | Auto-saves kept per show | 48 | 5-500 |

  Both triggers may be on together. **What counts as a change:** each successful command that
  edited the open show or its venue, counted once per command (a paste of many cues is one).
  Counting is in one place, a command middleware (`autoSaveMiddleware`): a call counts when the
  change recorder holds a change in the open show's or its venue's database (every undoable edit:
  cues, cuelists, presets, groups, effects, fixtures, patch, fixture positions, room objects, the 2D
  plan, playback setup stored in the show, Planning Center imports, and **undo and redo**), or it is
  `show.rename`, `venue.rename`, `venue.setHouseLook`, `fixture.park`, `fixture.unpark` or
  `snapshot.restore` (of the open show or venue), or it published, unpublished, saved or deleted a
  **published (role) layout**. Not counted: playback (GO, Back, jumps, masters, tempo), Live and
  Programmer values, selection, personal layouts, reads, sign-in, user and token administration,
  settings, and calls that fail. The count is in memory per open show and starts at 0 with the server
  and whenever a show is opened (which also restarts the timer). **Any snapshot of the open show
  (manual, restore point, safety copy, Auto-save) resets the count and restarts the timer**, so the
  triggers never double up. A change at the threshold, or the timer, starts the copy in the
  background (like the restore points): a command never waits for it, only one runs at a time, and a
  failure is logged and never shown to the editor. Its label is "Auto-save · Thu 10:29 PM" (the web UI
  shows the time in the viewer's time zone), `kind: auto`, `reason: auto`. **Retention** is
  separate: after each Auto-save the newest `autosave.keep` Auto-saves of that show are kept and
  older ones deleted; manual snapshots, service and import restore points and restore safety copies
  are never touched. Open Shows panels are told of each new automatic snapshot (a `snapshot` create
  event).
- **Automatic restore points.** Beacon saves the open show by itself at the moments where a bad
  change hurts most, so one step puts it back. Each is an automatic snapshot with a plain label:
  Each of these has a checkbox in **Settings > General settings > Restore points** (separate from the
  Auto-save switch, which does not affect them); the dedupe windows below are unchanged.
  - **Start of a service, "Before service · Sun 9:02 AM"** (`reason: service`; the time is the
    server's, the web UI shows its own in the viewer's time zone). Taken by (a) the **first GO or
    jump of a cuelist after the show saw no GO or jump for N hours** (`restorePoints.service.enabled`,
    default on; `restorePoints.service.idleHours`, default 2, range 1-24; kept per show; also the first
    one after the server starts; the House cuelist and Back do not count, and neither does Restore
    House Look), and (b) **Show Lock being turned on** (by anyone with `show.lock`; locking a locked
    show does nothing; `restorePoints.showLock.enabled`, default on). With
    `restorePoints.showLock.onlyIfChanged` (default on) it is taken only if at least one change was
    counted (see Auto-save) since the last snapshot of any kind. It is taken in the background, so a GO is never delayed, and a copy that
    fails is logged and never fails the GO or the lock.
  - **Before a Planning Center plan load or sync, "Before Planning Center import"** (`reason:
    import`; `restorePoints.pco.enabled`, default on): taken and waited for just before `pco.importPlan` or a `pco.syncPlan` that has changes
    to apply writes anything. A dry run, and an import that is refused before it changes anything,
    take none.
  - **Before a restore, `Before restoring "<name>"`** (`reason: restore`), as before: restoring takes
    a safety copy first, so a restore can itself be undone by restoring that copy.
  - **No duplicates.** A restore point is skipped when one with the same reason was taken within
    **30 minutes** (service) or **5 minutes** (import); this is what makes Show Lock followed by the
    first GO (or the reverse) one restore point. The check reads the stored snapshots, so it also
    holds across a server restart. Requests that arrive together share one snapshot.
  - **Retention.** The newest **60** service and import restore points per show are kept and older
    ones are deleted when a new one is taken (the one just taken is the newest, so it is never
    pruned). Manual snapshots, Auto-saves (own retention) and the safety copies taken before a
    restore are never pruned here. (This 60 is a constant, not a setting.)
  - **"Restore to before this morning".** The **Shows** panel (§10.2) shows
    the most recent "before service" restore point of the open show at the very top, in a highlighted card:
    "Restore to before this morning" (afternoon or evening by the time it was taken; another day is
    named by its weekday and time). Its button, like the **Restore…** button on each row of the
    snapshot list, opens a confirmation that says the show goes back to how it was at that time,
    that everything changed since (cues, cuelists, presets, groups and effects edited or added,
    Planning Center imports, the undo history) is replaced, that the rig and patch (the venue) are
    not changed, and that the show is saved first so it can be undone. Only a user with
    `show.manage` gets the buttons; others see the restore point and "Only an Admin can restore a
    restore point". The list names automatic snapshots by why they were taken; Auto-saves carry a
    small "Auto" tag and can be hidden with "Show Auto-saves (N)" (hidden at first when there are more
    than 10).
- **Crash recovery:** because writes are immediate, nothing is lost. On restart the engine restores
  the previous playback state (optional; "resume where I left off" vs "start dark").
- Most DMX nodes hold the last frame if Beacon stops entirely. The docs will recommend node
  hold-last-look settings.

---

## 14. Security
- Localhost-only by default. LAN access is opt-in with a warning, and HTTPS is optional (§9.1).
- Fixture files and MVR files are parsed in a worker thread with a time and memory limit, never on the
  main thread.
- PINs/passwords hashed with argon2id. Lockout/backoff on repeated failures; a new PIN starts without it.
- Forgotten PIN: `reset-pin --name <name>` on the server machine, also while the server runs. It asks for
  the new PIN without showing it, signs the account out everywhere and is written to the audit log.
  Disabled accounts are refused.
- The data folder is readable only by the account Beacon runs as (Linux and macOS: mode 700, checked at
  every start; Windows: the folder in the user's profile is private already, a folder chosen with
  `BEACON_DATA_DIR` keeps its own permissions). If that is not possible the log says so.
- The Planning Center secret is encrypted in the database (AES-256-GCM) with a key in
  `<data>/secret.key`, so a copy of the database alone does not give it away. Without that file Planning
  Center has to be connected again.
- **Shortest PIN for Admins** (**General settings > Sign-in**, `security.adminPinLength`, 4 to 12, default 4):
  holds whenever an Admin account gets a PIN, also from the command line. PINs set before keep working;
  `POST /auth/login` then answers with `adminPinLength` and the UI asks the Admin to change theirs.
- Pages carry a Content-Security-Policy: scripts only from Beacon itself, no other site may frame it.
  Every answer has `nosniff`, `Referrer-Policy: same-origin` and `X-Frame-Options: SAMEORIGIN`.
- Tokens are shown once, stored hashed, and revocable. They can optionally expire.
- CORS restricted to the server's own origin unless an Admin adds origins.
- All input validated with zod at the command boundary.

---

## 15. Quality & Testing
- **Engine:** golden tests for cue resolution (blocked/tracking chains), merge rules, timing, mark,
  effects phase/spread, and output encoding. Plus property tests for fades.
- **Protocols:** packet encode/decode against captured reference packets. Interop testing with
  common nodes and sACNView/Wireshark.
- **Importers:** test fixtures from OFL/GDTF/QLC+ round-trip into the native format.
- **API:** contract tests generated from the registry. Every command has permission tests.
- **UI:** Playwright flows for patch → record → playback → preview.
- **Benchmarks:** `bench/` on CI (see §5.6).

---

## 16. Milestones

Each milestone ends with something usable. The 3D visualizer is deliberately last.

| # | Milestone | Key deliverables | Exit criteria |
|---|---|---|---|
| **M1** | Server core | Monorepo, core schemas, command registry, SQLite persistence, venues/shows, users/roles/auth, REST + WS + OpenAPI, sACN + Art-Net output, engine worker skeleton, benchmark harness | Set a channel via API and see it in sACNView; benchmark reports 16/64/256 universes |
| **M2** | Fixtures & patch | Native profile format, OFL bundle + importers (OFL/GDTF/QLC+), profile editor, patch panel, 2D plan with positioning; app shell with dockview + "Coming soon" 3D page | Import an OFL fixture, patch 20 fixtures, position them in the 2D plan |
| **M3** | Programming & playback | Programmer, groups, presets (by reference), color engine, cuelists/cues (blocked default + tracking), timing, follow/wait/link, mark, masters/GM/blackout, Preview in the 2D plan, undo/redo, snapshots | Program a 10-cue service and run it; preview any cue without output change |
| **M4** | Workspace & operator | Layout save/publish, pop-out windows + screen restore, Operator/Service mode, Show Lock, audit log, i18n plumbing | Operator runs a service on a 2-monitor setup with a locked layout |
| **M5** | MCP server | Streamable HTTP + stdio shim, generated + high-level tools, resources/prompts, blind-first safety | An AI client builds a look in blind and records it as a cue; user previews and approves |
| **M6** | Effects | Effect engine (waveform, shapes, color chase, spatial), tempo/tap/MIDI clock, FX presets, effects in cues | Tempo-locked color chase across a group, recorded in a cue |
| **M7** | Surfaces & hardware | MIDI + learn + templates, MSC, OSC, Companion module, Enttec USB Pro, RDM (Art-Net + Enttec), DMX/sACN input | APC mini runs cuelists with LED feedback; RDM discovers and re-addresses a fixture |
| **M8** | Church integrations | Phone/tablet remote, Planning Center import, ProPresenter triggers, MTC | Service cuelist scaffolded from PCO; ProPresenter fires cues |
| **M9** | 3D visualizer | three.js scene, fixtures from venue positions, beams with color/intensity/position/zoom, FX animation, Live/Preview, then haze/gobos and room model import (glTF/MVR) | Room render matches a programmed cue in Live and Preview |

---

## 17. Decisions & Open Items

### Decided (2026-11-16)

| # | Topic | Decision | Section |
|---|---|---|---|
| 1 | License | **GPL-3.0** | header |
| 2 | Packaging | Background service + tray icon; user setting for **start on boot** vs **start when opened** | §3.4 |
| 3 | Cue numbering | Up to **2 decimal places** | §4.7 |
| 4 | Multi-user editing | **Last write wins** with live sync + simple toast notifications to affected sessions | §9.6 |
| 5 | Undo scope | **Per user** (and per API/MCP token) | §9.5 |
| 6 | GDTF-Share | File import only until the access terms are verified; in-app download later if allowed | §7 |
| 7 | House look | Created by default for new venues; **configurable** setting | §4.1 |
| 8 | Patch permission | Patching stays **Admin-only**; the Editor role does not get `patch.edit` | §2.1 |
| 9 | Audit log access | **Admin-only** (via `users.manage`); no separate permission | §2.1, §9.3 |
| 10 | Pan/tilt offsets with swap | Offsets follow the **attribute** (logical control): with swap on, the pan offset lands on the tilt motor, scaled by the tilt range. Revisit later (option: follow the physical motor) | §4.3 |

### Open
- **macOS signing:** will the project get an Apple Developer account for signed/notarized builds, or
  ship unsigned early builds with install instructions?

### Revisit Later
- **Concurrent-edit notifications:** tune grouping, throttling, per-user preferences, presence
  indicators and conflict prompts (§9.6).
- **GDTF-Share:** check the API/access terms before building in-app download.

---

## 18. Glossary

- **Blocked cue:** a cue that contains its complete look and ignores earlier cues.
- **Tracking cue:** a cue that stores only changes and inherits everything else from the cue before it.
- **HTP / LTP:** Highest Takes Precedence / Latest Takes Precedence merge rules.
- **Mark / move-in-black:** pre-positioning fixtures while they are dark so audiences don't see
  them move.
- **Preset (palette):** a reusable named value set (e.g. "Pulpit Focus", "Warm Blue") referenced by cues.
- **Live (programmer):** the manual override layer, for overriding the cuelists and testing without changing cues; the Live tab of the Cuelists panel. It never records: copy its values and paste them into a cue. The `programmer.*` commands and the permission keys keep the old name.
- **Blind:** editing without affecting live output (AI assistants and API tokens only).
- **RDM:** Remote Device Management, two-way communication with fixtures over DMX.
- **Venue:** the rig (patch, positions, groups, focus presets) shared by many shows.
