<#
.SYNOPSIS
  Installs Beacon for the current user. No administrator rights are needed.

.DESCRIPTION
  Targets Windows PowerShell 5.1. Start it with "Install Beacon.cmd", which bypasses the
  execution policy for this one run.

  - Copies the package to %LOCALAPPDATA%\Programs\Beacon (stopping a running Beacon first).
  - Creates Start Menu and Desktop shortcuts.
  - Registers an uninstall entry (Settings > Apps) under HKCU.
  - Your data in %APPDATA%\Beacon is never touched.

.PARAMETER InstallDir  Where to install. Default: %LOCALAPPDATA%\Programs\Beacon
.PARAMETER AutoStart   Also start Beacon when you sign in.
.PARAMETER NoLaunch    Do not offer to start Beacon at the end.
.PARAMETER Silent      No questions (no launch, no sign-in start unless -AutoStart).
#>
[CmdletBinding()]
param(
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\Beacon'),
    [switch]$AutoStart,
    [switch]$NoLaunch,
    [switch]$Silent
)

$ErrorActionPreference = 'Stop'

$Source = $PSScriptRoot
$InstallerFiles = @('Install Beacon.cmd', 'install.ps1')
if ($env:BEACON_DATA_DIR) { $DataDir = $env:BEACON_DATA_DIR } else { $DataDir = Join-Path $env:APPDATA 'Beacon' }
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$UninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Beacon'
$StartMenuDir = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'

function Write-Step([string]$Text) { Write-Host ('  ' + $Text) }

function Test-BeaconNode([int]$ProcessId) {
    $p = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    return ($null -ne $p -and $p.ProcessName -eq 'node')
}

function Stop-InstalledBeacon {
    # 1. Ask a running tray to quit (it stops the server gracefully first).
    $tray = Join-Path $InstallDir 'Beacon-Tray.ps1'
    if (Test-Path -LiteralPath $tray) {
        $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', ('"' + $tray + '"'), '-Quit')
        Start-Process -FilePath 'powershell.exe' -ArgumentList $argList -WindowStyle Hidden -Wait
    }
    # 2. A server running without a tray: use the stop file, the same way the tray does.
    $runFile = Join-Path $DataDir 'server.run.json'
    if (Test-Path -LiteralPath $runFile) {
        try {
            $info = Get-Content -LiteralPath $runFile -Raw | ConvertFrom-Json
            $serverPid = [int]$info.pid
            if (Test-BeaconNode $serverPid) {
                Write-Step 'Stopping the running Beacon server...'
                Set-Content -LiteralPath (Join-Path $DataDir 'server.stop') -Value 'stop' -Encoding ASCII
                $deadline = (Get-Date).AddSeconds(20)
                while ((Get-Date) -lt $deadline -and (Test-BeaconNode $serverPid)) { Start-Sleep -Milliseconds 250 }
                if (Test-BeaconNode $serverPid) { Stop-Process -Id $serverPid -Force }
            }
        } catch {
            Write-Step ('Could not read the server run file: ' + $_)
        }
    }
    # 3. Anything still running from the install folder would lock its files.
    $prefix = $InstallDir.TrimEnd('\') + '\'
    Get-Process -Name node -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -and $_.Path.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase) } |
        ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }
}

function Remove-WithRetry([string]$Path) {
    for ($i = 1; $i -le 6; $i++) {
        try {
            if (Test-Path -LiteralPath $Path) { Remove-Item -LiteralPath $Path -Recurse -Force }
            return
        } catch {
            if ($i -eq 6) { throw }
            Start-Sleep -Milliseconds 700
        }
    }
}

function New-BeaconShortcut([string]$Path) {
    $shell = New-Object -ComObject WScript.Shell
    $lnk = $shell.CreateShortcut($Path)
    $lnk.TargetPath = Join-Path $env:SystemRoot 'System32\wscript.exe'
    $lnk.Arguments = '"' + (Join-Path $InstallDir 'Beacon.vbs') + '"'
    $lnk.WorkingDirectory = $InstallDir
    $lnk.IconLocation = (Join-Path $InstallDir 'beacon.ico') + ',0'
    $lnk.Description = 'Open Beacon (lighting control)'
    $lnk.Save()
}

function Ask-YesNo([string]$Question, [bool]$Default) {
    if ($Silent) { return $Default }
    if ($Default) { $hint = '[Y/n]' } else { $hint = '[y/N]' }
    $answer = Read-Host ($Question + ' ' + $hint)
    if ([string]::IsNullOrWhiteSpace($answer)) { return $Default }
    return ($answer.Trim().ToLower().StartsWith('y'))
}

try {
    Write-Host ''
    Write-Host 'Beacon installer'
    Write-Host '----------------'

    foreach ($required in @('node.exe', 'app\main.js', 'web\index.html', 'Beacon-Tray.ps1', 'Beacon.vbs', 'beacon.ico', 'uninstall.ps1')) {
        if (-not (Test-Path -LiteralPath (Join-Path $Source $required))) {
            throw ('The package is incomplete: ' + $required + ' is missing. Extract the whole zip first, then run the installer from the extracted folder.')
        }
    }
    $version = '0.0.0'
    $versionFile = Join-Path $Source 'version.txt'
    if (Test-Path -LiteralPath $versionFile) { $version = (Get-Content -LiteralPath $versionFile -Raw).Trim() }
    Write-Step ('Version ' + $version)
    Write-Step ('Installing to ' + $InstallDir)
    if ((Resolve-Path -LiteralPath $Source).Path.TrimEnd('\') -eq $InstallDir.TrimEnd('\')) {
        throw 'Run the installer from the extracted zip, not from the install folder.'
    }

    # Upgrade: stop whatever is running, then replace the program files (never the data).
    $upgrading = Test-Path -LiteralPath (Join-Path $InstallDir 'app')
    if ($upgrading) { Write-Step 'An existing install was found; stopping it for the upgrade...' }
    Stop-InstalledBeacon
    if (-not (Test-Path -LiteralPath $InstallDir)) { New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null }
    foreach ($old in @('app', 'web', 'library', 'licenses', 'node.exe')) {
        Remove-WithRetry (Join-Path $InstallDir $old)
    }

    Write-Step 'Copying files (this takes a moment)...'
    Get-ChildItem -LiteralPath $Source -Force |
        Where-Object { $InstallerFiles -notcontains $_.Name } |
        ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $InstallDir -Recurse -Force }

    # Files from a downloaded zip carry the "downloaded from the internet" mark. Clear it on the
    # programs and scripts so Windows does not ask again every time Beacon starts.
    Write-Step 'Unblocking the installed files...'
    Get-ChildItem -LiteralPath $InstallDir -Recurse -File -Force |
        Where-Object { '.ps1', '.vbs', '.cmd', '.exe', '.node', '.dll', '.ico' -contains $_.Extension.ToLower() } |
        Unblock-File -ErrorAction SilentlyContinue

    # Shortcuts.
    Write-Step 'Creating shortcuts...'
    New-BeaconShortcut (Join-Path $StartMenuDir 'Beacon.lnk')
    $desktop = [Environment]::GetFolderPath('Desktop')
    if ($desktop) { New-BeaconShortcut (Join-Path $desktop 'Beacon.lnk') }

    # Uninstall entry (Settings > Apps > Installed apps).
    Write-Step 'Registering the uninstaller...'
    $sizeKb = [int]((Get-ChildItem -LiteralPath $InstallDir -Recurse -File -Force | Measure-Object -Property Length -Sum).Sum / 1KB)
    $uninstallCmd = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $InstallDir 'uninstall.ps1') + '"'
    New-Item -Path $UninstallKey -Force | Out-Null
    $strings = @{
        DisplayName     = 'Beacon'
        DisplayVersion  = $version
        Publisher       = 'Beacon'
        InstallLocation = $InstallDir
        DisplayIcon     = (Join-Path $InstallDir 'beacon.ico')
        UninstallString = $uninstallCmd
        InstallDate     = (Get-Date).ToString('yyyyMMdd')
    }
    foreach ($name in $strings.Keys) {
        New-ItemProperty -Path $UninstallKey -Name $name -Value $strings[$name] -PropertyType String -Force | Out-Null
    }
    New-ItemProperty -Path $UninstallKey -Name 'NoModify' -Value 1 -PropertyType DWord -Force | Out-Null
    New-ItemProperty -Path $UninstallKey -Name 'NoRepair' -Value 1 -PropertyType DWord -Force | Out-Null
    New-ItemProperty -Path $UninstallKey -Name 'EstimatedSize' -Value $sizeKb -PropertyType DWord -Force | Out-Null

    # Start at sign-in. Keep an existing choice (and refresh its path); otherwise ask.
    $hadAutoStart = ($null -ne (Get-ItemProperty -Path $RunKey -Name 'Beacon' -ErrorAction SilentlyContinue))
    $wantAutoStart = $hadAutoStart -or $AutoStart.IsPresent
    if (-not $wantAutoStart) {
        Write-Host ''
        Write-Host '  Beacon can start with Windows so DMX output runs even if nobody opens it.'
        $wantAutoStart = Ask-YesNo '  Start Beacon when I sign in?' $false
    }
    if ($wantAutoStart) {
        $runCmd = '"' + (Join-Path $env:SystemRoot 'System32\wscript.exe') + '" "' + (Join-Path $InstallDir 'Beacon.vbs') + '" /startup'
        Set-ItemProperty -Path $RunKey -Name 'Beacon' -Value $runCmd
        Write-Step 'Beacon will start when you sign in.'
    }

    Write-Host ''
    Write-Host ('Beacon ' + $version + ' is installed.') -ForegroundColor Green
    Write-Host '  Start it from the Start menu or the desktop shortcut. The first time, open the'
    Write-Host '  page it shows and create the first Admin account.'
    Write-Host ('  Your data lives in ' + $DataDir + ' and is kept when you uninstall.')
    Write-Host ''

    if (-not $NoLaunch -and -not $Silent -and (Ask-YesNo 'Start Beacon now?' $true)) {
        Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\wscript.exe') -ArgumentList ('"' + (Join-Path $InstallDir 'Beacon.vbs') + '"')
    }
    if (-not $Silent) { [void](Read-Host 'Press Enter to close this window') }
    exit 0
} catch {
    Write-Host ''
    Write-Host ('Installation failed: ' + $_) -ForegroundColor Red
    exit 1
}
