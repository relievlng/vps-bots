@echo off
rem Da Trenches bots, moving to another VPS. Run this on the OLD VPS: it stops the bots here for good, packs .env and
rem the data folder into a DaTrenches-move-kit zip on the desktop, and keeps START.bat from starting them here again.
rem Then copy the zip to the new VPS and run START.bat there. More in README.md, "Moving to another VPS".
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\vps.ps1" -Action MoveOut %*
if errorlevel 1 pause
