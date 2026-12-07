@echo off
rem ChatNoGPT uninstaller. The PowerShell script is copied to the temp folder and started from there, and this
rem file ends right away: a running batch file must not be deleted while cmd still reads it (the script removes
rem the install folder, this file included).
copy /y "%~dp0chatnogpt-uninstall.ps1" "%TEMP%\ChatNoGPT-uninstall.ps1" >nul
start "" powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%TEMP%\ChatNoGPT-uninstall.ps1"
