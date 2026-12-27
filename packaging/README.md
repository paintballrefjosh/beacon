# Packaging

Builds a self-contained Beacon server package (Node.js runtime + production app + web UI +
native modules for one target) and, for Windows, the tray app and a per-user installer.

```sh
pnpm package:win        # dist-packages/beacon-<version>-win-x64.zip
pnpm package:linux      # dist-packages/beacon-<version>-linux-x64.tar.gz (to test the assembly here)
node packaging/build.mjs --target win-x64 --skip-build     # reuse the last `pnpm build` (rebuild after pulling!)
```

End users: see [docs/INSTALL-WINDOWS.md](../docs/INSTALL-WINDOWS.md).

It cross-builds from Linux or Windows. Nothing is compiled: every native module ships prebuilt
binaries. Downloads go to `packaging/.cache/` (gitignored) and are verified:

- **Node.js** (`NODE_VERSION` in `build.mjs`, currently 24.22.3) from nodejs.org against
  `SHASUMS256.txt`.
- **`@node-rs/argon2-<platform>`** from the npm registry against the `sha512` integrity recorded in
  `pnpm-lock.yaml`.

## What the build does

1. `pnpm build` (unless `--skip-build`).
2. `pnpm --filter @beacon/server --config.node-linker=hoisted deploy --prod` writes the server
   and its workspace packages (`@beacon/*`, compiled `dist` only) with a flat, symlink-free
   `node_modules`, so the folder can be zipped and moved.
3. Native modules are reduced to **one platform**:

   | Module                     | Binary kept                                         | How the loader finds it                                                        |
   | -------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------ |
   | `better-sqlite3` 13.2.0    | `prebuilds/win32-x64.node`                          | `lib/win32-x64.js` requires `../prebuilds/win32-x64.node`                      |
   | `@serialport/bindings-cpp` | `prebuilds/win32-x64/@serialport+bindings-cpp.node` | `node-gyp-build` scans `prebuilds/<platform>-<arch>/`                          |
   | `@julusian/midi` 3.9.0     | `prebuilds/midi-win32-x64/node-napi-v7.node`        | `pkg-prebuilds` looks for `prebuilds/midi-<platform>-<arch>/node-napi-v7.node` |
   | `@node-rs/argon2` 2.2.2    | `@node-rs/argon2-win32-x64-msvc` (npm package)      | `index.js` requires that package on win32/x64                                  |

   C sources, other platforms' prebuilds, `.bin`, `.pnpm`, tests, docs, source maps, `.d.ts` and
   markdown are removed from `node_modules`.

4. `app/main.js` (from `packaging/app-main.js`) is the entry point. It points `BEACON_WEB_DIR` at
   `web/` and `BEACON_LIBRARY_DIR` at `library/` (if present) and loads `app/dist/main.js`.
5. The web UI is copied to `web/` (no source maps) and the fixture library to `library/`. The
   library (the pinned Open Fixture Library snapshot, converted, with its `NOTICE`) is a
   git-ignored build artifact: if `packages/fixtures/library` is missing, the build first runs
   `pnpm --filter @beacon/fixtures library:update-ofl` (downloads the pinned OFL archive from
   GitHub). `--no-library` leaves it out; the server then says so in the UI.
6. `node.exe` (or `node`), licenses, and for Windows the tray/installer files are added.
7. Checks, then the archive is written (the zip is produced by `packaging/lib/zip.mjs`, no
   external zip tool).

The checks in step 7 (and `verify-native.mjs`, runnable on its own):

- every `.node` file and `node.exe` is a PE32+ x86-64 image (parsed from the header);
- each native module resolves the target's binary. For a cross-build the loaders run with
  `process.platform`/`os.platform()` spoofed to `win32` and the `.node` loader stubbed, which
  records the path each loader asks for; for a native build the modules really load (SQLite
  opens, argon2 hashes and verifies).

## Package layout (Windows)

```
beacon-<ver>-win-x64\
  Install Beacon.cmd   install.ps1   Uninstall Beacon.cmd   uninstall.ps1
  Beacon-Tray.ps1      Beacon.vbs     beacon.ico  beacon-off.ico
  node.exe             app\ (main.js, dist\, node_modules\)   web\   [library\]
  LICENSE  licenses\node-LICENSE.txt  version.txt  INSTALL-WINDOWS.txt
```

The package folder is also the installed layout (`install.ps1` copies everything except itself and
the `.cmd` to `%LOCALAPPDATA%\Programs\Beacon`). Scripts are converted to CRLF and must stay ASCII
(Windows PowerShell 5.1 reads BOM-less files as ANSI); the build fails otherwise.

## Tray app

`Beacon-Tray.ps1` (Windows PowerShell 5.1, WinForms `NotifyIcon`) is started hidden by
`Beacon.vbs` (`wscript` -> `powershell -WindowStyle Hidden -ExecutionPolicy Bypass`).

- **Server**: `cmd /d /s /c ""node.exe" "app\main.js" serve >> "server.log" 2>&1"`, hidden, with
  `BEACON_DATA_DIR` set and `BEACON_LOG_LEVEL=warn` unless the user already set one (request
  logging at `info` would add roughly 50 MB a day). `server.log` is moved to `server.log.1` at
  start when it is over 5 MB.
- **State**: the server writes `<data dir>/server.run.json` (`pid`, `host`, `port`, `url`) once it
  listens and deletes it on a clean exit. The tray treats the server as running when that file
  exists, the pid is a live `node` process, and `GET <url>/api/v1/health` answers 200. A stale file
  (crash) is ignored and removed, and the server is started again, at most 5 times in 10 minutes
  (`Invoke-Recovery`; the server then puts the running cues back, SPEC §3.4). This also gives the real port, so the tray needs no knowledge
  of the `network.port` setting. The tray adopts a server it did not start.
- **Stop**: Windows has no SIGTERM for another process, so the server (all platforms) watches for
  `<data dir>/server.stop` (every 500 ms; `apps/server/src/system/run-control.ts`). The tray
  creates the file, the server shuts down exactly as on SIGINT/SIGTERM (sACN stream-terminated
  packets, databases closed), and the tray waits up to 20 s before `taskkill /T /F`. A file in the
  user's data directory is used instead of an HTTP endpoint on purpose: there is no network
  surface, so nothing remote can stop the server, and only a process that can already write the
  user's profile can. A stale stop file is deleted at server start.
- **Single instance**: two named events (`Local\Beacon.Tray.Open`, `...Quit`). A second launch
  signals the first (which starts the server if needed and opens the browser) and exits;
  `-Quit` is how the installer stops the tray.
- **Quit** stops the server and the tray (SPEC §3.4). Closing browsers never stops output.
- **Open Beacon**: starts the server if stopped, then opens the browser once health is OK
  (non-blocking; a 60 s timeout shows an error balloon).
- **Start with Windows**: an `HKCU\...\Run\Beacon` value launching `Beacon.vbs /startup` (tray and
  server, no browser). Toggled from the tray menu or the installer.

## Install / uninstall

Per user, no admin. `install.ps1` stops a running Beacon (tray `-Quit`, then the stop file, then
any leftover `node.exe` from the install folder), replaces `app\`, `web\`, `library\`, `node.exe`,
copies the rest, unblocks `.ps1 .vbs .cmd .exe .node .dll .ico`, creates the Start menu and
Desktop shortcuts (`wscript.exe Beacon.vbs`), registers
`HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Beacon`, and offers to launch.
`uninstall.ps1` removes files, shortcuts, the Run value and the uninstall key, keeps
`%APPDATA%\Beacon` unless `-RemoveData` (or the user answers yes), and only deletes a custom
`BEACON_DATA_DIR` if it contains `system.sqlite`.

## Deviations from SPEC §3.4

- **No Windows service; "start on boot" is "start at sign-in".** A service runs in session 0,
  where USB/serial, MIDI (WinMM) and many user-level resources are unreliable or unavailable, and
  installing a service needs administrator rights, which this per-user installer avoids. The
  Run key gives the spec's behaviour (the server starts without opening a browser, DMX output runs
  with no browser open) as long as someone signs in. A real service plus an NSIS/MSI installer,
  built on a Windows CI runner and code-signed, is future work.
- **No `.exe` installer**: a zip plus a PowerShell script (no NSIS/WiX on the build box).
- macOS is not packaged yet.

## Not verifiable on Linux

Nothing here was run on Windows. What is verified on Linux: the zip's structure and contents,
PE headers of all native binaries, loader path resolution under a spoofed platform, the same
assembly as a `linux-x64` package actually running (`smoke-test.mjs`), the stop mechanism (unit
tests and the smoke test), and a static review of the PowerShell. The WinForms tray, shortcuts,
registry entries, SmartScreen behaviour and real MIDI/serial devices need a real PC.

## Tests

```sh
pnpm package:linux
mkdir /tmp/beacon-pkg && tar -xzf dist-packages/beacon-*-linux-x64.tar.gz -C /tmp/beacon-pkg
node packaging/smoke-test.mjs /tmp/beacon-pkg/beacon-*-linux-x64 --port 18610
```

`smoke-test.mjs` starts the packaged server with a temporary data dir and checks health, the web
UI, SQLite + first-run setup, argon2 login, an MCP call, a WebSocket upgrade, and the graceful
stop-file shutdown. `pnpm --filter @beacon/server test` covers the stop mechanism
(`test/run-control.test.ts`).

`node packaging/make-icons.mjs` regenerates the icons in `packaging/windows/`.
