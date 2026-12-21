# Starts the four Void bots (void, staff, customer, media) that are not running yet.
# Safe to run any time: a bot that is already running is left alone, so a second copy never logs in with the same
# token. Run by the VoidBots scheduled task (at boot, then every 5 minutes, which brings back a bot that stopped)
# and by VPS Manager's Start and Restart buttons. The version before 2026-12-10 is start-bots.ps1.bak-20261210.
#   start-bots.ps1                      every bot that isn't running
#   start-bots.ps1 -Only customer_bot   just that one (VPS Manager's Restart/Start button on one bot)
# The media bot (added 2026-12-10) gets only its own settings file, media.env; the version before that is
# start-bots.ps1.bak-20261210-media.
param(
    [ValidateSet('void_bot', 'staff_bot', 'customer_bot', 'media_bot')][string[]]$Only
)
$env:PATH = "C:\Python312;C:\Python312\Scripts;$env:PATH"
$botDir = 'C:\Users\wink\Downloads\voidbots-v2-update'
$bots = @(
    @{ Name = 'void_bot';     Script = 'void_bot.py';     Env = 'C:\voidbots\void.env' },
    @{ Name = 'staff_bot';    Script = 'staff_bot.py';    Env = 'C:\voidbots\staff.env' },
    @{ Name = 'customer_bot'; Script = 'customer_bot.py'; Env = 'C:\voidbots\customer.env' },
    # Own: started with only its own file's settings, none of the other bots' (their tokens stay with them).
    # Needs: not started while that setting is empty.
    @{ Name = 'media_bot';    Script = 'media_bot.py';    Env = 'C:\voidbots\media.env'; Own = $true; Needs = 'MEDIA_TOKEN' }
)

# The NAME=value lines of a settings file, in order
function Read-BotEnv([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    Get-Content -LiteralPath $Path | ForEach-Object {
        if ($_ -match '^\s*([^#][^=]+)=(.*)$') { , @($matches[1].Trim(), $matches[2].Trim()) }
    }
}

# One start at a time (the 5-minute check, which runs as SYSTEM, and a button press in VPS Manager, which runs as
# wink, can meet): a lock both may use, administrators and SYSTEM
$lock = $null
$have = $false
try {
    $sec = New-Object System.Security.AccessControl.MutexSecurity
    foreach ($sid in 'S-1-5-32-544', 'S-1-5-18') {
        $who = New-Object System.Security.Principal.SecurityIdentifier($sid)
        $sec.AddAccessRule((New-Object System.Security.AccessControl.MutexAccessRule($who, 'FullControl', 'Allow')))
    }
    $created = $false
    $lock = [System.Threading.Mutex]::new($false, 'Global\VoidBotsStart', [ref]$created, $sec)
    try { $have = $lock.WaitOne(60000) } catch [System.Threading.AbandonedMutexException] { $have = $true }
} catch {
    Write-Output "(no start lock: $($_.Exception.Message))"
}
try {
    $running = @(Get-CimInstance Win32_Process -Filter "Name='python.exe'" | ForEach-Object { $_.CommandLine })
    $shared = @{}   # names of the settings loaded so far for the void, staff and customer bots
    # The log webhooks the staff bot made go in first, so the void bot gets its cheat-log webhooks too.
    # A value set in a bot's own .env file still wins (an empty NAME= line there clears it).
    foreach ($kv in @(Read-BotEnv 'C:\voidbots\data\webhooks.env')) {
        [System.Environment]::SetEnvironmentVariable($kv[0], $kv[1].Trim('"', "'"), 'Process')
        $shared[$kv[0]] = $true
    }
    foreach ($b in $bots) {
        $own = @(Read-BotEnv $b.Env)
        if (-not $b.Own) {
            # Each of these bots gets the settings it always had: its own file loaded on top of the ones before it, in this order
            foreach ($kv in $own) {
                [System.Environment]::SetEnvironmentVariable($kv[0], $kv[1], 'Process')
                $shared[$kv[0]] = $true
            }
        }
        if ($Only -and $Only -notcontains $b.Name) { continue }
        if ($b.Needs -and -not ($own | Where-Object { $_[0] -eq $b.Needs -and $_[1] })) {
            Write-Output "[$($b.Name)] not started: $($b.Needs) is empty in $($b.Env)"
            continue
        }
        $script = Join-Path $botDir $b.Script
        # Running already, however it was started (full path or just the file name): leave it alone
        $mine = '(^|[\\/\s"])' + [regex]::Escape($b.Script) + '("|\s|$)'
        if ($running | Where-Object { $_ -and $_ -match $mine }) {
            Write-Output "[$($b.Name)] already running"
            continue
        }
        $err = "C:\voidbots\$($b.Name)-err.log"
        # Keep the last run's log: it says why a bot stopped
        if (Test-Path $err) { Move-Item -LiteralPath $err -Destination "C:\voidbots\$($b.Name)-err.prev.log" -Force }
        $put = @{}
        if ($b.Own) {
            # Only its own settings: take the other bots' out for the start, load its file, and put everything back after
            foreach ($n in @($shared.Keys) + @($own | ForEach-Object { $_[0] })) {
                if (-not $put.ContainsKey($n)) { $put[$n] = [System.Environment]::GetEnvironmentVariable($n, 'Process') }
                [System.Environment]::SetEnvironmentVariable($n, $null, 'Process')
            }
            foreach ($kv in $own) { [System.Environment]::SetEnvironmentVariable($kv[0], $kv[1], 'Process') }
        }
        try {
            $proc = Start-Process -FilePath 'C:\Python312\python.exe' -ArgumentList $script -WorkingDirectory $botDir `
                -PassThru -WindowStyle Hidden -RedirectStandardOutput "C:\voidbots\$($b.Name).log" -RedirectStandardError $err
            Write-Output "[$($b.Name)] started, PID $($proc.Id)"
        } finally {
            foreach ($n in $put.Keys) { [System.Environment]::SetEnvironmentVariable($n, $put[$n], 'Process') }
        }
        Start-Sleep 2
    }
} finally {
    if ($have) { $lock.ReleaseMutex() }
}
