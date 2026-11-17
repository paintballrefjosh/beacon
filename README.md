# Beacon

Beacon is a free, open-source (GPL-3.0), web-based DMX lighting control app built for churches.
It is cue/cuelist-centric, API-first (everything the UI does goes through a public, documented
command API), and AI-ready through a built-in MCP server. It is designed to be safe for Sunday
volunteers and fast for trained lighting directors.

The full product and technical specification lives in [docs/SPEC.md](docs/SPEC.md). Contributor
rules are in [docs/CONVENTIONS.md](docs/CONVENTIONS.md).

## Status

Early development (Milestone 1, "Server core"). Currently implemented:

- `packages/core` (`@beacon/core`): domain model (zod schemas), permissions, errors, the
  command registry framework and command definitions, and the WebSocket protocol schemas.

## Development setup

Requirements: Node.js 24 (see `.nvmrc`) and pnpm 12 (via corepack).

```sh
# If Node is installed through nvm, load it first:
export NVM_DIR="$HOME/.nvm"; . "$NVM_DIR/nvm.sh"; nvm use 24
corepack enable   # makes the pinned pnpm version available
pnpm install
```

## Scripts

| Script           | What it does                                               |
| ---------------- | ---------------------------------------------------------- |
| `pnpm build`     | Compile every package to `dist/` (`pnpm -r build`)         |
| `pnpm typecheck` | `tsc --noEmit` in every package (no build needed)          |
| `pnpm test`      | Run all Vitest projects once (`pnpm test:watch` to watch)  |
| `pnpm lint`      | ESLint (flat config, typescript-eslint type-checked rules) |
| `pnpm format`    | Format everything with Prettier (`format:check` to verify) |

Tests and typechecking consume workspace packages from TypeScript source through the
`@beacon/source` export condition, so you never need to build before testing. See
[docs/CONVENTIONS.md](docs/CONVENTIONS.md#package-resolution).

## License

GPL-3.0-only. See [LICENSE](LICENSE).
