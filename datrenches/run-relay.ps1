# Keeps the relay running: the Cloudflare quick tunnel that carries the FiveM server's logs, screenshots, clips and
# /fivem commands to the bots (the FiveM host can't reach this PC directly). Started at boot by the "DaTrenchesRelay"
# scheduled task.
#  - A relay that is already running is kept, so its address stays the same.
#  - If it stops, it is started again (after 10 seconds, longer if it keeps failing). A quick tunnel gets a new random
#    address every time it starts: the address goes in cloudflared\relay-url.txt, the staff bot posts it (signed) in
#    Discord, and datrenches_bridge 3.6.1+ on the FiveM server switches to it by itself.
#  - Every minute it checks the relay from outside. If the relay can't be reached for 5 minutes in a row while the bots
#    answer here, it is started again (at most once every 30 minutes).
# Log: logs\relay-runner.log. cloudflared's own log: cloudflared\relay.log (the one before: relay.previous.log).
# Cloudflare sometimes refuses new quick tunnels for a few minutes (HTTP 429): it keeps trying, waiting longer each time.
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$root = $PSScriptRoot
$dir = Join-Path $root 'cloudflared'
$exe = Join-Path $dir 'cloudflared.exe'
$relayLog = Join-Path $dir 'relay.log'
$urlFile = Join-Path $dir 'relay-url.txt'
$runnerLog = Join-Path $root 'logs\relay-runner.log'
$botPoll = 'http://127.0.0.1:30125/fivem/poll'
$urlPattern = 'https://(?!api\.)[a-z0-9-]+\.trycloudflare\.com'
New-Item -ItemType Directory -Force -Path (Join-Path $root 'logs') | Out-Null
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# cloudflared reads ~\.cloudflared: give it its own empty home, so it never picks up another tunnel's config
$env:USERPROFILE = Join-Path $dir 'home'
$env:HOME = $env:USERPROFILE

function Write-RunnerLog([string]$text) {
    if ((Test-Path $runnerLog) -and (Get-Item $runnerLog).Length -gt 1MB) { Move-Item -Force $runnerLog "$runnerLog.old" }
    Add-Content -Path $runnerLog -Value "$((Get-Date).ToUniversalTime().ToString('yyyy-MM-dd HH:mm:ss')) UTC  $text"
}

# Only one runner at a time (the task, or someone starting this file by hand)
$mutex = New-Object System.Threading.Mutex($false, 'Global\DaTrenchesRelayRunner')
try {
    if (-not $mutex.WaitOne(0)) { exit 0 }
} catch [System.Threading.AbandonedMutexException] {
    # the runner before was killed: this one owns it now
}

function Get-Relay {
    Get-CimInstance Win32_Process -Filter "Name = 'cloudflared.exe'" | Where-Object { $_.ExecutablePath -eq $exe } | Select-Object -First 1
}

function Test-RelayAlive([int]$relayId) {
    $p = Get-Process -Id $relayId -ErrorAction SilentlyContinue
    return [bool]($p -and $p.Path -eq $exe)
}

# cloudflared's log is what it writes to its error output: that has everything, including why it stopped (a log file
# from --logfile leaves that out, e.g. "quick tunnel provisioning failed with status 429")
function Start-Relay {
    if (Test-Path $relayLog) { Move-Item -Force $relayLog (Join-Path $dir 'relay.previous.log') }
    $arguments = "tunnel --config `"$(Join-Path $dir 'relay.yml')`" --no-autoupdate --url http://127.0.0.1:30125"
    Start-Process -FilePath $exe -ArgumentList $arguments -WorkingDirectory $dir -WindowStyle Hidden `
        -RedirectStandardError $relayLog -RedirectStandardOutput (Join-Path $dir 'relay.out.log') | Out-Null
}

# The relay's address: the first trycloudflare address in its log (waits for it while the relay is starting)
function Read-RelayUrl([int]$relayId, [int]$waitSeconds) {
    $end = (Get-Date).AddSeconds($waitSeconds)
    while ($true) {
        if (Test-Path $relayLog) {
            $m = Select-String -Path $relayLog -Pattern $urlPattern -List
            if ($m) { return $m.Matches[0].Value }
        }
        if ((Get-Date) -ge $end -or -not (Test-RelayAlive $relayId)) { return $null }
        Start-Sleep -Seconds 2
    }
}

function Save-RelayUrl([string]$url) {
    $old = ''
    if (Test-Path $urlFile) { $old = [string](Get-Content $urlFile -TotalCount 1) }
    $old = $old.Trim()
    if ($old -eq $url) { return }
    # written whole and then moved into place, so the bot never reads half an address
    [IO.File]::WriteAllText("$urlFile.tmp", "$url`r`n")
    Move-Item -Force "$urlFile.tmp" $urlFile
    if ($old) { Write-RunnerLog "New relay address: $url (was $old)" } else { Write-RunnerLog "Relay address: $url" }
}

# True when the bots' web server answered: GET /fivem/poll is a 404 from the bot. Cloudflare's own errors are 5xx,
# and an address whose tunnel is gone doesn't resolve at all.
function Test-Answer([string]$uri) {
    try {
        Invoke-WebRequest -Uri $uri -Method Get -UseBasicParsing -TimeoutSec 20 | Out-Null
        return $true
    } catch {
        $resp = $_.Exception.Response
        return [bool]($resp -and [int]$resp.StatusCode -lt 500)
    }
}

Write-RunnerLog 'Relay runner started'
$lastHealthRestart = [datetime]::MinValue
$wait = 10
while ($true) {
    $relay = Get-Relay
    $adopted = [bool]$relay
    if (-not $relay) {
        Start-Relay
        Start-Sleep -Seconds 3
        $relay = Get-Relay
    }
    if ($relay) {
        $relayId = [int]$relay.ProcessId
        $since = Get-Date
        $url = Read-RelayUrl $relayId 90
        if ($url) { Save-RelayUrl $url }
        if ($adopted) { Write-RunnerLog "Watching the relay that was already running (pid $relayId)" }
        elseif ($url) { Write-RunnerLog "Started the relay (pid $relayId)" }
        else { Write-RunnerLog "Started the relay (pid $relayId), but it has no address yet" }
        $fails = 0
        $tick = 0
        while (Test-RelayAlive $relayId) {
            Start-Sleep -Seconds 5 # notices a relay that stopped within seconds; the checks below run once a minute
            $tick++
            if ($tick % 12 -ne 0) { continue }
            if (-not $url) {
                $url = Read-RelayUrl $relayId 0
                if ($url) { Save-RelayUrl $url }
                continue
            }
            if (((Get-Date) - $since).TotalMinutes -lt 2) { continue }
            if (-not (Test-Answer $botPoll)) { $fails = 0; continue } # the bots are down or restarting: not the relay's fault
            if (Test-Answer "$url/fivem/poll") {
                if ($fails -ge 2) { Write-RunnerLog "The relay can be reached again (after $fails failed checks)" }
                $fails = 0
                continue
            }
            $fails++
            if ($fails -eq 2) { Write-RunnerLog 'The relay cannot be reached from outside (2 checks in a row)' }
            if ($fails -ge 5 -and ((Get-Date) - $lastHealthRestart).TotalMinutes -ge 30) {
                Write-RunnerLog "The relay could not be reached for $fails minutes while the bots answer here: starting it again (it gets a new address)"
                $lastHealthRestart = Get-Date
                Stop-Process -Id $relayId -Force -ErrorAction SilentlyContinue
                break
            }
        }
        $ran = ((Get-Date) - $since).TotalSeconds
        if ($ran -lt 60) {
            # it keeps failing right away: don't hammer Cloudflare. A 429 means Cloudflare isn't handing out new quick
            # tunnels to this PC for a while (too many asked for); it passes by itself.
            $wait = [math]::Min($wait * 2, 300)
            $last = if (Test-Path $relayLog) { [string](Get-Content $relayLog -Tail 1) } else { 'no log' }
            $why = if ($last -match 'status 429') { ' Cloudflare is limiting new quick tunnels for a while.' } else { '' }
            Write-RunnerLog "The relay stopped after $([int]$ran) seconds; trying again in $wait seconds.$why Its last log line: $last"
        } else {
            $wait = 10
            Write-RunnerLog "The relay stopped (pid $relayId); starting it again in $wait seconds"
        }
    } else {
        $wait = [math]::Min($wait * 2, 300)
        $last = if (Test-Path $relayLog) { [string](Get-Content $relayLog -Tail 1) } else { 'no log' }
        $why = if ($last -match 'status 429') { ' Cloudflare is limiting new quick tunnels for a while.' } else { '' }
        Write-RunnerLog "The relay stopped right away; trying again in $wait seconds.$why Its last log line: $last"
    }
    Start-Sleep -Seconds $wait
}
