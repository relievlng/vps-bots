@echo off
rem Da Trenches bots: one-click start. Installs what is missing (Node.js, the bots' packages, the relay program),
rem brings the settings over from a move kit, sets the bots and the relay to start with Windows, and starts them.
rem Running it again restarts the bots. More in README.md, "One-click start on a Windows VPS".
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\vps.ps1" -Action Start %*
if errorlevel 1 pause
