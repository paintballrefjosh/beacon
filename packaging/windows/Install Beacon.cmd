@echo off
rem Installs Beacon for the current user (no administrator rights needed).
rem Runs install.ps1 with the execution policy bypassed for this one process only.
setlocal
title Install Beacon
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
if errorlevel 1 (
    echo.
    echo Beacon was not installed. See the message above.
    pause
)
endlocal
