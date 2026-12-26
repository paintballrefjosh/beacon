<#
.SYNOPSIS
  Beacon tray app: starts, stops and watches the Beacon server from the notification area.

.DESCRIPTION
  Targets Windows PowerShell 5.1 (the PowerShell that ships with Windows 10/11).
  Normally started through Beacon.vbs, which runs this script hidden.

  Beacon-Tray.ps1            Start the tray (or, if it is already running, open Beacon).
                             Starts the server if needed, then opens the browser.
  Beacon-Tray.ps1 -Startup   Sign-in launch: start the tray and the server, no browser.
  Beacon-Tray.ps1 -Quit      Ask a running tray to quit (this stops the server too).

  The server is node.exe app\main.js serve. Its output goes to %APPDATA%\Beacon\logs\server.log.
  It is stopped gracefully by creating %APPDATA%\Beacon\server.stop (the server watches for it).
#>
[CmdletBinding()]
param(
    [switch]$Startup,
    [switch]$Quit
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# ---- locations ------------------------------------------------------------------------------
$AppRoot = $PSScriptRoot
$NodeExe = Join-Path $AppRoot 'node.exe'
$MainJs = Join-Path $AppRoot 'app\main.js'
if ($env:BEACON_DATA_DIR) { $DataDir = $env:BEACON_DATA_DIR } else { $DataDir = Join-Path $env:APPDATA 'Beacon' }
$LogDir = Join-Path $DataDir 'logs'
$LogFile = Join-Path $LogDir 'server.log'
$TrayLog = Join-Path $LogDir 'tray.log'
$RunFile = Join-Path $DataDir 'server.run.json'
$StopFile = Join-Path $DataDir 'server.stop'
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$RunValue = 'Beacon'
$MaxLogBytes = 5MB
$StopTimeoutSeconds = 20
$StartTimeoutSeconds = 60
# A server that stops by itself is started again, at most this often.
$MaxRecoveries = 5
$RecoveryWindowMinutes = 10

$OpenEventName = 'Local\Beacon.Tray.Open'
$QuitEventName = 'Local\Beacon.Tray.Quit'

# ---- single instance ---------------------------------------------------------------------------
# The first instance owns two named events. A later launch signals the first one and exits.
$created = $false
$openEvent = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::AutoReset, $OpenEventName, [ref]$created)
$createdQuit = $false
$quitEvent = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::AutoReset, $QuitEventName, [ref]$createdQuit)

if (-not $created) {
    # Another tray is running.
    if ($Quit) {
        [void]$quitEvent.Set()
        $openEvent.Dispose()
        $quitEvent.Dispose()
        # The event disappears when the other tray process exits (it stops the server first).
        $deadline = (Get-Date).AddSeconds($StopTimeoutSeconds + 15)
        while ((Get-Date) -lt $deadline) {
            try {
                $probe = [System.Threading.EventWaitHandle]::OpenExisting($OpenEventName)
                $probe.Dispose()
                Start-Sleep -Milliseconds 300
            } catch {
                break
            }
        }
    } elseif (-not $Startup) {
        [void]$openEvent.Set()
        $openEvent.Dispose()
        $quitEvent.Dispose()
    }
    exit 0
}
if ($Quit) {
    # Nothing is running.
    $openEvent.Dispose()
    $quitEvent.Dispose()
    exit 0
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

# ---- state ---------------------------------------------------------------------------------------
$script:proc = $null            # the cmd.exe wrapper we launched (null if the server was already running)
$script:launching = $false      # we started the server and it has not come up yet
$script:launchedAt = Get-Date
$script:pendingOpen = $false    # open the browser as soon as the server is healthy
$script:pendingSince = Get-Date
$script:lastState = ''
$script:busy = $false
$script:userStopped = $true     # false while we expect the server to be up
$script:tick = 0
$script:recovering = $false     # starting the server again after it stopped by itself
$script:recoveries = @()        # when it was started again
$script:initialAction = 'open'
if ($Startup) { $script:initialAction = 'start' }

function Write-TrayLog([string]$Message) {
    try {
        if (-not (Test-Path -LiteralPath $LogDir)) { New-Item -ItemType Directory -Force -Path $LogDir | Out-Null }
        if ((Test-Path -LiteralPath $TrayLog) -and ((Get-Item -LiteralPath $TrayLog).Length -gt 1MB)) {
            Remove-Item -LiteralPath $TrayLog -Force
        }
        Add-Content -LiteralPath $TrayLog -Value ('{0:yyyy-MM-dd HH:mm:ss} {1}' -f (Get-Date), $Message)
    } catch {
        # Logging must never break the tray.
    }
}

function Show-Balloon([string]$Text, [string]$Kind) {
    try {
        $icon = [System.Windows.Forms.ToolTipIcon]::Info
        if ($Kind -eq 'error') { $icon = [System.Windows.Forms.ToolTipIcon]::Error }
        $script:notify.ShowBalloonTip(4000, 'Beacon', $Text, $icon)
    } catch {
        Write-TrayLog ('balloon failed: ' + $_)
    }
}

# ---- server state --------------------------------------------------------------------------------
function Read-RunInfo {
    # Returns the parsed server.run.json (pid, host, port, url) or $null.
    try {
        if (-not (Test-Path -LiteralPath $RunFile)) { return $null }
        $json = Get-Content -LiteralPath $RunFile -Raw -ErrorAction Stop | ConvertFrom-Json
        if (($json.PSObject.Properties.Name -contains 'pid') -and ($json.PSObject.Properties.Name -contains 'url')) { return $json }
    } catch {
        Write-TrayLog ('could not read run file: ' + $_)
    }
    return $null
}

function Test-NodeProcess([int]$ProcessId) {
    $p = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    return ($null -ne $p -and $p.ProcessName -eq 'node')
}

function Test-Health([string]$BaseUrl) {
    try {
        $req = [System.Net.HttpWebRequest]::Create($BaseUrl.TrimEnd('/') + '/api/v1/health')
        $req.Method = 'GET'
        $req.Timeout = 1500
        $req.Proxy = $null
        $resp = $req.GetResponse()
        try { return ([int]$resp.StatusCode -eq 200) } finally { $resp.Close() }
    } catch {
        return $false
    }
}

function Get-ServerState {
    # Returns @{ State = stopped|starting|running; Url = ...; Pid = ... }
    $info = Read-RunInfo
    if ($null -ne $info) {
        if (Test-NodeProcess ([int]$info.pid)) {
            if (Test-Health ([string]$info.url)) {
                return @{ State = 'running'; Url = [string]$info.url; Pid = [int]$info.pid }
            }
            return @{ State = 'starting'; Url = [string]$info.url; Pid = [int]$info.pid }
        }
        # Stale run file left by a crash or a kill.
        Remove-Item -LiteralPath $RunFile -Force -ErrorAction SilentlyContinue
    }
    if ($script:launching -and $null -ne $script:proc -and -not $script:proc.HasExited) {
        return @{ State = 'starting'; Url = ''; Pid = 0 }
    }
    return @{ State = 'stopped'; Url = ''; Pid = 0 }
}

function Invoke-LogRotation {
    try {
        if ((Test-Path -LiteralPath $LogFile) -and ((Get-Item -LiteralPath $LogFile).Length -gt $MaxLogBytes)) {
            Move-Item -LiteralPath $LogFile -Destination ($LogFile + '.1') -Force
        }
    } catch {
        Write-TrayLog ('log rotation failed: ' + $_)
    }
}

function Start-BeaconServer {
    $state = Get-ServerState
    if ($state.State -ne 'stopped') { return }
    if (-not (Test-Path -LiteralPath $NodeExe) -or -not (Test-Path -LiteralPath $MainJs)) {
        Show-Balloon 'Beacon is not installed correctly (node.exe or app\main.js is missing).' 'error'
        return
    }
    New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
    New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
    Invoke-LogRotation
    Remove-Item -LiteralPath $StopFile -Force -ErrorAction SilentlyContinue
    Add-Content -LiteralPath $LogFile -Value ('--- Beacon server starting {0:yyyy-MM-dd HH:mm:ss} ---' -f (Get-Date))

    # cmd.exe does the redirection so stdout and stderr both land in the log file. The outer
    # quotes are removed by /s, leaving: "node.exe" "main.js" serve >> "log" 2>&1
    $inner = '"' + $NodeExe + '" "' + $MainJs + '" serve >> "' + $LogFile + '" 2>&1'
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $env:ComSpec
    $psi.Arguments = '/d /s /c "' + $inner + '"'
    $psi.WorkingDirectory = $AppRoot
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.EnvironmentVariables['BEACON_DATA_DIR'] = $DataDir
    # Request logging at info level is chatty for a server that runs for weeks.
    if (-not $env:BEACON_LOG_LEVEL) { $psi.EnvironmentVariables['BEACON_LOG_LEVEL'] = 'warn' }
    $script:proc = [System.Diagnostics.Process]::Start($psi)
    $script:launching = $true
    $script:userStopped = $false
    $script:launchedAt = Get-Date
    Write-TrayLog ('server launch requested (cmd pid {0})' -f $script:proc.Id)
}

function Stop-ProcessTree([int]$ProcessId) {
    # taskkill is run as its own process: with $ErrorActionPreference = 'Stop', Windows PowerShell
    # 5.1 turns anything a native command writes to stderr into a terminating error.
    try {
        $taskkill = Join-Path $env:SystemRoot 'System32\taskkill.exe'
        Start-Process -FilePath $taskkill -ArgumentList @('/PID', [string]$ProcessId, '/T', '/F') -WindowStyle Hidden -Wait
    } catch {
        Write-TrayLog ('taskkill failed: ' + $_)
    }
}

function Stop-BeaconServer {
    # Graceful: ask the server to stop through the stop file, wait, and only then force.
    if ($script:busy) { return }
    $script:userStopped = $true
    $info = Read-RunInfo
    $script:pendingOpen = $false
    if ($null -eq $info) {
        if ($script:launching -and $null -ne $script:proc -and -not $script:proc.HasExited) {
            # Still booting and not serving yet: nothing to shut down gracefully.
            Write-TrayLog 'stopping a server that has not finished starting'
            Stop-ProcessTree $script:proc.Id
        }
        $script:launching = $false
        return
    }
    $serverPid = [int]$info.pid
    if (-not (Test-NodeProcess $serverPid)) {
        Remove-Item -LiteralPath $RunFile -Force -ErrorAction SilentlyContinue
        $script:launching = $false
        return
    }
    $script:busy = $true
    try {
        Set-TrayState 'stopping'
        Set-Content -LiteralPath $StopFile -Value 'stop' -Encoding ASCII
        $deadline = (Get-Date).AddSeconds($StopTimeoutSeconds)
        while ((Get-Date) -lt $deadline -and (Test-NodeProcess $serverPid)) {
            Start-Sleep -Milliseconds 200
            [System.Windows.Forms.Application]::DoEvents()
        }
        if (Test-NodeProcess $serverPid) {
            Write-TrayLog ('server pid {0} did not stop in {1}s; forcing' -f $serverPid, $StopTimeoutSeconds)
            Stop-ProcessTree $serverPid
            Start-Sleep -Milliseconds 500
        }
        Remove-Item -LiteralPath $StopFile -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $RunFile -Force -ErrorAction SilentlyContinue
    } finally {
        $script:busy = $false
        $script:launching = $false
    }
}

function Open-BeaconBrowser([string]$Url) {
    if (-not $Url) { return }
    Start-Process -FilePath $Url
}

function Request-Open {
    $state = Get-ServerState
    if ($state.State -eq 'running') {
        Open-BeaconBrowser $state.Url
        return
    }
    if ($state.State -eq 'stopped') { Start-BeaconServer }
    $script:pendingOpen = $true
    $script:pendingSince = Get-Date
    Show-Balloon 'Starting Beacon...' 'info'
}

# ---- start with Windows --------------------------------------------------------------------------
function Get-AutostartEnabled {
    $prop = Get-ItemProperty -Path $RunKey -Name $RunValue -ErrorAction SilentlyContinue
    return ($null -ne $prop)
}

function Set-AutostartEnabled([bool]$Enabled) {
    if ($Enabled) {
        $cmd = '"' + (Join-Path $env:SystemRoot 'System32\wscript.exe') + '" "' + (Join-Path $AppRoot 'Beacon.vbs') + '" /startup'
        Set-ItemProperty -Path $RunKey -Name $RunValue -Value $cmd
    } else {
        Remove-ItemProperty -Path $RunKey -Name $RunValue -ErrorAction SilentlyContinue
    }
}

# ---- tray UI ----------------------------------------------------------------------------------
$script:iconOn = New-Object System.Drawing.Icon((Join-Path $AppRoot 'beacon.ico'))
$script:iconOff = New-Object System.Drawing.Icon((Join-Path $AppRoot 'beacon-off.ico'))
$script:notify = New-Object System.Windows.Forms.NotifyIcon
$script:notify.Icon = $script:iconOff
$script:notify.Text = 'Beacon: stopped'

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$script:miOpen = $menu.Items.Add('Open Beacon')
$script:miOpen.Font = New-Object System.Drawing.Font($script:miOpen.Font, [System.Drawing.FontStyle]::Bold)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
$script:miStart = $menu.Items.Add('Start Server')
$script:miStop = $menu.Items.Add('Stop Server')
$script:miRestart = $menu.Items.Add('Restart Server')
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
$script:miAuto = New-Object System.Windows.Forms.ToolStripMenuItem('Start Beacon when I sign in')
[void]$menu.Items.Add($script:miAuto)
$script:miLogs = $menu.Items.Add('View logs')
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
$script:miQuit = $menu.Items.Add('Quit (stops the server)')
$script:notify.ContextMenuStrip = $menu

function Set-TrayState([string]$State) {
    $text = 'Beacon: stopped'
    $icon = $script:iconOff
    if ($State -eq 'running') {
        $info = Read-RunInfo
        $text = 'Beacon: running'
        if ($null -ne $info -and ($info.PSObject.Properties.Name -contains 'port')) { $text = 'Beacon: running (port {0})' -f $info.port }
        $icon = $script:iconOn
    } elseif ($State -eq 'starting') {
        $text = 'Beacon: starting...'
    } elseif ($State -eq 'stopping') {
        $text = 'Beacon: stopping...'
    }
    if ($text.Length -gt 63) { $text = $text.Substring(0, 63) }
    $script:notify.Text = $text
    $script:notify.Icon = $icon
    $script:lastState = $State
}

function Update-Menu([string]$State) {
    $script:miStart.Enabled = ($State -eq 'stopped')
    $script:miStop.Enabled = ($State -eq 'running' -or $State -eq 'starting')
    $script:miRestart.Enabled = ($State -eq 'running' -or $State -eq 'starting')
    $script:miAuto.Checked = (Get-AutostartEnabled)
}

function Update-Status {
    if ($script:busy) { return }
    $state = Get-ServerState
    if ($state.State -eq 'running') {
        $script:launching = $false
        $script:userStopped = $false
        $script:recovering = $false
    }
    if ($state.State -ne $script:lastState) { Set-TrayState $state.State }
    Update-Menu $state.State

    if ($script:pendingOpen) {
        if ($state.State -eq 'running') {
            $script:pendingOpen = $false
            Open-BeaconBrowser $state.Url
        } elseif (((Get-Date) - $script:pendingSince).TotalSeconds -gt $StartTimeoutSeconds) {
            $script:pendingOpen = $false
            Show-Balloon 'Beacon did not start in time. Choose "View logs" from the tray menu.' 'error'
        }
    }
    if ($script:launching -and $null -ne $script:proc -and $script:proc.HasExited -and $state.State -ne 'running') {
        # The wrapper exited before the server came up (port in use, missing file, crash).
        $script:launching = $false
        if (-not $script:recovering) {
            $script:userStopped = $true
            $script:pendingOpen = $false
            Show-Balloon 'Beacon stopped right after starting. Choose "View logs" from the tray menu.' 'error'
        }
        return
    }
    if ($state.State -eq 'stopped' -and -not $script:launching -and -not $script:userStopped) {
        Invoke-Recovery
    }
}

function Invoke-Recovery {
    # The server stopped by itself (a crash): start it again, but not forever.
    $since = (Get-Date).AddMinutes(-$RecoveryWindowMinutes)
    $script:recoveries = @($script:recoveries | Where-Object { $_ -gt $since })
    if ($script:recoveries.Count -ge $MaxRecoveries) {
        $script:userStopped = $true
        $script:recovering = $false
        $script:pendingOpen = $false
        Write-TrayLog 'the server keeps stopping; not starting it again'
        Show-Balloon 'The Beacon server keeps stopping and DMX output is off. Choose "View logs" from the tray menu.' 'error'
        return
    }
    $script:recoveries += Get-Date
    Write-TrayLog 'the server stopped unexpectedly; starting it again'
    if (-not $script:recovering) {
        Show-Balloon 'The Beacon server stopped unexpectedly. Starting it again...' 'error'
    }
    $script:recovering = $true
    Start-BeaconServer
}

function Invoke-Safe([scriptblock]$Block) {
    try {
        & $Block
    } catch {
        Write-TrayLog ('error: ' + $_ + ' at ' + $_.InvocationInfo.PositionMessage)
    }
}

function Exit-Tray {
    Invoke-Safe { Stop-BeaconServer }
    $script:timer.Stop()
    $script:notify.Visible = $false
    $script:notify.Dispose()
    $script:context.ExitThread()
}

$script:miOpen.Add_Click({ Invoke-Safe { Request-Open } })
$script:miStart.Add_Click({ Invoke-Safe { Start-BeaconServer } })
$script:miStop.Add_Click({ Invoke-Safe { Stop-BeaconServer; Update-Status } })
$script:miRestart.Add_Click({
    Invoke-Safe {
        Stop-BeaconServer
        Start-BeaconServer
    }
})
$script:miAuto.Add_Click({
    Invoke-Safe {
        Set-AutostartEnabled (-not (Get-AutostartEnabled))
        $script:miAuto.Checked = (Get-AutostartEnabled)
    }
})
$script:miLogs.Add_Click({
    Invoke-Safe {
        if (Test-Path -LiteralPath $LogFile) {
            Start-Process -FilePath 'notepad.exe' -ArgumentList ('"' + $LogFile + '"')
        } else {
            Show-Balloon 'There is no server log yet.' 'info'
        }
    }
})
$script:miQuit.Add_Click({ Exit-Tray })
$menu.Add_Opening({ Invoke-Safe { Update-Menu (Get-ServerState).State } })
$script:notify.Add_DoubleClick({ Invoke-Safe { Request-Open } })

# One timer drives everything: signals from other launches, status polling, the pending open.
$script:timer = New-Object System.Windows.Forms.Timer
$script:timer.Interval = 1000
$script:timer.Add_Tick({
    Invoke-Safe {
        $script:tick++
        if ($script:quitEvent.WaitOne(0)) { Exit-Tray; return }
        if ($script:openEvent.WaitOne(0)) { Request-Open }
        if ($script:initialAction -ne '') {
            $action = $script:initialAction
            $script:initialAction = ''
            if ($action -eq 'start') { Start-BeaconServer } else { Request-Open }
        }
        if (($script:tick % 3) -eq 0 -or $script:pendingOpen -or $script:launching) { Update-Status }
    }
})

$script:openEvent = $openEvent
$script:quitEvent = $quitEvent
$script:context = New-Object System.Windows.Forms.ApplicationContext

$script:notify.Visible = $true
Write-TrayLog ('tray started (install dir {0}, data dir {1})' -f $AppRoot, $DataDir)
$script:timer.Start()
try {
    [System.Windows.Forms.Application]::Run($script:context)
} finally {
    try { $script:notify.Visible = $false } catch { }
    $openEvent.Dispose()
    $quitEvent.Dispose()
}
exit 0
