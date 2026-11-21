@echo off
rem Removes Beacon (the installed copy's uninstall.ps1 does the work). Your data is kept
rem unless you answer yes to the question, or run:  "Uninstall Beacon.cmd" -RemoveData
setlocal
title Uninstall Beacon
set "TARGET=%LOCALAPPDATA%\Programs\Beacon\uninstall.ps1"
if not exist "%TARGET%" (
    echo Beacon is not installed for this user ^(%TARGET% not found^).
    pause
    exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%TARGET%" %*
endlocal
