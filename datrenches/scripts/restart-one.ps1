# Restarts ONE of the three Da Trenches bots: main, staff or faction. That bot logs out of Discord and back in (a few
# seconds offline); the other two stay online. Used by VPS Manager's Restart buttons on the bot's page.
# It doesn't reload the code: after a code change, restart all three (vps.ps1 -Action Restart, or Restart in VPS Manager).
#   .\scripts\restart-one.ps1 -Bot staff
# How: writes data\restart-request.json, which the running bots pick up within a second (src\botControl.js), then
# waits for their answer in data\bot-status.json.
param(
    [Parameter(Mandatory)][ValidateSet('main', 'staff', 'faction')][string]$Bot,
    [int]$TimeoutSec = 120
)
$ErrorActionPreference = 'Stop'
$data = Join-Path (Split-Path -Parent $PSScriptRoot) 'data'
$statusFile = Join-Path $data 'bot-status.json'
function Get-NowMs { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
function Read-BotStatus {
    try { Get-Content -LiteralPath $statusFile -Raw -ErrorAction Stop | ConvertFrom-Json } catch { $null }
}

$pay = $null
try { $pay = Get-Content -LiteralPath (Join-Path $data 'payment-mode.json') -Raw -ErrorAction Stop | ConvertFrom-Json } catch { }
if ($pay -and $pay.on -eq $true) { throw "Payment mode is on: the bots can't restart one at a time while it is. Use Restart (all three) instead." }

$st = Read-BotStatus
if (-not $st -or -not (Get-Process -Id ([int]$st.pid) -ErrorAction SilentlyContinue) -or ((Get-NowMs) - [int64]$st.at) -gt 60000) {
    throw "The Da Trenches bots aren't running, or they run a version without one-bot restart. Use Start or Restart instead."
}
$state = $st.bots.$Bot
if (-not $state) { throw "There's no $Bot bot running (is its token set in .env?)." }

$id = [guid]::NewGuid().ToString()
$json = @{ id = $id; bot = $Bot; at = (Get-NowMs) } | ConvertTo-Json -Compress
[IO.File]::WriteAllText((Join-Path $data 'restart-request.json'), $json, (New-Object System.Text.UTF8Encoding $false))
Write-Output "Asked the $Bot bot ($($state.tag)) to log out of Discord and back in. The other bots stay online."

$deadline = (Get-Date).AddSeconds($TimeoutSec)
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 700
    $st = Read-BotStatus
    if ($st -and $st.lastRestart -and $st.lastRestart.id -eq $id) {
        if ($st.lastRestart.ok) { Write-Output "The $Bot bot is back online after $($st.lastRestart.seconds) s."; return }
        throw "The $Bot bot didn't restart: $($st.lastRestart.error)"
    }
}
throw "No answer from the bots within $TimeoutSec seconds. Check the log, or use Restart (all three)."
