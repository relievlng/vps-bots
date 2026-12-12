@echo off
rem Da Trenches bots: turns payment mode on or off for all 3 bots. While it's on, the bots stay online, but every
rem panel, card and reply in Discord says the payment was not received (contact the bot owner), and the logs stop.
rem It shows whether it's on now and asks first. Bot Control (the website) has the same switch.
rem No questions: PAYMENT-MODE.bat -Mode On   or   PAYMENT-MODE.bat -Mode Off
rem More in README.md, "Payment mode".
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\vps.ps1" -Action Payment %*
if errorlevel 1 pause
