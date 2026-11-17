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

### Command line

| Option                 | Environment                                  | Default                                                      |
| ---------------------- | -------------------------------------------- | ------------------------------------------------------------ |
| `--data-dir <path>`    | `BEACON_DATA_DIR`                            | per OS, see below                                            |
| `--host <address>`     | `BEACON_HOST`                                | the `network.host` setting, `127.0.0.1` (localhost)          |
| `--port <number>`      | `BEACON_PORT`                                | the `network.port` setting, `8080`                           |
| `--log-level <level>`  | `BEACON_LOG_LEVEL`                           | `info` (`trace`, `debug`, `info`, `warn`, `error`, `silent`) |
| `--pin` / `--password` | `BEACON_ADMIN_PIN` / `BEACON_ADMIN_PASSWORD` | `create-admin` only                                          |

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
