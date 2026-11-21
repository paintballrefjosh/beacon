' Starts the Beacon tray with no console window. Used by the shortcuts and the sign-in Run key.
'   Beacon.vbs            open Beacon (starts the tray and the server if needed)
'   Beacon.vbs /startup   sign-in launch: tray and server, no browser
'   Beacon.vbs /quit      stop a running tray and its server
Option Explicit

Dim shell, fso, here, extra, arg, command
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)

extra = ""
For Each arg In WScript.Arguments
    If LCase(arg) = "/startup" Then extra = extra & " -Startup"
    If LCase(arg) = "/quit" Then extra = extra & " -Quit"
Next

command = "powershell.exe -NoProfile -NonInteractive -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & _
    here & "\Beacon-Tray.ps1""" & extra
' Window style 0 = hidden, False = do not wait.
shell.Run command, 0, False
