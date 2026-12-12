# Creates (or updates) the scheduled task "VoidBots": runs start-bots.ps1 as SYSTEM at boot (1 minute after) and every
# 5 minutes after that, so the Void bots (void, staff, customer) come back after a reboot or a crash. start-bots.ps1
# only starts bots that aren't running, so this never makes a second copy. Made 2026-12-10 with the user's OK.
# SYSTEM like the DaTrenchesBots task: Windows refused (Access is denied) a task that runs as wink when an
# administrator other than wink creates it. VPS Manager (as wink) can still stop and restart SYSTEM programs.
# Run it as an administrator. VPS Manager's Stop for VoidBots turns the task off (so the bots stay stopped);
# its Start and Restart turn it back on.
$ErrorActionPreference = 'Stop'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -WorkingDirectory 'C:\voidbots' `
    -Argument '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "C:\voidbots\start-bots.ps1"'
$boot = New-ScheduledTaskTrigger -AtStartup
$boot.Delay = 'PT1M'
$every = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -MultipleInstances IgnoreNew `
    -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
Register-ScheduledTask -TaskName 'VoidBots' -Action $action -Trigger $boot, $every -Settings $settings -Principal $principal -Force `
    -Description 'Starts the Void bots (void, staff, customer) that are not running: at boot and every 5 minutes. C:\voidbots\start-bots.ps1' | Out-Null
$t = Get-ScheduledTask -TaskName 'VoidBots'
"Task 'VoidBots': $($t.State), runs as $($t.Principal.UserId) ($($t.Principal.LogonType), $($t.Principal.RunLevel))"
