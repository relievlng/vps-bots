<#
  Sets up three scheduled tasks. Each starts at boot (or sign-in) and is re-run every minute,
  so whatever it looks after is back within a minute if it stops:

    GitHub Auto-Update    update.ps1 -Loop: pulls new commits every 10 s     log: update.log
    Keep txAdmin Running  keep-fivem.ps1: starts txAdmin if it's not running  log: keep-alive.log
    Keep Bot Running      keep-bot.ps1: restarts the bot + website if they    log: keep-alive.log
                          crashed (not if you stopped them with stop.ps1)

  Run from an elevated PowerShell:

    powershell -ExecutionPolicy Bypass -File C:\auto-update\install.ps1 -AlwaysOn
        24/7: runs from boot whether you're signed in or not. Asks for your Windows password
        once; Windows stores it with the tasks. It's what lets them run with nobody signed in,
        and lets git use the GitHub login saved on this server.
        Run this again if you change your Windows password.

    powershell -ExecutionPolicy Bypass -File C:\auto-update\install.ps1
        No password: runs only while you're signed in (an RDP disconnect is fine).

  Pause one:   Disable-ScheduledTask -TaskName "Keep txAdmin Running"   (Enable-ScheduledTask to resume)
  Remove all:  "GitHub Auto-Update","Keep txAdmin Running","Keep Bot Running" | ForEach-Object { Unregister-ScheduledTask $_ -Confirm:$false }
#>
param([switch]$AlwaysOn)
$ErrorActionPreference = "Stop"
$user = "$env:USERDOMAIN\$env:USERNAME"

$tasks = @(
    @{ Name = "GitHub Auto-Update"; Script = "update.ps1"; Args = "-Loop"; AlwaysRunning = $true
       Description = "Keeps the repos in $PSScriptRoot\repos.ps1 in sync with GitHub (checks every 10 s). Log: $PSScriptRoot\update.log" }
    @{ Name = "Keep txAdmin Running"; Script = "keep-fivem.ps1"; Args = ""
       Description = "Starts txAdmin (C:\server\FXServer.exe) at boot and within a minute if it stops. Log: $PSScriptRoot\keep-alive.log" }
    @{ Name = "Keep Bot Running"; Script = "keep-bot.ps1"; Args = ""
       Description = "Restarts the bot + website at boot and within a minute if they crash (not if stopped with stop.ps1). Log: $PSScriptRoot\keep-alive.log" }
)

function Get-Watcher {
    $script = Join-Path $PSScriptRoot "update.ps1"
    Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
        Where-Object { $_.CommandLine -like "*$script*" -and $_.CommandLine -like "*-Loop*" }
}

if ($AlwaysOn) {
    $cred = Get-Credential -UserName $user -Message "Windows password for $user, so these tasks can run while you're signed out"
    if (-not $cred) { throw "Cancelled, nothing changed." }
    if (-not $cred.GetNetworkCredential().Password) {
        throw "No password was typed, so nothing was changed. Run it again and type your Windows password in the box."
    }
}

# Stop the current watcher so the new setup starts cleanly (the keepers are short runs).
foreach ($t in $tasks) {
    if (Get-ScheduledTask -TaskName $t.Name -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $t.Name }
}
$deadline = (Get-Date).AddSeconds(20)
while ((Get-Watcher) -and (Get-Date) -lt $deadline) { Start-Sleep 1 }
Get-Watcher | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

foreach ($t in $tasks) {
    $file = Join-Path $PSScriptRoot $t.Script
    # conhost --headless: no console window.
    $argLine  = ("--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$file`" " + $t.Args).TrimEnd()
    $action   = New-ScheduledTaskAction -Execute "conhost.exe" -Argument $argLine
    $start    = if ($AlwaysOn) { New-ScheduledTaskTrigger -AtStartup } else { New-ScheduledTaskTrigger -AtLogOn -User $user }
    $everyMin = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)
    $limit    = if ($t.AlwaysRunning) { [TimeSpan]::Zero } else { New-TimeSpan -Minutes 10 }
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit $limit `
                    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable `
                    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -DontStopOnIdleEnd
    $reg = @{ TaskName = $t.Name; Action = $action; Trigger = @($start, $everyMin); Settings = $settings
              Description = $t.Description; Force = $true }
    try {
        if ($AlwaysOn) {
            Register-ScheduledTask @reg -User $user -Password $cred.GetNetworkCredential().Password -RunLevel Highest | Out-Null
        } else {
            Register-ScheduledTask @reg -Principal (New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest) | Out-Null
        }
    } catch {
        Write-Host "Couldn't set up '$($t.Name)': $($_.Exception.Message)" -ForegroundColor Red
        foreach ($u in $tasks) {   # put back whatever was there before
            if (Get-ScheduledTask -TaskName $u.Name -ErrorAction SilentlyContinue) { Start-ScheduledTask -TaskName $u.Name }
        }
        Write-Host "Nothing else was changed; the previous setup is running again."
        exit 1
    }
    Start-ScheduledTask -TaskName $t.Name
}

$mode = if ($AlwaysOn) { "24/7, signed in or not" } else { "while you're signed in" }
Write-Host "All set ($mode):" -ForegroundColor Green
$tasks | ForEach-Object { Write-Host "  $($_.Name)" }
Write-Host "Logs: $PSScriptRoot\update.log and $PSScriptRoot\keep-alive.log"
