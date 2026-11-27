# Limits and compliance: design draft

Status: **draft for approval** (2026-11-26). Nothing here is built yet. Decisions already made are
marked *Decided*. The questions at the end need an answer before the build starts.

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
    | { kind: 'noColors', forbidden: ColorSwatch[], tolerance }
    | { kind: 'capabilities', forbidden: CapabilityRef[] }  // e.g. strobe, gobo shake
    | { kind: 'presetsOnly', categories?: PresetCategoryId[] },
  approvedPresetsMayExceed: boolean, // default false
  during?: 'always' | 'showLocked',  // see question Q7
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

| Value | How it is checked |
|---|---|
| `raw` | Directly against a range. |
| `capability` | Against forbidden capabilities. For a range rule, the capability's DMX range is compared to the range. |
| `color` | The color intent against allowed/forbidden swatches, using a perceptual distance (ΔE). The tolerance is set in plain words: exact / close / loose. |
| `preset` (reference) | The preset is resolved for each fixture and its values are checked. If the preset is **approved** and the rule allows approved presets to exceed it, it passes. |
| Effects | Intensity effects are checked by their lowest and highest point (base ± size). Color chases check every color in the chase. Effects that can't be worked out are reported as "not checked" on the Compliance page, never silently passed. |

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

**What "restrict" does** (recommended, Q2):

- **Numbers (intensity, pan, zoom …) are clamped.** Pushing the house lights fader to 100% stops at
  80%. The slider shows the allowed band, and a small "limited" marker shows while clamped. A paste
  or a preset applies with the values clamped, and a toast says "3 values were kept inside limits".
- **Colors and capabilities are refused.** Beacon can't guess the "nearest allowed color" in a way
  people would expect. The change is refused with the rule's name and notes, e.g. "*Cross stays warm
  white*: only Warm White and 3200K are allowed on the Cross".
- **Presets only** refuses a typed or dragged value and says which presets can be used. Copying and
  pasting preset references is allowed.
- **Playback is never blocked.** GO, Back, Jump and Release always work, even if a cue breaks a rule
  (see §6 for values that were recorded before the rule).

**Admins:** the change goes through unclamped. The UI shows a small warning ("outside the *House
lights* limit") so it is deliberate, and the audit log records it (decided).

**The AI assistant:** a refused or clamped value comes back to it as a clear tool error or note with the
rule's name, so it can adjust its look rather than retry.

## 5. Approved presets

- An admin can mark a preset **Approved** (preset menu → Approve). It shows a small check badge.
- A rule with *approved presets may exceed* lets approved presets go past it. That covers cases like
  "intensity 40–80%, except our Full Worship preset which is at 100%".
- If anyone other than an admin changes an approved preset, it stops being approved. The edit itself
  must then be within the limits, and the Compliance page lists it as "approval removed by edit".
- Approving and removing approval are audited.

## 6. Values that were there before the rule

Adding a rule doesn't change existing cues or presets. Recommended (Q3):

- Existing values that break a **restrict** rule are listed on the Compliance page with a **Fix** button
  (admin): clamp these values, or replace a color with a chosen allowed one. A fix is one undo step.
- Until they are fixed, they still play as recorded. The other option is to also clamp them on output
  (an engine layer just before the masters). That guarantees the room never goes past the rule, but
  then the cue sheet and the stage disagree. This could be offered per rule as "Hard limit (also clamp
  output)", off by default.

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
- "Admins are not bound by limits" means the **Admin role**. A Programmer with `limits.manage`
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
   - report and restrict (clamp);
   - admin bypass and audit;
   - the rule editor;
   - a basic Compliance page (list, Open, CSV);
   - limit bands on sliders.
2. **Colors, capabilities and presets only**:
   - color and capability rules (refuse);
   - presets only, approved presets;
   - Fix and Accept;
   - badges in the cue sheet and on presets.
3. **Effects and polish**:
   - effect checking;
   - the optional hard-limit output clamp (if chosen in Q3);
   - the printable view;
   - the compliance badge;
   - a "while Show Lock is on only" option (if chosen in Q7).

## 13. Questions for you

Each has a recommendation.

- **Q1. Where do rules live?** On the **venue** (recommended), so every show follows them. Or per show.
- **Q2. What restrict does:** clamp numbers and refuse colors/capabilities (recommended). Or refuse
  everything that breaks a rule.
- **Q3. Values recorded before a rule existed:** report them and offer Fix, and keep playing them as
  recorded (recommended). Should a per-rule **Hard limit** that also clamps the output be offered?
- **Q4. Highlight** (the full-white locate) normally goes to full. Should it obey intensity limits?
  Recommended: yes for restrict rules, with the highlight capped at the limit, because a locate
  in the middle of a service is exactly what the rule guards against.
- **Q5. Color rules:** "only these colors" and "never these colors": are both needed, or is
  "only these colors" enough for v1?
- **Q6. "Admins are not bound":** does this mean only the Admin role (recommended), or anyone given
  `limits.manage`?
- **Q7. When rules apply:** always (recommended for v1). Or should some rules apply only while Show Lock
  is on (during the service), so programming on a Tuesday is free and Sunday is protected?
- **Q8. Grand master minimum and Blackout:** if the grand master has a minimum of 50%, is Blackout
  still allowed? Recommended: Blackout is its own setting on the master limit (allow by default),
  because it's an emergency action.
- **Q9. Should Operators see that a limit exists?** For example, a fader that stops at 80% with a lock
  tick, without the rule's name. Or the full name and notes (recommended, because it explains why).
