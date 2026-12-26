# Beacon Conventions

Rules for anyone (human or agent) adding code to this monorepo. Keep them short; when in doubt,
follow what `packages/core` does. The product spec is [SPEC.md](SPEC.md).

## Toolchain

- Node 24, pnpm 12 (pinned in `packageManager`), TypeScript strict, ESM only (`"type": "module"`).
- If Node comes from nvm, start shell sessions with
  `export NVM_DIR="$HOME/.nvm"; . "$NVM_DIR/nvm.sh"; nvm use 24`.
- Root scripts: `pnpm build | typecheck | test | lint | format`. All must pass before you finish.

## Package layout

```
packages/<name>/
  package.json
  tsconfig.json         # typecheck config: extends ../../tsconfig.base.json, noEmit, includes src + test
  tsconfig.build.json   # emit config: extends ./tsconfig.json, outDir dist, rootDir src, customConditions []
  vitest.config.ts      # mergeConfig(sharedConfig, defineConfig({ test: { name: '<name>' } }))
  src/index.ts          # the only public entry; named exports only
  test/*.test.ts
```

- Packages are scoped `@beacon/*`; apps live in `apps/*`, integrations in `integrations/*`.
- Do not create empty placeholder packages. Create a package when it has code.
- Dependency direction: `core` depends on nothing internal. Everything else may depend on `core`.
  `core` must stay pure TypeScript with no Node-specific APIs (the browser UI imports it).
- Add each new package's `build` and `typecheck` scripts (`tsc -p tsconfig.build.json`,
  `tsc -p tsconfig.json --noEmit`); root scripts use `pnpm -r`.

## Package resolution

Internal packages publish a custom export condition so dev, tests and typechecking use TypeScript
source directly, with no build step:

```json
"exports": {
  ".": {
    "@beacon/source": "./src/index.ts",
    "types": "./dist/index.d.ts",
    "default": "./dist/index.js"
  }
}
```

- `tsconfig.base.json` sets `customConditions: ["@beacon/source"]`, so `tsc --noEmit` resolves
  `@beacon/core` to its `src`. `tsconfig.build.json` sets `customConditions: []` so emitted builds
  resolve dependencies through `types`/`default` (`dist`). `pnpm build` is topologically ordered.
- Vitest gets the condition from `vitest.shared.ts` (`resolve.conditions`); every package's
  `vitest.config.ts` merges it. The root `vitest.config.ts` auto-discovers projects.
- Vite-based apps (`apps/web`) must add `resolve: { conditions: ['@beacon/source'] }` too.
- Node run directly (`node dist/...`) uses `default`, so build first; for dev use
  `node --conditions=@beacon/source` together with a TS loader (or `tsx --conditions`).
- Add a subpath export only when needed, with the same three conditions.
- Code that the engine **worker** loads (`worker.ts`, sink modules such as
  `apps/server/src/engine/sinks.ts` and `bench/src/sink.ts`, and what they import from
  `@beacon/core` / `@beacon/protocols`) runs through Node's native type stripping in source mode,
  so it must use erasable TypeScript only (no enums, namespaces or constructor parameter
  properties). `core`, `protocols`, `engine` and `bench` enable `erasableSyntaxOnly`; the server
  cannot, so the worker integration tests are what covers its sink module.

## TypeScript style

- Relative imports **must** use the `.js` extension (NodeNext): `import { x } from './x.js'`.
  Import workspace packages by name (`@beacon/core`), never by relative path across packages.
- `verbatimModuleSyntax` is on: use `import type { ... }` for types (ESLint enforces this).
- **No default exports** in source (config files excepted). Named exports only; `index.ts` is a
  barrel of `export *`.
- Prefer `unknown` to `any`. Narrow with zod, not casts. `noUncheckedIndexedAccess` is on.
- Files: `kebab-case.ts`. Types/classes `PascalCase`, values `camelCase`, constants `UPPER_SNAKE`.
  Zod schemas are `fooSchema`, their types are `Foo = z.infer<typeof fooSchema>`.
- Formatting is Prettier (`pnpm format`); lint is ESLint (`pnpm lint`). Do not hand-format.

## Zod (v4)

- zod is the single source of truth for shapes: API/command inputs and outputs, MCP tool schemas,
  OpenAPI and UI forms are all derived from it. Define a schema once, infer its type.
- Use `z.toJSONSchema(schema, { io: 'input' | 'output', unrepresentable: 'any' })` (see
  `inputJsonSchema` / `outputJsonSchema` in core). Avoid constructs that cannot be represented
  in JSON Schema (transforms with side effects, `z.custom` without a base type).
- Entity ids are branded UUIDv7 strings: `FixtureId`, `CueId`, ... via `idSchema('Name')` and
  `newId<FixtureId>()`. Never use plain `string` for an entity id in a public type.
- Stored-entity schemas carry `.default()`s so parsing fills in spec defaults; `z.infer` gives the
  output type.
- Validate at boundaries (HTTP, WS, MCP, file import, DB load). Inside a package, trust types.

## Commands

- Every action is a command in the registry (SPEC §3.1). **Definitions** (zod input/output,
  permission, flags) live in `@beacon/core` `commands/definitions/*`; **handlers** are bound by the
  server with `registry.register(def, handler)`. Definitions never contain handler code.
- Names are dot-namespaced camelCase: `cuelist.go`, `master.grand.set`, `output.setChannelTest`.
  The only bare names are `undo` and `redo`. Names are API: do not rename casually.
- Every definition sets `permission` (a key from SPEC §2.1), `undoable` (data edits only;
  playback is never undoable), and, where relevant, `liveOutput` (affects output/playback) and
  `showEdit` (edits show/venue data; defaults to `undoable`). Both are blocked by Show Lock for
  non-UI actors, except playback commands from API tokens and surfaces; see `isBlockedByShowLock`.
- Add the definition to its category file and to `ALL_COMMAND_DEFINITIONS`; add a test if it has
  non-trivial input rules.
- Execution order is fixed: lookup, permission, Show Lock, input validation, middleware
  `before`, handler, output validation, middleware `after`.
- Actors carry an already-resolved `permissions` list; the registry never re-derives it.

## Errors

- Throw `BeaconError` (codes: `VALIDATION`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`,
  `SHOW_LOCKED`, `RATE_LIMITED`, `INTERNAL`) for anything the caller should see. Use the static
  helpers (`BeaconError.notFound(...)`).
- All transports serialise errors with `error.toJSON()` (`ErrorShape`); REST maps the code to a
  status via `ERROR_HTTP_STATUS`. Unknown thrown errors become `INTERNAL` with a generic message
  (the original is kept as `cause` for logs, never sent to clients).
- Messages are for humans and may be shown in the UI; they must not contain secrets or paths.

## Testing

- Vitest. Unit tests live in `test/` (`*.test.ts`) next to the package. Run `pnpm test`.
- Every behaviour change ships with tests. Cover the rejecting cases (bad input, missing
  permission, Show Lock) as carefully as the happy path.
- Each command needs a permission test once its handler exists (SPEC §15).
- Tests must be deterministic: no real network, clock or random without a seam. The engine uses
  golden tests; protocols use captured reference packets.

## Data and security

- Never put secrets (PIN/password hashes, token secrets) in a public schema or event payload.
  Events and audit rows use `ActorSummary` (no permissions).
- Persisting a change must also emit a `show.changes` event with the actor and a JSON patch
  (SPEC §9.6).
