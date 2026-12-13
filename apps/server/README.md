# @beacon/server

The Beacon server: a Fastify app that serves the REST + WebSocket API (SPEC §9), the OpenAPI
document and interactive docs, owns persistence (SQLite), authentication and the command
registry, and runs the DMX engine (`@beacon/engine`) with sACN and Art-Net output
(`@beacon/protocols`).

## Running

```sh
pnpm build
node apps/server/dist/main.js [serve]            # start the server (default command)
node apps/server/dist/main.js create-admin --name Admin --pin 1234

pnpm --filter @beacon/server dev                  # same, from TypeScript source (tsx)
pnpm --filter @beacon/server dev create-admin --name Admin --pin 1234
```

`beacon-server` stops gracefully on SIGINT/SIGTERM: the engine ends its sACN streams with
stream-terminated packets and the databases are closed.

**Stopping from another process.** While serving, the server writes `<data dir>/server.run.json`
(`pid`, `host`, `port`, `url`; removed on a clean exit) and checks every 500 ms for
`<data dir>/server.stop`. Creating that file starts the same graceful shutdown as SIGTERM, which
Windows cannot send between processes. The Windows tray app uses it (see `packaging/README.md`).
It is a file rather than an endpoint so there is no network surface: only a process that can
write the data directory can stop the server. A leftover stop file is deleted at start.

### Command line

| Option                 | Environment                                  | Default                                                            |
| ---------------------- | -------------------------------------------- | ------------------------------------------------------------------ |
| `--data-dir <path>`    | `BEACON_DATA_DIR`                            | per OS, see below                                                  |
| `--host <address>`     | `BEACON_HOST`                                | the `network.host` setting, `127.0.0.1` (localhost)                |
| `--port <number>`      | `BEACON_PORT`                                | the `network.port` setting, `8080`                                 |
| `--log-level <level>`  | `BEACON_LOG_LEVEL`                           | `info` (`trace`, `debug`, `info`, `warn`, `error`, `silent`)       |
| -                      | `BEACON_TLS_CERT` and `BEACON_TLS_KEY`       | PEM files: serve HTTPS with them, else the `network.https` setting |
| `--pin` / `--password` | `BEACON_ADMIN_PIN` / `BEACON_ADMIN_PASSWORD` | `create-admin` only                                                |

The built web UI (`apps/web/dist`) is served from the same port when it exists, with `index.html`
as the fallback for page routes (never for `/api/*`). `BEACON_WEB_DIR=<path>` serves another
build; `BEACON_WEB_DIR=off` serves the API only.

`create-admin` writes an Admin straight into the data directory, so it also recovers a lost
Admin login. On a fresh install you can instead open the server URL from the same machine and
call `POST /api/v1/setup`.

LAN access is opt-in: bind to `0.0.0.0` (via `--host` or the `network.host` setting, applied on
restart) only when you mean it.

### Data directory

| OS      | Default                                            |
| ------- | -------------------------------------------------- |
| Linux   | `$XDG_DATA_HOME/beacon` or `~/.local/share/beacon` |
| macOS   | `~/Library/Application Support/Beacon`             |
| Windows | `%APPDATA%\Beacon`                                 |

It holds `system.sqlite` (users, sessions, tokens, settings including the output
configuration, audit log), `venues/` and `shows/` (one SQLite file each), `snapshots/` and
`backups/` (copies taken before every schema migration).

## DMX output

On start the server runs the engine with the output configuration stored in the `outputs`
setting. A fresh install uses `DEFAULT_OUTPUT_CONFIG` from `@beacon/core`: universes 1-16, each
sent as sACN multicast at priority 100 with the source name "Beacon", at 44 Hz.

| Endpoint                                      | Permission         | Purpose                                           |
| --------------------------------------------- | ------------------ | ------------------------------------------------- |
| `GET /api/v1/outputs`                         | `show.view`        | The output configuration                          |
| `PUT /api/v1/outputs`                         | `output.configure` | Validate, apply live and save a new configuration |
| `GET /api/v1/outputs/interfaces`              | `output.configure` | Local IPv4 interfaces                             |
| `GET /api/v1/outputs/nodes`                   | `output.configure` | Art-Net discovery (`?timeoutMs=`, `?interface=`)  |
| `POST /api/v1/commands/output.setChannelTest` | `output.configure` | Force a raw channel (value `null` releases it)    |

- Each universe maps to one or more outputs: sACN (multicast or unicast, priority, source name,
  optional sync universe, preview flag, interface) and Art-Net (broadcast or unicast,
  port-address, interface). `port` overrides the UDP destination port of unicast outputs. Enttec
  USB outputs are part of the schema but not implemented yet; `PUT /outputs` rejects them.
- The engine provides universes `1..N` where `N` is the highest configured universe (at least
  16). Outputs that share everything a transport cannot vary per universe (protocol, mode,
  interface, source name, priority, sync, port) share one transport.
- **Applying a configuration is make-before-break.** `RealEngine` starts a new `EngineHost`
  with the new sinks, switches to it, then stops the old one (sending sACN stream-terminated
  packets). There is no gap in output; for a moment both hosts send identical values (two sACN
  sources with different CIDs, or duplicate Art-Net packets), which receivers merge. If the new
  outputs cannot be opened (for example a missing network interface) the call fails with 409 and
  the old configuration keeps running and stays saved. Test channels, Grand Master and
  Blackout are mirrored and carried over.
- If the engine cannot start at boot the server logs the error and keeps serving, so an Admin
  can fix the configuration with `PUT /outputs`. `GET /api/v1/status` reports the engine
  counters (frame time, jitter, packets sent, restarts).
- The WebSocket topics `engine.stats` (about 1 Hz) and `engine.events` (engine errors and
  watchdog restarts) carry engine health; `output:N[-M]` streams raw DMX.

## Rig: profiles, fixtures and patch

All rig commands and read endpoints work on the **venue of the currently open show** (409
"No show is open" otherwise). Repository code is keyed by venue id, so targeting another venue
later only changes how the id is resolved (`commands/rig-support.ts`).

| Command                                                                         | Permission     | Undoable |
| ------------------------------------------------------------------------------- | -------------- | -------- |
| `profile.add`, `profile.update`, `profile.delete`                               | `library.edit` | yes      |
| `fixture.add`, `.update`, `.patch`, `.unpatch`, `.move`, `.delete`, `.renumber` | `patch.edit`   | yes      |
| `undo`, `redo`                                                                  | `show.view`    | no       |

By default the Editor role (key `programmer`) can manage profiles but not the patch; only
Admins patch. All are `showEdit` (blocked by Show Lock for API/MCP callers).

| Endpoint                                                                                       | Permission      |
| ---------------------------------------------------------------------------------------------- | --------------- |
| `GET /profiles`, `GET /profiles/:id`                                                           | `show.view`     |
| `GET /fixtures` (`?universe=`, sorted by number), `GET /fixtures/:id`                          | `show.view`     |
| `GET /patch` (per universe: fixtures in address order, free ranges, unpatched, conflicts)      | `show.view`     |
| `GET /patch/next-free?universe=&footprint=&count=` (suggests a later universe when full)       | `show.view`     |
| `GET /history` (the caller's own undo/redo stacks)                                             | `show.view`     |
| `POST /profiles`, `PATCH/DELETE /profiles/:id`, `POST /fixtures`, `PATCH/DELETE /fixtures/:id` | run the command |

Bulk edits (patch, move, renumber, ...) are commands only: `POST /commands/fixture.patch` etc.

Patch rules: fixture numbers are unique (409; checked on the final state, so numbers can be
swapped in one call); address + footprint must end by 512 (409, never overridable); overlaps are
rejected with 409 listing the pairs unless `allowOverlap: true`; a universe with no output
configured is only a warning. Every bulk command is one SQLite transaction: a rejected item
leaves nothing changed. Non-fatal findings come back in `warnings`.

**Storage.** Entities are `(id, data JSON)` rows. Venue migration 2 adds _virtual generated
columns_ over the fixture JSON, indexed: `number` (**UNIQUE**), `universe`, `profile_id`. The
unique index makes the database itself refuse duplicate fixture numbers (also protecting undo and
future importers), and the other two serve `?universe=` and "which fixtures use this profile".
Virtual columns cost no storage and migrate existing venues in place. Because a unique index is
checked per statement, bulk writes delete the rows being replaced before re-inserting them
(`EntityWriter.putMany`), which lets fixtures trade numbers.

### Fixture library (`routes-library.ts`)

The server serves the shared fixture library (the Open Fixture Library snapshot plus the
user's own fixtures) so the UI can search it and add fixtures without bundling it.

- **Where the library lives.** `BEACON_LIBRARY_DIR` (or the `libraryDir` server option), else
  `packages/fixtures/library` of the monorepo when present. It holds `ofl/index.json` plus one
  JSON profile per fixture; build it with `pnpm --filter @beacon/fixtures library:update-ofl`
  (the snapshot is not committed). Without it the library routes still answer, with
  `available: false` and a hint, so the UI can explain instead of failing.
- **User library.** Profiles saved with `POST /library/user` are stored as files in
  `<dataDir>/library/user/` and appear in search with `source: "user"`. They are server-wide, not
  per show, and survive show deletion.
- **Routes** (all under `/api/v1`): `GET /library/status`, `/library/search?q=&manufacturer=&limit=`,
  `/library/manufacturers`, `/library/fixtures/:key` (the profile and its license) need
  `show.view`. `POST /library/import` (raw file body, up to 20 MB, `?filename=&manufacturer=`)
  converts a GDTF, QLC+ `.qxf`, OFL `.json` or Beacon file and **only previews** the result.
  `POST /library/user` and `DELETE /library/user/:key` need `library.edit`. Putting a profile
  into a venue is the ordinary `profile.add` command, so it is undoable and audited like the
  rest of the rig.

### Undo/redo and change recording (SPEC §9.5)

- History is **per actor** (user id or token id) **per show**, bounded to 200 entries and kept in
  **memory** (it is lost on restart; persisting it is planned). Venue edits are recorded in the
  history of the show that was open at the time. Undo/redo only touch the caller's own entries.
- A new recorded edit clears the actor's redo stack.
- Undo applies in one transaction per database. It restores each entity by applying the
  _inverse diff_ to the entity's **current** document, so fields someone else changed since are
  kept; when the current document differs from what the entry expects, `warnings` says so. An
  entity deleted since cannot be restored (warning). A step that cannot be applied at all (for
  example the fixture number was taken since) is discarded with a warning, so earlier steps stay
  reachable. If a step spans two databases (venue and show) it is atomic per database, not across.
- `fixture.move` calls by the same actor on the same set of fixtures, each within 1 s of the
  previous, merge into one undo entry (dragging in the 2D plan). A drag that ends where it
  started leaves no entry.
- `undo` / `redo` emit `show.changes` like any edit and are audited.

**How a command opts in** (this is all M3's cue/preset/group commands need):

1. Define the command with `undoable: true` in `@beacon/core` (this also sets `showEdit`).
2. Make sure its entity table is registered with `registerDocTable({ scope, table, entity,
parse, label })` in `src/undo/doc-tables.ts` (venue `profiles`, `fixtures`, `groups` are).
   Tables with extra columns (e.g. `cues.cuelist_id`) supply a custom `insert` and `parentId`.
3. In the handler, write through an `EntityWriter` (`new EntityWriter(ctx.recorder, 'show',
showId, db)`; see `openRigSession`), inside `db.transaction(...)`:
   `writer.putMany(table, [{ after, before }])` and `writer.remove(table, [{ id, before }])`.
   Passing `before` (the document you already loaded) saves a read; `null` means "new".
4. Optionally set `ctx.recorder.summary` ("Recorded cue 5") and, for bursts,
   `ctx.recorder.coalesce = { key, windowMs }`.

That is all: `undoMiddleware` turns the recorder into a history entry after a successful call, and
`changesMiddleware` turns the same recorded before/after documents into `show.changes` events
(`call.scratch.get('changes')` is the recorder). Commands that do not use the writer keep
using the hand-written mappers in `commands/middleware.ts`.

**Event shapes** for recorded changes: create is one `add` op at path `""` with the whole
document; update is the JSON patch between before and after (a drag sends
`replace /position/x`); delete has an empty patch. Entities with an identical event share one
event with several `ids`. A call that would need more than 100 events sends one event per entity
and op with **`patch: []` and all ids**, which means "refetch these". Not yet cascaded: deleting
a fixture does not remove it from `groups` (arrives with the group commands in M3).

## Architecture notes

- `src/server.ts`: `createServer()` builds everything; nothing listens until `listen()`. Tests
  use `app.inject()` and a `FakeEngine` by default. Pass `engine` to use another
  `EngineFacade`; the server starts it when ready and stops it on close.
- `src/engine/`: `EngineFacade` (what the server needs from an engine), `FakeEngine`,
  `RealEngine` (an adapter over `EngineHost`), `output-plan.ts` (pure: output configuration to
  transport plan and validation) and `sinks.ts` (the sink module the engine **worker** loads).
- The sink module is loaded inside the worker thread, in source mode (Vitest, tsx; the worker
  is started with `--conditions=@beacon/source` and Node strips types) and in built mode
  (`dist/engine/sinks.js`). Keep `sinks.ts` and `output-plan.ts` to erasable TypeScript syntax
  (no enums, namespaces or constructor parameter properties).

## Tests

`pnpm --filter @beacon/server test`. The M1 exit test (`test/m1-exit.test.ts`) starts the server
with the real engine, sends sACN and Art-Net unicast to loopback sockets, sets a channel through
the API and checks the packets; it also covers live `PUT /outputs`. `test/built-smoke.test.ts`
compiles the server and runs the compiled engine under plain `node` (skipped until
`pnpm build` has produced the dependencies' `dist`).
