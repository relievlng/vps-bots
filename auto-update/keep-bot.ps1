<#
  Restarts the bot + website (start.ps1) if they're meant to be running but aren't.

  The "Keep Bot Running" scheduled task runs this at startup and every minute, so after a
  crash or a reboot they're back within a minute.

  "Meant to be running" = start.ps1 left logs\bot.pid / logs\website.pid behind. stop.ps1
  deletes those, so if you stop the bot with stop.ps1 it stays stopped, reboots included.
#>
param([string]$BotDir = "C:\Users\wink\Documents\Bot\Bot")

$log = Join-Path $PSScriptRoot "keep-alive.log"
function Write-Log([string]$Message) {
    if ((Test-Path $log) -and (Get-Item $log).Length -gt 1MB) { Move-Item $log "$log.old" -Force }
    Add-Content -Path $log -Value ("{0}  {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message) -Encoding UTF8
}

function Get-DownParts {
    foreach ($part in @(@{ Name = "bot"; Script = "bot.py" }, @{ Name = "website"; Script = "app.py" })) {
        $pidFile = Join-Path $BotDir "logs\$($part.Name).pid"
        if (-not (Test-Path -LiteralPath $pidFile)) { continue }      # stopped on purpose with stop.ps1
        $id = 0
        [void][int]::TryParse((Get-Content -LiteralPath $pidFile -Raw).Trim(), [ref]$id)
        $p = if ($id) { Get-CimInstance Win32_Process -Filter "ProcessId=$id" }
        # Check the command line too: after a reboot that PID may belong to something else.
        if (-not $p -or $p.CommandLine -notlike "*$($part.Script)*") { $part.Name }
    }
}

if (-not @(Get-DownParts).Count) { exit 0 }

# Something is down. Take the same lock the GitHub updater holds while it pulls and restarts
# the bot, so the two never restart it at the same moment, then look again.
$mutex = New-Object System.Threading.Mutex($false, "Global\GitHubAutoUpdate")
$owned = $false
try { $owned = $mutex.WaitOne(120000) } catch [System.Threading.AbandonedMutexException] { $owned = $true }
if (-not $owned) { exit 0 }   # updater busy; try again next minute
try {
    $down = @(Get-DownParts)
    if ($down.Count) {
        Write-Log "bot: $($down -join ' and ') not running; restarting with start.ps1"
        $ErrorActionPreference = "Continue"
        & (Join-Path $BotDir "start.ps1") *>&1 | ForEach-Object { Write-Log "bot:   $_" }
    }
} finally {
    $mutex.ReleaseMutex(); $mutex.Dispose()
}
