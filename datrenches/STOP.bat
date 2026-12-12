@echo off
rem Da Trenches bots: stops the bots and the relay on this VPS, and keeps them off (also when Windows restarts)
rem until START.bat runs again.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\vps.ps1" -Action Stop %*
if errorlevel 1 pause
