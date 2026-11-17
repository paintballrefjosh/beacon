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

Not yet there: fixtures and patching (M2), the programmer, cuelists and playback (M3), the web
UI, MCP server, effects, hardware surfaces, Enttec USB output and RDM. Until fixtures exist,
`output.setChannelTest` is the way to drive raw DMX channels.

## Development

```sh
pnpm install
pnpm typecheck && pnpm lint && pnpm test && pnpm build && pnpm format:check
```

| Script           | What it does                                                             |
| ---------------- | ------------------------------------------------------------------------ |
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
