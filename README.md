# Beacon

Beacon is a free, open-source (GPL-3.0), web-based DMX lighting control app built for churches.
It is cue/cuelist-centric, API-first (everything the UI does goes through a public, documented
command API), and AI-ready through a built-in MCP server. It is designed to be safe for Sunday
volunteers and fast for trained lighting directors.

The full product and technical specification lives in [docs/SPEC.md](docs/SPEC.md). Contributor
rules are in [docs/CONVENTIONS.md](docs/CONVENTIONS.md).

## Quick start

Requirements: Node.js 24 (see `.nvmrc`) and pnpm 12 (via corepack).

```sh
# If Node is installed through nvm, load it first:
export NVM_DIR="$HOME/.nvm"; . "$NVM_DIR/nvm.sh"; nvm use 24
corepack enable   # makes the pinned pnpm version available

pnpm install
pnpm build

# 1. Create the first Admin (works while the server is stopped or running).
node apps/server/dist/main.js create-admin --name Admin --pin 1234

# 2. Run the server. For development (TypeScript source, no build needed) use instead:
#      pnpm --filter @beacon/server dev
node apps/server/dist/main.js
```

The server listens on `http://127.0.0.1:8080` (localhost only by default) and keeps its data in
a per-OS directory (see [apps/server/README.md](apps/server/README.md); override with
`BEACON_DATA_DIR`).

1. Open <http://127.0.0.1:8080/api/docs> for the interactive API reference. The raw OpenAPI
   document is at `/api/v1/openapi.json`.
2. Sign in and set a DMX channel from the command line:

   ```sh
   curl -s -c cookies.txt -H 'content-type: application/json' \
     -d '{"name":"Admin","pin":"1234"}' http://127.0.0.1:8080/api/v1/auth/login

   # Universe 1, channel 10 to full
   curl -s -b cookies.txt -H 'content-type: application/json' \
     -d '{"universe":1,"channel":10,"value":255}' \
     http://127.0.0.1:8080/api/v1/commands/output.setChannelTest

   # Release it again
   curl -s -b cookies.txt -H 'content-type: application/json' \
     -d '{"universe":1,"channel":10,"value":null}' \
     http://127.0.0.1:8080/api/v1/commands/output.setChannelTest
   ```

3. Watch it arrive: open [sACNView](https://www.sacnview.org/) (or any sACN / E1.31 monitor) on a
   computer on the same network and view universe 1. A fresh install sends **sACN multicast on
   universes 1-16** (priority 100, source name "Beacon") on the system's default network
   interface, so universe 1 slot 10 shows 255. To pick another interface, or to send Art-Net or
   sACN unicast instead, change the output configuration:

   ```sh
   curl -s -b cookies.txt http://127.0.0.1:8080/api/v1/outputs/interfaces   # your NICs
   curl -s -b cookies.txt -X PUT -H 'content-type: application/json' \
     -d '{"universes":[{"universe":1,"outputs":[{"protocol":"artnet","mode":"unicast","unicastAddresses":["192.168.1.50"]}]}]}' \
     http://127.0.0.1:8080/api/v1/outputs
   ```

   `PUT /api/v1/outputs` applies live: the new outputs start before the old ones stop, so DMX does
   not drop out. `GET /api/v1/outputs/nodes` lists Art-Net nodes on the network.

## Web UI

The browser UI (`apps/web`, `@beacon/web`) is a React 19 + Vite app. It talks to the server
through the typed `@beacon/client` package and has a dockable, pop-out-able panel workspace
(shows, output monitor, output settings, channel test, and a 3D visualizer placeholder).

**Production / one process.** After `pnpm build` the server serves `apps/web/dist` itself on the
same origin as the API, so `http://127.0.0.1:8080/` is the app (client-side routes fall back to
`index.html`; `/api/*` is untouched). Set `BEACON_WEB_DIR` to serve a different build, or
`BEACON_WEB_DIR=off` to serve the API only. A server without a built UI serves no pages.

**Development with hot reload.** Run the server and the Vite dev server together:

```sh
node apps/server/dist/main.js create-admin --name Admin --pin 1234   # once
pnpm dev     # server on 127.0.0.1:8080 + web on http://0.0.0.0:5173
```

Open <http://localhost:5173> (or the machine's LAN address from another device). Vite proxies
`/api` (including the WebSocket) to the server on `127.0.0.1:8080` without rewriting the
`Origin`/`Host` headers, so the server's same-origin checks and the `SameSite=Strict` session
cookie behave as in production. Caveat: because the proxy connects from loopback, the
loopback-only first-run `/setup` is reachable through it from any device on your network. Only
use the dev server on a network you trust.

**Browser smoke test (opt-in, not part of `pnpm test`).** Needs a Chromium and a build:

```sh
pnpm --filter @beacon/web exec playwright install chromium   # once
pnpm build && pnpm --filter @beacon/web e2e
```

It starts a throwaway server (temp data directory, no network output) serving the built UI,
signs in, opens the 3D placeholder panel and creates a show. Set `E2E_SHOTS=<dir>` to also save
screenshots.

## Status

Early development. **Milestone 1 ("Server core")** is implemented:

- `packages/core` (`@beacon/core`): domain model (zod schemas), permissions, errors, the command
  registry framework, command definitions, the WebSocket protocol and the output configuration
  schema (with the fresh-install default).
- `packages/protocols` (`@beacon/protocols`): sACN (E1.31) and Art-Net 4 encoders, decoders,
  transports, Art-Net discovery and network interface listing.
- `packages/engine` (`@beacon/engine`): the engine worker thread (frame loop, shared-memory
  universe buffers, merge pipeline, watchdog, pluggable output sinks) and an optional synthetic
  benchmark workload.
- `apps/server` (`@beacon/server`): Fastify REST + WebSocket server, OpenAPI document and docs,
  SQLite persistence (venues, shows, snapshots, settings, audit), users, roles and API tokens,
  and the real engine wired to sACN and Art-Net output.
- `bench` (`@beacon/bench`): engine benchmark at 16/64/256/512 universes with real sACN output
  (`pnpm bench`, see [bench/README.md](bench/README.md)).

Not yet there: fixtures and patching (M2), fixture controls, cuelists and playback (M3), the full web
UI (M2 ships the workspace shell), MCP server, effects, hardware surfaces, Enttec USB output and RDM. Until fixtures exist,
`output.setChannelTest` is the way to drive raw DMX channels.

## Development

```sh
pnpm install
pnpm typecheck && pnpm lint && pnpm test && pnpm build && pnpm format:check
```

| Script           | What it does                                                             |
| ---------------- | ------------------------------------------------------------------------ |
| `pnpm dev`       | Server (`:8080`) and web dev server (`:5173`) together                   |
| `pnpm build`     | Compile every package to `dist/` (`pnpm -r build`)                       |
| `pnpm typecheck` | `tsc --noEmit` in every package (no build needed)                        |
| `pnpm test`      | Run all Vitest projects once (`pnpm test:watch` to watch)                |
| `pnpm lint`      | ESLint (flat config, typescript-eslint type-checked rules)               |
| `pnpm format`    | Format everything with Prettier (`format:check` to verify)               |
| `pnpm bench`     | Engine benchmark (about a minute; `pnpm bench --quick` for a short pass) |

Tests and typechecking consume workspace packages from TypeScript source through the
`@beacon/source` export condition, so you never need to build before testing. (One test of the
server compiles it and runs the compiled engine; it is skipped until the packages are built.)
See [docs/CONVENTIONS.md](docs/CONVENTIONS.md#package-resolution).

## License

GPL-3.0-only. See [LICENSE](LICENSE).
