<#
.SYNOPSIS
  Removes Beacon for the current user: program files, shortcuts, sign-in start and the
  Settings > Apps entry. Your data in %APPDATA%\Beacon is KEPT unless -RemoveData is given.

.DESCRIPTION
  Targets Windows PowerShell 5.1. Run it from the installed folder (Settings > Apps does this),
  or use "Uninstall Beacon.cmd".

.PARAMETER RemoveData  Also delete %APPDATA%\Beacon (shows, venues, users, settings, logs).
.PARAMETER Silent      No questions. Data is kept unless -RemoveData is also given.
#>
[CmdletBinding()]
param(
    [switch]$RemoveData,
    [switch]$Silent
)

$ErrorActionPreference = 'Stop'

$InstallDir = $PSScriptRoot
if ($env:BEACON_DATA_DIR) { $DataDir = $env:BEACON_DATA_DIR } else { $DataDir = Join-Path $env:APPDATA 'Beacon' }
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$UninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Beacon'
$StartMenuLink = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Beacon.lnk'

function Write-Step([string]$Text) { Write-Host ('  ' + $Text) }

function Test-BeaconNode([int]$ProcessId) {
    $p = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    return ($null -ne $p -and $p.ProcessName -eq 'node')
}

function Ask-YesNo([string]$Question, [bool]$Default) {
    if ($Silent) { return $Default }
    if ($Default) { $hint = '[Y/n]' } else { $hint = '[y/N]' }
    $answer = Read-Host ($Question + ' ' + $hint)
    if ([string]::IsNullOrWhiteSpace($answer)) { return $Default }
    return ($answer.Trim().ToLower().StartsWith('y'))
}

function Stop-InstalledBeacon {
    $tray = Join-Path $InstallDir 'Beacon-Tray.ps1'
    if (Test-Path -LiteralPath $tray) {
        $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', ('"' + $tray + '"'), '-Quit')
        Start-Process -FilePath 'powershell.exe' -ArgumentList $argList -WindowStyle Hidden -Wait
    }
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

try {
    Write-Host ''
    Write-Host 'Beacon uninstaller'
    Write-Host '------------------'
    Set-Location -LiteralPath $env:TEMP   # never sit inside the folder we are about to delete
    $registered = Get-ItemProperty -Path $UninstallKey -Name 'InstallLocation' -ErrorAction SilentlyContinue
    if (-not (Test-Path -LiteralPath (Join-Path $InstallDir 'Beacon-Tray.ps1')) -or
        $null -eq $registered -or
        $registered.InstallLocation.TrimEnd('\') -ne $InstallDir.TrimEnd('\')) {
        throw ('This is not the installed copy of Beacon (' + $InstallDir + '). Use Settings > Apps, or "Uninstall Beacon.cmd".')
    }
    if (-not $Silent) {
        if (-not (Ask-YesNo 'Remove Beacon from this computer?' $true)) {
            Write-Host 'Nothing was changed.'
            exit 0
        }
        if (-not $RemoveData) {
            Write-Host ''
            Write-Host ('  Your shows, venues, users and settings are in ' + $DataDir + '.')
            $RemoveData = Ask-YesNo '  Delete them too? (cannot be undone)' $false
        }
    }

    Write-Step 'Stopping Beacon...'
    Stop-InstalledBeacon

    Write-Step 'Removing shortcuts and registry entries...'
    Remove-ItemProperty -Path $RunKey -Name 'Beacon' -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $StartMenuLink -Force -ErrorAction SilentlyContinue
    $desktop = [Environment]::GetFolderPath('Desktop')
    if ($desktop) { Remove-Item -LiteralPath (Join-Path $desktop 'Beacon.lnk') -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $UninstallKey) { Remove-Item -LiteralPath $UninstallKey -Recurse -Force }

    if ($RemoveData) {
        if (-not (Test-Path -LiteralPath (Join-Path $DataDir 'system.sqlite'))) {
            Write-Step ('Not deleting ' + $DataDir + ': it does not look like a Beacon data folder (no system.sqlite).')
            $RemoveData = $false
        } else {
            Write-Step ('Deleting your data in ' + $DataDir + '...')
            Remove-WithRetry $DataDir
        }
    } else {
        Write-Step ('Keeping your data in ' + $DataDir)
    }

    Write-Step 'Removing program files...'
    $self = $MyInvocation.MyCommand.Path
    Get-ChildItem -LiteralPath $InstallDir -Force |
        Where-Object { $_.FullName -ne $self } |
        ForEach-Object { Remove-WithRetry $_.FullName }
    # This script is still running from the folder, so a short-lived helper removes the rest.
    $cleanup = '/d /c ping.exe 127.0.0.1 -n 3 > nul & rmdir /s /q "' + $InstallDir + '"'
    Start-Process -FilePath $env:ComSpec -ArgumentList $cleanup -WindowStyle Hidden

    Write-Host ''
    Write-Host 'Beacon has been removed.' -ForegroundColor Green
    if (-not $RemoveData) { Write-Host ('Your data is still in ' + $DataDir + '. Delete that folder to remove it.') }
    if (-not $Silent) { Start-Sleep -Seconds 2 }
    exit 0
} catch {
    Write-Host ''
    Write-Host ('Uninstall failed: ' + $_) -ForegroundColor Red
    if (-not $Silent) { [void](Read-Host 'Press Enter to close this window') }
    exit 1
}
