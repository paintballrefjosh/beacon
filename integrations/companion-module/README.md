# Beacon module for Bitfocus Companion

Control [Beacon](../../README.md) from a Stream Deck (or any surface Companion supports): GO, Back and
Release cuelists, set masters and Grand Master (including encoders), Blackout, House Look, tap tempo,
and run any other Beacon command. Buttons light up from live state: active cue, fading, blackout,
beat.

The module talks to Beacon only through its public API: REST for commands and for loading state,
and the WebSocket for live updates (`playback` topic: cuelists, masters, tempo; `show.changes`). It is
built on [`@beacon/client`](../../packages/client).

## Requirements

- A Companion that supports module API 2.2 (`@companion-module/base` 2.2.2). The base package's
  compatibility table lists Companion 5.1 for 2.2 as "unconfirmed", so check the module loads on your
  version. The module runs on Node 22 inside Companion.
- A Beacon server that Companion can reach. Beacon listens on `localhost` only by default: when
  Companion runs on another machine, enable LAN access in Beacon's network settings.

## Create an API token in Beacon

1. Sign in to Beacon as an Admin and open **Admin > API tokens**.
2. Create a token, for example named `Companion`, with the **Operator** role. Operator can run
   playback commands and read the show, which is all the module's buttons need. Use a custom
   permission set only if you know which commands you will run (`playback.run` and `show.view` at
   minimum).
3. Copy the secret (it starts with `bcn_`). Beacon shows it once.

Revoking the token in Beacon stops the module at once (status "Token rejected").

Show Lock: while Beacon's Show Lock is on, API tokens may still run playback commands (GO, masters,
blackout, House Look...), but edits are refused. The module's status line and the `show_locked`
variables tell you when it is on.

## Install in Companion

Build the module (from the repository root):

```sh
pnpm install
pnpm --filter beacon-companion-module build
```

The build runs `tsc`, bundles everything (including `@beacon/client`) with `companion-module-build`
and writes:

- `integrations/companion-module/dist/companion/` is a **developer modules folder** holding one module,
  `beacon-dmx/` (`main.js`, `package.json`, `companion/manifest.json`).
- `integrations/companion-module/dist/beacon-dmx-<version>.tgz` is the same module as a package.

To use it:

- **Developer modules path:** in Companion's settings set the **developer modules path** to the
  absolute path of `integrations/companion-module/dist/companion`, and restart Companion. The module
  **Beacon** appears under the manufacturer "Beacon" when you add a connection.
- **Package:** import the `.tgz` with Companion's module import (Modules page) if your Companion
  version offers it.

## Configure the connection

Add a connection, choose **Beacon**, and fill in:

| Field                          | Meaning                                                                                                     |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Beacon host                    | IP address or name of the Beacon machine                                                                    |
| Port                           | Beacon's port (default 8080)                                                                                |
| Use TLS (https)                | Tick when Beacon serves HTTPS                                                                               |
| Accept self-signed certificate | For Beacon's self-signed TLS certificate. Turns certificate checking off for this module's own process only |
| API token                      | The `bcn_...` token (stored as a secret)                                                                    |

The connection status in Companion says what is wrong in plain words: _Token rejected_, _Cannot reach
Beacon at host:port_, bad settings, or _Connected ... Show Lock is on_. If Beacon is down at start-up
the module keeps retrying; if the connection drops later it reconnects by itself and reloads all state.

## Actions

Cuelists are chosen by number from a dropdown filled with the open show's cuelists (you can also type a
number or drive it with an expression).

| Action                                                | Beacon command                                    |
| ----------------------------------------------------- | ------------------------------------------------- |
| Cuelist: GO / Back / Release                          | `cuelist.go` / `cuelist.back` / `cuelist.release` |
| Cuelist: Pause / resume (toggle, pause, resume)       | `cuelist.pause`                                   |
| Cuelist: Jump to cue                                  | `cuelist.jump` (by cue number, e.g. `5.5`)        |
| Cuelist: Set master level / Change master level (+/-) | `cuelist.setMaster`                               |
| Grand Master: Set level / Change level (+/-)          | `master.grand.set`                                |
| Blackout (toggle, on, off)                            | `master.blackout.toggle`                          |
| Release all cuelists                                  | `cuelist.releaseAll`                              |
| Restore house look                                    | `playback.restoreHouseLook`                       |
| Tap tempo / Set tempo                                 | `tempo.tap` / `tempo.set`                         |
| Advanced: Run command                                 | any command in `GET /commands`                    |

The "+/-" actions add a percentage to the current level; put them on a button's rotate left/right for an
encoder (the Grand Master and cuelist master presets do this). **Run command** lists only the commands
the token's permissions allow, with their arguments (`name: Title {required, optional?}`), and takes
the arguments as JSON, for example `{"level": 0.5}`. Show Lock and permission errors are written to the
Companion log with an explanation.

## Feedbacks

| Feedback                                                               | Default style                                        |
| ---------------------------------------------------------------------- | ---------------------------------------------------- |
| Cuelist: active (optionally for one cue number)                        | white on green                                       |
| Cuelist: running (fading or releasing)                                 | black on amber                                       |
| Cuelist: paused (fade and timers frozen)                               | white on blue                                        |
| Cuelist: has a next cue                                                | white on dark grey                                   |
| Cuelist: master level at or above X%                                   | white on green                                       |
| Grand Master: level at or above X%                                     | white on green                                       |
| Blackout on                                                            | white on red                                         |
| Tempo: beat flash                                                      | black on white                                       |
| Connected to Beacon                                                    | white on green (invert it to flag a lost connection) |
| Cuelist: status colors (advanced; one feedback for active and running) | configurable                                         |

The beat flash follows the beat position Beacon reports (about ten times a second while a cuelist or
effect is running), so it flashes while something is playing.

## Variables

Replace `<n>` with a cuelist number. Cuelists 1 to 8 always exist as variables; the other cuelists of the
open show are added automatically.

- `cuelist_<n>_name`, `cuelist_<n>_active_cue`, `cuelist_<n>_active_cue_name`, `cuelist_<n>_next_cue`,
  `cuelist_<n>_next_cue_name`, `cuelist_<n>_master` (percent)
- `grand_master` (percent), `blackout` (`ON`/`OFF`), `bpm`
- `show_name`, `show_locked` (`ON`/`OFF`), `show_locked_by`, `server_status`

Use them in button text as `$(connection-label:cuelist_1_active_cue_name)`.

## Presets

- **Cuelists:** for cuelists 1 to 8, GO (shows the active cue name; green when active, amber while
  fading), Back, Release, and a master button (press for 100%, rotate for +/- 5%).
- **Masters and house:** Blackout (red when on), Grand Master encoder, Release all, House look.
- **Tempo and status:** Tap tempo (flashes on the beat, shows BPM) and a connection/show status button.

Preset button text refers to the connection by its label; if you rename the connection, re-add the preset
buttons (or edit the text) so the variables resolve.

## Development

```sh
pnpm --filter beacon-companion-module typecheck
pnpm --filter beacon-companion-module test
```

- `src/main.ts` is the Companion instance (default export, as the 2.x module API requires).
- `src/connection.ts` keeps `src/store.ts` in sync with the server (REST resync, WebSocket events,
  reconnect); `actions.ts`, `feedbacks.ts`, `variables.ts` and `presets.ts` read the store.
- Tests mock Companion's `InstanceBase` and run a real in-process Beacon server (`FakeEngine`) for the
  integration test.

## Licensing

This package is GPL-3.0-only like the rest of Beacon, and the packaged module declares `GPL-3.0-only` in
its manifest because it bundles `@beacon/core` and `@beacon/client`. Companion's own tooling prefers module
sources under MIT; the build therefore passes `--ignore-license-rules` (a warning, not an error). Submitting
the module to Bitfocus's public module registry would need a licensing decision first. The manifest's
`repository` and `bugs` URLs are placeholders until Beacon has a public home.
