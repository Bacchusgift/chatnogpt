@echo off
rem ChatNoGPT installer: runs the PowerShell installer that sits next to this file.
rem The file names carry the product name on purpose: "install.cmd" is a name many other programs use too.
rem The working directory is moved out of the self-extractor's temporary folder on purpose.
rem What happens is also written to %TEMP%\ChatNoGPT-Setup.log.
rem This window is never waited on for a key: a quiet install has no window to type into.
cd /d "%TEMP%"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0chatnogpt-setup.ps1" %*
if errorlevel 1 echo Installation did not finish. Read the messages above, or %TEMP%\ChatNoGPT-Setup.log
if errorlevel 1 if not "%1"=="-NoLaunch" pause
