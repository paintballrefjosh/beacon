# Installing Beacon on Windows 10/11 (x64)

This is an early, unsigned build. It installs for **your user only** and needs no administrator
rights. Windows may show a SmartScreen warning because the files are not code-signed yet; the
steps below tell you what to click.

## 1. Get the package

Copy `beacon-<version>-win-x64.zip` to the PC.

**Before extracting**, right-click the zip, choose **Properties**, tick **Unblock** at the bottom
of the General tab and press OK. (If you do not see the checkbox, the file is not marked and you
can skip this.) This keeps Windows from marking every extracted file as "downloaded from the
internet". The installer also clears that mark on the installed files.

Right-click the zip and choose **Extract All...**. Extract it to a normal folder such as
`C:\Users\<you>\Downloads`, not into `Program Files`.

## 2. Install

Open the extracted folder and double-click **Install Beacon.cmd**.

- If a blue **"Windows protected your PC"** (SmartScreen) window appears, click **More info**,
  then **Run anyway**.
- The installer asks whether to start Beacon when you sign in (the default is no; you can change
  it later from the tray menu), copies Beacon to `%LOCALAPPDATA%\Programs\Beacon`, adds a Start
  menu entry and a desktop shortcut, and offers to start Beacon.

You do **not** need to change PowerShell's execution policy. The `.cmd` file runs the installer
with `-ExecutionPolicy Bypass` for that one run only. If you prefer to run it by hand:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

Options: `-AutoStart` (also start at sign-in), `-NoLaunch`, `-Silent` (no questions),
`-InstallDir <path>`.

**Upgrading:** run the installer from the newer zip. It stops the running Beacon (gracefully),
replaces the program files and keeps all your data.

## 3. First run

Start **Beacon** from the Start menu or the desktop shortcut. A lighthouse icon appears in the
notification area (click the `^` next to the clock if it is hidden). After a few seconds your
browser opens Beacon at `http://127.0.0.1:8080`.

The very first time, Beacon asks you to **create the first Admin** (a name and a PIN or password).
That page only works from this PC. Sign in afterwards with the same details.

Use **Chrome or Edge** for the best result.

## 4. The tray icon

Right-click the lighthouse icon:

| Item                          | What it does                                                            |
| ----------------------------- | ----------------------------------------------------------------------- |
| Open Beacon                   | Starts the server if it is not running, then opens the browser          |
| Start / Stop / Restart Server | Controls the server. Stopping sends the DMX "stream terminated" cleanly |
| Start Beacon when I sign in   | Check it to start the tray and server when you sign in to Windows       |
| View logs                     | Opens the server log in Notepad                                         |
| Quit (stops the server)       | Stops the server **and** closes the tray                                |

The icon is lit while the server runs and grey while it is stopped. Closing browser windows
never stops DMX output; only Stop or Quit does. Starting Beacon a second time just opens the
browser.

## Where things are

| What                                  | Where                              |
| ------------------------------------- | ---------------------------------- |
| Program                               | `%LOCALAPPDATA%\Programs\Beacon`   |
| Your data (shows, venues, users, ...) | `%APPDATA%\Beacon`                 |
| Server log                            | `%APPDATA%\Beacon\logs\server.log` |
| Tray log                              | `%APPDATA%\Beacon\logs\tray.log`   |

`server.log` is renamed to `server.log.1` at the next start once it passes 5 MB. By default the
server logs warnings and errors only. For troubleshooting, set the environment variable
`BEACON_LOG_LEVEL` to `info` or `debug` (Windows Settings > search "environment variables") and
restart Beacon from the tray.

## Backups

In Beacon, open **Setup > Backups**, enter a folder on a USB drive or a network folder (for example
`E:\Beacon backups` or `\\nas\beacon`), turn on **Make a backup every day** and choose **Save settings**. **Back up
now** makes one right away. To restore, follow **How to restore Beacon.txt** in that folder.

You can also copy `%APPDATA%\Beacon` yourself while Beacon is stopped.

## Uninstall

Windows **Settings > Apps > Installed apps > Beacon > Uninstall**, or run
**Uninstall Beacon.cmd** from the extracted folder.

It stops Beacon, removes the program files, shortcuts and sign-in entry, and **keeps your data**
in `%APPDATA%\Beacon`. It asks whether to delete the data too; to do that without a question,
run `powershell -ExecutionPolicy Bypass -File "%LOCALAPPDATA%\Programs\Beacon\uninstall.ps1" -RemoveData`.

## Network access and the firewall

Beacon listens on `127.0.0.1` (this PC only) by default, so Windows Firewall does not ask
anything and no rule is needed. sACN / Art-Net output to your lighting network is **outgoing**
traffic and is not blocked by default.

If you later let other devices open Beacon (an Admin setting that binds the server to `0.0.0.0` or
the PC's LAN address, applied on restart), Windows will ask to allow `node.exe` the first time:
allow it on **Private** networks only. Or add the rule yourself (once, in an Administrator
PowerShell):

```powershell
New-NetFirewallRule -DisplayName "Beacon" -Direction Inbound -Protocol TCP -LocalPort 8080 `
  -Program "$env:LOCALAPPDATA\Programs\Beacon\node.exe" -Profile Private -Action Allow
```

Receiving sACN or Art-Net (input) needs inbound UDP rules as well (sACN 5568, Art-Net 6454).

## Troubleshooting

**Nothing happens when I start Beacon / the icon never turns lit.** Choose **View logs** in the
tray menu, or open `%APPDATA%\Beacon\logs\server.log`. `tray.log` in the same folder shows tray
errors.

**"Beacon stopped right after starting" and the log says `EADDRINUSE`.** Port 8080 is already
in use by another program. Either close that program, or choose another port: open Command
Prompt and run

```
setx BEACON_PORT 8090
```

then Quit and start Beacon again. (Once Beacon runs, an Admin can also change the port in the
network settings.)

**The browser opens the wrong address.** The tray reads the real address from
`%APPDATA%\Beacon\server.run.json` after the server starts. Open that URL manually if needed.

**MIDI controllers or DMX USB interfaces are not found.** Close any other program that has the
device open (only one program can use a MIDI port or COM port at a time), re-plug the device and
use **Restart Server**. Enttec / FTDI widgets need their normal Windows driver (they appear as a
COM port in Device Manager). If the log says a `.node` file "could not be found" or a DLL is
missing, install the Microsoft Visual C++ Redistributable (x64).

**An antivirus program quarantined `node.exe` or a `.node` file.** The files are unsigned. Add
`%LOCALAPPDATA%\Programs\Beacon` to the exclusions and install again.

**`wscript.exe` is blocked on this PC.** The shortcuts and the sign-in entry start the tray with
Windows Script Host. If it is disabled by policy, start it with
`powershell.exe -ExecutionPolicy Bypass -WindowStyle Hidden -File "%LOCALAPPDATA%\Programs\Beacon\Beacon-Tray.ps1"`.

**I forgot my PIN or password.** Another Admin can set a new one in Beacon. If nobody can sign in,
open Command Prompt on the Beacon PC (Beacon may keep running) and run

```
cd /d "%LOCALAPPDATA%\Programs\Beacon"
node.exe app\main.js reset-pin --name Admin
```

with your account's name instead of `Admin`. It asks for the new PIN twice and does not show what you
type. If you also forgot the name, leave out `--name Admin` and it lists the accounts.

**Beacon keeps running after sign-out / shutdown.** It does not: the server is a normal program
in your session. DMX output stops when you sign out or shut down. A Windows service for
unattended use is planned.

## Known limitations of this early build

- Unsigned; the installer is a zip plus a script, not an `.exe` / `.msi`.
- "Start on boot" means "when you sign in" (see `packaging/README.md` for why it is not a
  Windows service yet).
- Not tested on every Windows build yet. Please report problems with the log files attached.
