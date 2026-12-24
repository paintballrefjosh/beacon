# Limits and compliance: design draft

Status: **approved** (2026-11-26), with three additions on 2026-12-23 (see §14). All three phases are built (SPEC §4.8). Decisions already made are
marked _Decided_. All questions were answered on 2026-11-26 (see §13). Approved for the build.

## 1. What it is for

A church often has rules about its lights: "the house lights never go below 40% during a service so
people can read", "no strobe", "the cross stays warm white", "the platform lights only use our approved
colors". Today those rules exist only in people's heads. **Limits** let an admin write them down once
and have Beacon:

- **restrict:** keep everyone else's changes inside the rule, or
- **report:** allow the change but flag it on the **Compliance** page.

Beacon also keeps a record (the **audit log**) of every time a change hits a limit.

Not a goal: limits are not a safety interlock for hardware (e.g. protecting a fixture from overheating).
That is what parked values and the fixture profile are for.

## 2. Decided (2026-11-24)

- Each rule has a mode: **report** (flag it, allow it) or **restrict** (block or clamp the change).
- **Admins are not bound by the limits.** Their changes outside a limit are allowed and logged.
- **Masters are not part of a fixture's limit check.** A fixture's rule looks at the level before the
  masters. Masters get limits of their own, e.g. grand master between 50% and 100%.
- **Audit log:** every change that hits a limit (who, what, the value asked for and the value allowed),
  and every admin change outside a limit.
- Options for each rule: **presets only** (the attribute can only be set by applying a preset) and
  **approved presets may exceed the limits**.

## 3. Rules

### 3.1 What a rule says

```ts
LimitRule {
  id, name,                          // "House lights stay readable"
  enabled: boolean,
  mode: 'report' | 'restrict',
  applyTo: {                         // fixtures it covers; the union of these
    fixtureIds?: FixtureId[],
    groupIds?: GroupId[],            // follows the group as it changes (nested groups included)
    tags?: string[],                 // e.g. "house"
  },
  attributes: AttributeSelector,     // a family (Intensity, Color, Position, Beam) or named attributes
  constraint:
    | { kind: 'range', min?: number, max?: number }         // normalized 0..1, shown as % or degrees
    | { kind: 'colors', allowed: ColorSwatch[], tolerance } // only these colors (± tolerance)
    | { kind: 'capabilities', forbidden: CapabilityRef[] }  // e.g. strobe, gobo shake
    | { kind: 'presetsOnly', categories?: PresetCategoryId[] },
  approvedPresetsMayExceed: boolean, // default false
  highlightObeys: boolean,           // default true (Q4)
  notes?: string,                    // why the rule exists, shown when it blocks someone
}

MasterLimit { id, master: 'grand' | CuelistId, min?: number, max?: number, mode, blackout: 'allow'|'deny' }
```

- **Where rules live: the venue** (recommended, Q1). Rules are about the room and the rig, so every
  show in the venue follows them, and new shows can't skip them. Show export carries the venue's rules.
- **Several rules on one fixture:** the strictest one wins. Two ranges combine to their overlap. If two
  rules can't both be met (e.g. 0–30% and 50–100%), the rule editor says so and won't save.
- **Fixtures with several cells** (LED bars): a rule covers every cell.
- **Virtual dimmer:** an Intensity rule applies to the virtual `Dimmer` of fixtures without a dimmer
  channel.

### 3.2 What a rule checks

A rule checks the **value as programmed**, not the DMX output:

| Value                | How it is checked                                                                                                                                                                                                                         |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `raw`                | Directly against a range.                                                                                                                                                                                                                 |
| `capability`         | Against forbidden capabilities. For a range rule, the capability's DMX range is compared to the range.                                                                                                                                    |
| `color`              | The color intent against allowed/forbidden swatches, using a perceptual distance (ΔE). The tolerance is set in plain words: exact / close / loose.                                                                                        |
| `preset` (reference) | The preset is resolved for each fixture and its values are checked. If the preset is **approved** and the rule allows approved presets to exceed it, it passes.                                                                           |
| Effects              | Intensity effects are checked by their lowest and highest point (base ± size). Color chases check every color in the chase. Effects that can't be worked out are reported as "not checked" on the Compliance page, never silently passed. |

Masters, Blackout and parked values are not part of a fixture's check (decided). Master rules check
the master levels themselves.

## 4. Where restrict acts

Every change in Beacon goes through a server command, so the check sits in one place: a **limits
service** that every command writing values calls before it saves. This covers the UI, consoles and
MIDI/OSC, remotes, the API and the AI assistant without any of them doing their own checks.

Commands it covers:

- Live: `programmer.setAttribute`, `programmer.setValues` (paste), `programmer.applyPreset`,
  `programmer.highlight` (see Q4).
- Cues: `cue.setValues`, `cue.pasteValues`, `cue.paste`, `cue.update`, `cue.record`.
- Presets: `preset.record`, `preset.update`, `preset.recordFromOutput`.
- Effects: `effect.create`, `effect.update`.
- Masters: `cuelist.setMaster`, `master.grand.set`, `master.blackout.toggle`.

**What "restrict" does** (decided, Q2):

- **Numbers (intensity, pan, zoom …) are clamped, with a toast.** Asking for more than allowed sets
  the highest allowed value, and a toast says so, e.g. "House lights are limited to 80% (_House lights
  stay readable_)". The slider shows the allowed band. A paste or preset that was clamped gets one
  toast for the whole change ("3 values were kept inside limits").
- **Colors and capabilities are refused.** Beacon can't guess the "nearest allowed color" in a way
  people would expect. The change is refused with the rule's name and notes, e.g. "_Cross stays warm
  white_: only Warm White and 3200K are allowed on the Cross".
- **Presets only** refuses a typed or dragged value and says which presets can be used. Copying and
  pasting preset references is allowed.
- **Playback is never blocked.** GO, Back, Jump and Release always work, even if a cue breaks a rule
  (see §6 for values that were recorded before the rule).

**Admins:** the change goes through unclamped. The UI shows a small warning ("outside the _House
lights_ limit") so it is deliberate, and the audit log records it (decided).

**The AI assistant:** a refused or clamped value comes back to it as a clear tool error or note with the
rule's name, so it can adjust its look rather than retry.

## 5. Approved presets

- An admin can mark a preset **Approved** (preset menu → Approve). It shows a small check badge.
- A rule with _approved presets may exceed_ lets approved presets go past it. That covers cases like
  "intensity 40–80%, except our Full Worship preset which is at 100%".
- If anyone other than an admin changes an approved preset, it stops being approved. The edit itself
  must then be within the limits, and the Compliance page lists it as "approval removed by edit".
- Approving and removing approval are audited.

## 6. Values that were there before the rule

Adding a rule doesn't change existing cues or presets by itself (decided, Q3):

- When an admin saves a new or changed **restrict** rule, the rule editor counts the existing values
  that break it ("12 cue and preset values break this rule") and offers:
  - **Fix them all now**, which clamps them in one undo step;
  - **Leave for later**, after which they play as recorded and stay on the Compliance page, each with a
    **Fix** button.
- Beacon never clamps on output behind the cue sheet's back, so the cue sheet and the stage always
  agree.

## 7. Compliance page

- **Admin only** (decided), as a page in the main menu and at its own URL (`#/compliance`), so it can
  be opened from a phone or another building. It reads well on a narrow screen.
- **Live list**, updated as things change. Each row shows:
  - **where** the value is: Live (and whose), Cue 3 · Worship Set, Preset "Sunset", Effect "Pulse",
    Grand master;
  - **fixture** and **attribute**;
  - **value** and **rule** (with mode);
  - **last changed by** and **when**.
- Grouped by rule, with filters for rule, cuelist and fixture, and a count for each rule.
- **Actions on a row:**
  - **Open**: jumps to the cue, preset or effect.
  - **Fix**: clamp, or choose a replacement color.
  - **Approve preset**.
  - **Accept**: an admin marks it as a known exception with a note. It stays visible under
    "Accepted" and drops out of the count.
- **Admin activity outside limits**: a second tab listing admin changes that went past a rule (from the
  audit log), so other admins can see them.
- **Export** to CSV and a printable view for the weekly check.
- **Badge:** a small count next to the Compliance menu item for admins when anything is open.
  It never shows to non-admins.
- How it works: the server keeps the list up to date as entities change (each cue, preset or effect is
  checked again when it is saved, and everything when a rule changes) and pushes it on a `compliance`
  WebSocket topic to users with the permission.

## 8. Audit log

Each limit hit is one audit entry, with:

- **who** (user, token, AI, console), the **command**, **fixture** and **attribute**;
- the **value asked for** and the **value allowed**;
- the **rule** and the **outcome**: clamped / refused / reported / admin override.

A fader drag that stays clamped for a while makes **one** entry per gesture: same actor, rule and
fixture within 2 seconds are combined, keeping the highest value asked for. The existing Audit Log
viewer gets a "Limits" filter.

## 9. Showing limits while programming

- **Fixture Controls:**
  - Sliders and encoders shade the range outside the limit and show a lock tick at the edge.
  - Swatches that aren't allowed are crossed out.
  - For a presets-only attribute, the manual controls are replaced by "Presets only" and the preset
    list.
- **Preset buttons:** a preset that would be clamped or refused shows a small warning dot. Approved
  presets show a check.
- **Cue sheet and Cue Editor:** values that break a rule get a red corner mark with the rule name on
  hover.
- **Rule editor** (Settings → Limits, admin):
  - A list of rules, each with an on/off switch, mode, coverage and a one-line summary.
  - An editor with a live "would flag N values right now" preview before saving.

## 10. Permissions

- New permission **`limits.manage`**: edit rules, approve presets, see the Compliance page and use Fix
  and Accept. By default it is Admin only, and it can't be given to Operators.
- "Admins are not bound by limits" means the **Admin role**. A user with the Editor role and `limits.manage`
  added still is bound (Q6).

## 11. Commands and storage

- Venue tables `limit_rules` and `master_limits`; preset `approvedBy`/`approvedAt`; a show table
  `compliance_accepted`. Venue migration plus export/import.
- Commands (all undoable, audited):
  - `limit.create`, `limit.update`, `limit.delete`, `limit.reorder`;
  - `masterLimit.set`;
  - `preset.approve`, `preset.unapprove`;
  - `compliance.fix`, `compliance.accept`, `compliance.unaccept`.
- REST: `GET /limits`, `GET /compliance`. MCP: a read-only `beacon://limits` resource, so the AI
  assistant knows the rules before it builds a look.

## 12. Build in phases

1. **Ranges and masters**:
   - intensity and other numeric ranges, and master limits;
   - report and restrict (clamp, with a toast);
   - admin bypass and audit;
   - the rule editor, with "Fix them all now / Leave for later" when a rule is saved;
   - a basic Compliance page (list, Open, Fix, CSV);
   - limit bands on sliders.
2. **Colors, capabilities and presets only**:
   - color and capability rules (refuse);
   - presets only, approved presets;
   - Accept (known exceptions), and Fix for colors;
   - badges in the cue sheet and on presets.
3. **Effects and polish**:
   - effect checking;
   - the printable view;
   - the compliance badge;
   - "never these colors" rules.

## 13. Decisions (2026-11-26)

- **Q1. Rules live on the venue.** Every show in the venue follows them.
- **Q2. Restrict clamps and tells you.** A value past the limit is set to the nearest allowed value
  (e.g. the highest allowed intensity), and a toast says so, e.g. "House lights are limited to 80%
  (_House lights stay readable_)". A paste or preset that was clamped gets one toast for the whole
  change. Colors and capabilities that aren't allowed are refused with a toast (there is no "nearest"
  to set them to).
- **Q3. Existing values: offer "Fix them all now" or "Leave for later"** when a rule is saved (§6). There's no output clamp.
- **Q4. Highlight is an option on each rule:** "Highlight obeys this rule" (default on).
- **Q5. Colors: "only these colors" in v1.** "Never these colors" can come later.
- **Q6. Only the Admin role is exempt.** Anyone else given `limits.manage` still is bound.
- **Q7. Rules always apply.** Shows are programmed ahead of time, so users with the Editor role must not be able to
  set values outside the limits while the show is unlocked. The `during` field is dropped.
- **Q8. Blackout is its own setting on a master limit,** allowed by default.
- **Q9. Operators see the rule's name and notes** when a limit stops a change.

## 14. Decisions (2026-12-23)

- **A preset past a range is applied and held at the limit.** The fixtures that would go past it get
  the limit as their own value and are unlinked from the preset for that type of value (later changes
  to the preset do not reach it). The person always gets a message that says so and names the limit.
- **Intensity effects are in phase 1.** An intensity swing with a fixed range (absolute, not relative)
  is kept inside the range. Other effects on a limited attribute are listed as "not checked".
- **AI assistants and API tokens follow their role.** One with the Admin role is exempt, and logged,
  like an admin. Any other role is bound. Consoles act as Operators and are bound.
- **A minimum is not a guarantee.** Limits check the values people set. A fixture no cue controls, a
  release and Blackout (unless denied) can still take it below the minimum.

As built in phase 2:

- **A color, function or value by hand that is not allowed is refused for the lights the limit
  covers only.** They keep what they had (and stay linked to their preset); the rest of the change,
  and the other lights, go through. A look for the whole stage works even when one light may not take
  its color.
- **Brightness is not part of a color.** A color is compared at full strength, so an allowed color may
  be dimmed. What a fixture makes of an allowed color (its nearest color wheel slot) is allowed.
- **A color set in part** (one emitter in a tracking cue, or in Live) is judged with what the light
  shows for the other emitters.
- **Not covered by a color limit:** a color wheel in front of a color mixing light, color temperature
  and color macro channels. "Presets only" or forbidden functions cover those.

As built in phase 3:

- **A swing past a range is made smaller; anything else is refused.** That goes for the whole effect,
  because its size and colors are the same for all lights it runs on. Leaving the limited lights out
  of the effect always works.
- **A relative effect is held for what is under it when it is set.** When that changes later, the
  effect stays as it is and the cue (or Live) is listed. Changing the effect with every fader move
  would leave it flat after a drag up and down.
- **Effects are checked one at a time.** Two effects that add up past a limit are not found.
- **"Never these colors"** looks at what the light shows, not at what was asked for: a light that
  cannot make red may be asked for it. Fix has no color to go to, so such an entry is changed by hand.
- **Compliance page:** filters by limit, by place (Live, Presets, Masters or one cuelist) and by
  fixture, and a second tab, **Done by admins**, read from the audit log for the open show. Fix all
  works per limit in each cue or preset shown: everything there that is past that limit is set right,
  for all lights.
- **Audit log:** lights that met a limit in the same way are one hit, so that a change to many lights
  stays small enough to keep. Entries of 0.32 and 0.33 with very many lights lost their details, so
  those are not on the "Done by admins" tab.
