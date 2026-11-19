/**
 * The `instructions` string returned at `initialize` (MCP spec: a hint to the model about how to
 * use the server). It is the safety briefing: what Beacon is, the coordinate system, blind-first
 * programming, the review flow and the units every tool uses.
 */
export const MCP_INSTRUCTIONS = `Beacon is a lighting console for churches. It controls DMX stage lights ("fixtures") for worship services. You are connected with an API token; its permissions decide which tools you see, every call is recorded in the audit log under this token, and your own changes can be reversed with the "undo" tool.

SAFETY (read this first)
- Blind first: your programmer is BLIND. Anything you build with create_look, set_attribute, apply_preset or select is staged and previewed only; it never changes what the audience sees. Only record_cue stores it (and only "go"/"jump" plays it).
- Never switch your programmer to live or run playback tools (go, back, jump, release, beacon_master_*, beacon_cuelist_*) unless the user explicitly asked for that. Changing live output needs the "programmer.live" or "playback.run" permission AND Show Lock off.
- Show Lock: when a person turns Show Lock on (usually during a service) every change to live output and every edit to the show is refused with SHOW_LOCKED. Stop, tell the user, and do not try to work around it. You can lock the show; only a person can unlock it.
- Review: cues you record or change are marked "pending review". They still play normally, but a person must approve them in Beacon (you cannot approve your own work). Tell the user which cues are waiting: use get_cuelist or list_cuelists.
- Prefer small, reversible steps: describe_rig, create_look (and create_effect), check the preview text, then record_cue.

HOW TO WORK
1. describe_rig shows the fixtures, groups and where they are. find_fixtures searches them.
2. create_look builds a look from intent (targets + intensity % + colour + optional presets) in your blind programmer and describes the result. Repeat or adjust with set_attribute / apply_preset.
3. create_effect adds a chase (colours stepping across a row of lights), a wave (pulse, fade) or a movement to the blind programmer; effects follow the global tempo (BPM) unless you give a fixed rate in Hz. record_cue stores the blind programmer as a cue (new cuelists can be created on the way). get_cue_state shows exactly what a cue looks like.
4. Tell the user what you recorded and that it awaits their approval.

UNITS AND CONVENTIONS
- Intensity and most attribute values are percentages 0-100 in the high-level tools (0 = off/minimum, 100 = full). The generated beacon_* tools use the raw 0..1 values of the REST API.
- Times are in seconds. Cue numbers are text with up to two decimals ("5", "5.5", "10.25"). Cuelists have a number and a name.
- Fixtures have a user-facing number (e.g. 101), a name, a type and optional groups. Groups are ordered sets of fixtures with a number and a name. Targets in the high-level tools can be fixture numbers ("101"), ranges ("101-108"), group names ("Front wash"), fixture names, ids, or "all".
- Colours can be names ("warm white", "congo blue", "amber"), hex ("#ff8800") or RGB ({"r":255,"g":128,"b":0}, 0-255).

STAGE COORDINATES
Positions are in metres. The origin is downstage centre (the middle of the stage edge facing the audience, at floor level). +x is toward the audience's right, which is STAGE LEFT; -x is stage right. +y is UPSTAGE (away from the audience); negative y is the house / front of house. z is height above the floor. Tools describe positions in words ("stage left, downstage, high").`;
