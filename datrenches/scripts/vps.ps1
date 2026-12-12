# One-click start, stop and move for the Da Trenches bots on a Windows VPS, run through the .bat files in the bot
# folder. Double-click them: they ask Windows for admin rights, because the bots run as Windows tasks.
#   START.bat            installs what's missing (Node.js LTS, the bots' npm packages, the relay program
#                        cloudflared), brings the settings over from a move kit when there's no .env yet, sets the
#                        bots and the relay to start with Windows (tasks DaTrenchesBots and DaTrenchesRelay, run as
#                        SYSTEM), starts them (a restart when they're already running) and waits until they're online.
#   STOP.bat             stops the bots and the relay and keeps them off, also when Windows restarts, until
#                        START.bat runs again.
#   MOVE-TO-NEW-VPS.bat  for the OLD VPS when moving: stops the bots there for good, packs .env and data\ into
#                        DaTrenches-move-kit-<date>.zip on the desktop and blocks START.bat there (MOVED-OUT.txt),
#                        so the bots never run on two VPSes at once.
#   PAYMENT-MODE.bat     turns payment mode on or off (data\payment-mode.json, also switched in Bot Control): the bots
#                        stay online, but every panel, card and reply says the payment was not received, and the logs
#                        stop. The running bots switch by themselves within about 15 seconds.
# Only this folder's programs are touched. They're found by this folder's path (run-bot.ps1, run-relay.ps1,
# logs\bot.log, cloudflared\cloudflared.exe), never by name, so other Node.js programs on the VPS keep running.
# Keep this file plain ASCII: Windows PowerShell 5.1 reads it in the ANSI code page.
[CmdletBinding()]
param(
    [ValidateSet('Start', 'Stop', 'MoveOut', 'Payment')]
    [string]$Action = 'Start',
    [ValidateSet('On', 'Off')]
    [string]$Mode,                       # Payment: turn payment mode on or off without asking
    [switch]$NoPause,                    # don't wait for Enter at the end, and don't ask (scripts and tests)
    [switch]$Yes,                        # MoveOut: don't ask before stopping the bots
    [switch]$NoTasks,                    # Start: install and restore only, and leave the tasks and running bots alone
    [string]$KitFolder,                  # MoveOut: where the move kit goes (default: the desktop)
    [string]$TaskPrefix = 'DaTrenches',  # the tasks are <prefix>Bots and <prefix>Relay (the tests use another prefix)
    [switch]$Elevated                    # set when this script started itself again with admin rights
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue' # downloads are many times slower with Windows PowerShell's progress bar
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$Root = (Resolve-Path -LiteralPath (Split-Path -Parent $PSScriptRoot)).ProviderPath.TrimEnd('\') # the bot folder
$BotTask = "${TaskPrefix}Bots"
$RelayTask = "${TaskPrefix}Relay"
$EnvFile = Join-Path $Root '.env'
$DataDir = Join-Path $Root 'data'
$DbFile = Join-Path $DataDir 'db.json'
$PaymentFile = Join-Path $DataDir 'payment-mode.json'
$PaymentText = 'Payment was not received. Please contact the bot owner @pmxl for assistance.' # the bots' default (src\paymentFlag.js)
$ProgressFile = Join-Path $DataDir 'payment-progress.json' # how far swapping / putting back every message is
$SweepDir = Join-Path $DataDir 'payment-hold' # the saved messages waiting to be put back
$BotLog = Join-Path $Root 'logs\bot.log'
$RelayDir = Join-Path $Root 'cloudflared'
$RelayExe = Join-Path $RelayDir 'cloudflared.exe'
$RelayUrlFile = Join-Path $RelayDir 'relay-url.txt'
$MovedOutFile = Join-Path $Root 'MOVED-OUT.txt'
$KitPattern = 'DaTrenches-move-kit*.zip'
$ProgramFiles64 = if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles }
$NodeExe = Join-Path $ProgramFiles64 'nodejs\node.exe' # where the Node.js installer puts it; run-bot.ps1 uses this one
$MinNode = 20
$CloudflaredUrl = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'

# ---- output ---------------------------------------------------------------------------------------------------------
function Write-Step([string]$Text) { Write-Host ''; Write-Host "== $Text" -ForegroundColor Cyan }
function Write-Ok([string]$Text) { Write-Host "   OK  $Text" -ForegroundColor Green }
function Write-Info([string]$Text) { Write-Host "       $Text" }
function Write-Warn([string]$Text) { Write-Host "   !!  $Text" -ForegroundColor Yellow }
# a problem the user can fix: shown in red without the script line, then the window waits
function Stop-Here([string]$Text) { throw (New-Object System.ApplicationException $Text) }

# A bot.log line for the console (it can't show emojis): dashes made plain, other non-ASCII left out
function Format-LogLine([string]$Line) {
    $text = $Line.Replace([string][char]0x2014, '-').Replace([string][char]0x2013, '-')
    $text = ($text -replace '[^\x20-\x7E]', '').Trim()
    if ($text.Length -gt 140) { $text = $text.Substring(0, 137) + '...' }
    return $text
}

# ---- admin rights ---------------------------------------------------------------------------------------------------
function Test-Admin {
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Start-Elevated {
    $list = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-Action', $Action,
        '-TaskPrefix', $TaskPrefix, '-Elevated')
    if ($NoPause) { $list += '-NoPause' }
    if ($Yes) { $list += '-Yes' }
    if ($NoTasks) { $list += '-NoTasks' }
    if ($Mode) { $list += @('-Mode', $Mode) }
    if ($KitFolder) { $list += @('-KitFolder', "`"$KitFolder`"") }
    Start-Process -FilePath 'powershell.exe' -ArgumentList $list -Verb RunAs
}

# ---- .env (values are only read here, never shown) ------------------------------------------------------------------
function Get-EnvValue([string]$Name) {
    if (-not (Test-Path -LiteralPath $EnvFile)) { return '' }
    foreach ($line in [IO.File]::ReadAllLines($EnvFile)) {
        if ($line -match "^\s*$Name\s*=(.*)$") {
            $value = ($Matches[1] -replace '\s+#.*$', '').Trim()
            return $value.Trim('"').Trim("'")
        }
    }
    return ''
}

function Get-BridgePort {
    $port = 0
    if ([int]::TryParse((Get-EnvValue 'BRIDGE_PORT'), [ref]$port) -and $port -gt 0) { return $port }
    return 30125
}

function Get-PortOwner([int]$Port) {
    $listen = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
    if (-not $listen.Count) { return $null }
    return Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$listen[0].OwningProcess)"
}

# ---- this folder's programs -----------------------------------------------------------------------------------------
# The bots: the runner (powershell running <folder>\run-bot.ps1), the cmd.exe it starts (its command line names
# <folder>\logs\bot.log, so the bots are found even when the runner is gone) and node.exe under it. With -WithRelay
# also the relay runner (run-relay.ps1) and <folder>\cloudflared\cloudflared.exe. Never "every node.exe": other bots
# on the VPS run the same command line (node src\index.js).
function Get-OurProcesses([switch]$WithRelay) {
    $all = @(Get-CimInstance Win32_Process)
    $folder = [regex]::Escape($Root)
    $runner = if ($WithRelay) { "$folder\\run-(bot|relay)\.ps1" } else { "$folder\\run-bot\.ps1" }
    $found = @{}
    $queue = New-Object System.Collections.Queue
    foreach ($p in $all) {
        $isOurs = ($p.Name -eq 'powershell.exe' -and $p.CommandLine -match $runner) -or
            ($p.Name -eq 'cmd.exe' -and $p.CommandLine -match "$folder\\logs\\bot\.log") -or
            ($WithRelay -and $p.ExecutablePath -and $p.ExecutablePath -eq $RelayExe)
        if ($isOurs -and -not $found.ContainsKey([int]$p.ProcessId)) { $found[[int]$p.ProcessId] = $p; $queue.Enqueue($p) }
    }
    while ($queue.Count -gt 0) { # and everything they started (a child is never older than its parent: pids get reused)
        $parent = $queue.Dequeue()
        foreach ($p in $all) {
            if ([int]$p.ParentProcessId -eq [int]$parent.ProcessId -and -not $found.ContainsKey([int]$p.ProcessId) -and
                $p.CreationDate -and $parent.CreationDate -and $p.CreationDate -ge $parent.CreationDate) {
                $found[[int]$p.ProcessId] = $p
                $queue.Enqueue($p)
            }
        }
    }
    return @($found.Values | Sort-Object CreationDate)
}

function Stop-OneProcess($Process) {
    $now = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$Process.ProcessId)" -ErrorAction SilentlyContinue
    if ($now -and $now.CreationDate -eq $Process.CreationDate) { Stop-Process -Id ([int]$Process.ProcessId) -Force -ErrorAction SilentlyContinue }
}

# Stops the bots (and with -WithRelay the relay): their tasks first, then whatever of this folder's is still running.
# -Disable also turns the tasks off, so Windows doesn't start them again. Returns what was running.
function Stop-OurProcesses([switch]$WithRelay, [switch]$Disable) {
    $names = @($BotTask)
    if ($WithRelay) { $names += $RelayTask }
    $before = @(Get-OurProcesses -WithRelay:$WithRelay)
    foreach ($name in $names) {
        $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
        if (-not $task) { continue }
        if ($task.State -eq 'Running') { Stop-ScheduledTask -TaskName $name }
        if ($Disable -and $task.State -ne 'Disabled') { $null = Disable-ScheduledTask -TaskName $name }
    }
    $left = $before
    for ($round = 0; $round -lt 10 -and $left.Count -gt 0; $round++) {
        foreach ($p in $left) { Stop-OneProcess $p }
        Start-Sleep -Milliseconds 700
        $left = @(Get-OurProcesses -WithRelay:$WithRelay)
    }
    if ($left.Count) {
        $list = ($left | ForEach-Object { "$($_.Name) (pid $($_.ProcessId))" }) -join ', '
        Stop-Here "These programs from this folder didn't stop: $list. Restart the VPS, then run this again."
    }
    return $before
}

function Write-StopReport($Stopped) {
    $bots = @($Stopped | Where-Object { $_.Name -eq 'node.exe' })
    $relays = @($Stopped | Where-Object { $_.Name -eq 'cloudflared.exe' })
    if ($bots.Count) { Write-Ok "Bots stopped (node.exe, pid $(@($bots | ForEach-Object { $_.ProcessId }) -join ', '))" }
    else { Write-Ok 'The bots were not running' }
    if ($relays.Count) { Write-Ok "Relay stopped (cloudflared.exe, pid $(@($relays | ForEach-Object { $_.ProcessId }) -join ', '))" }
    else { Write-Ok 'The relay was not running' }
    $tasks = @(@($BotTask, $RelayTask) | Where-Object { Get-ScheduledTask -TaskName $_ -ErrorAction SilentlyContinue })
    if ($tasks.Count) { Write-Ok "Turned off task $($tasks -join ' and task '), so Windows doesn't start them" }
}

function Write-PortNote {
    $port = Get-BridgePort
    $owner = Get-PortOwner -Port $port
    if ($owner) { Write-Warn "Port $port is still used by $($owner.Name) (pid $($owner.ProcessId)). It isn't run from this folder, so it was left alone." }
}

# ---- Windows tasks --------------------------------------------------------------------------------------------------
# If the tasks already run the bots from another folder on this VPS, starting this copy too would run them twice.
function Assert-OnlyCopy {
    foreach ($name in @($BotTask, $RelayTask)) {
        $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
        if (-not $task) { continue }
        $dir = [string]@($task.Actions)[0].WorkingDirectory
        if (-not $dir -or $dir.TrimEnd('\') -eq $Root) { continue }
        if ($task.State -eq 'Disabled' -or -not (Test-Path -LiteralPath (Join-Path $dir 'run-bot.ps1')) -or
            (Test-Path -LiteralPath (Join-Path $dir 'MOVED-OUT.txt'))) { continue }
        Stop-Here ("The bots on this VPS already run from $dir (task $name). Starting this copy too would run them twice. " +
            'To update them, copy the new files over that folder (keep its .env and data folder) and run START.bat there. ' +
            'To run them from this folder instead, run MOVE-TO-NEW-VPS.bat in that folder first, then START.bat here.')
    }
}

function Register-OneTask([string]$Name, [string]$Script, [string]$What) {
    $arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$Script`""
    $task = Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
    $same = $false
    if ($task) {
        $actions = @($task.Actions)
        $atBoot = @($task.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskBootTrigger' })
        $same = ($actions.Count -eq 1) -and ($actions[0].Execute -match '(^|\\)powershell(\.exe)?$') -and
            ($actions[0].Arguments -eq $arguments) -and ($actions[0].WorkingDirectory -eq $Root) -and
            ($task.Principal.UserId -match '(^|\\)SYSTEM$') -and ($atBoot.Count -ge 1)
    }
    if ($same) {
        Write-Ok "Task $Name is set up ($What)"
    } else {
        $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arguments -WorkingDirectory $Root
        $trigger = New-ScheduledTaskTrigger -AtStartup
        $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
        $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 `
            -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -StartWhenAvailable `
            -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        $null = Register-ScheduledTask -TaskName $Name -Action $action -Trigger $trigger -Principal $principal `
            -Settings $settings -Description "$What. Set up by START.bat in $Root." -Force
        $task = Get-ScheduledTask -TaskName $Name
        Write-Ok "Task $Name set up ($What): starts with Windows, runs as SYSTEM"
    }
    if ($task.State -eq 'Disabled') { $null = Enable-ScheduledTask -TaskName $Name }
}

# ---- installing -----------------------------------------------------------------------------------------------------
# Files from a downloaded ZIP are marked as coming from the internet: unmark them (not the bots' own folders)
function Unblock-OurFiles {
    $skip = @('node_modules', 'data', 'logs', 'cloudflared', '.git')
    foreach ($item in Get-ChildItem -LiteralPath $Root -Force) {
        if ($skip -contains $item.Name) { continue }
        if ($item.PSIsContainer) {
            Get-ChildItem -LiteralPath $item.FullName -Recurse -File -Force -ErrorAction SilentlyContinue | Unblock-File -ErrorAction SilentlyContinue
        } else {
            Unblock-File -LiteralPath $item.FullName -ErrorAction SilentlyContinue
        }
    }
}

function Get-NodeMajor {
    if (-not (Test-Path -LiteralPath $NodeExe)) { return 0 }
    $version = [string](& $NodeExe --version)
    if ($version -match '^v(\d+)\.') { return [int]$Matches[1] }
    return 0
}

# The newest Node.js LTS installer on nodejs.org: its version, name, address and SHA-256 (from nodejs.org's list)
function Find-NodeRelease {
    $index = Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json' -UseBasicParsing
    $release = $null
    foreach ($r in $index) { if ($r.lts -and (@($r.files) -contains 'win-x64-msi')) { $release = $r; break } }
    if (-not $release) { Stop-Here 'Could not find the Node.js LTS installer on nodejs.org. Install the LTS version from https://nodejs.org by hand, then run START.bat again.' }
    $version = [string]$release.version
    $msiName = "node-$version-x64.msi"
    $base = "https://nodejs.org/dist/$version"
    $sums = [string](Invoke-WebRequest -Uri "$base/SHASUMS256.txt" -UseBasicParsing).Content
    $sha = ''
    foreach ($line in ($sums -split "`n")) {
        if ($line -match "^([0-9a-fA-F]{64})\s+$([regex]::Escape($msiName))\s*$") { $sha = $Matches[1].ToLowerInvariant(); break }
    }
    if (-not $sha) { Stop-Here "nodejs.org has no checksum for $msiName. Install the LTS version from https://nodejs.org by hand, then run START.bat again." }
    return @{ Version = $version; Name = $msiName; Url = "$base/$msiName"; Sha256 = $sha }
}

# Installs that Node.js LTS, after checking the download against the checksum and its signature
function Install-Node {
    Write-Info 'Looking up the newest Node.js LTS on nodejs.org...'
    $release = Find-NodeRelease
    $version = $release.Version
    $msi = Join-Path $env:TEMP $release.Name
    Write-Info "Downloading Node.js $version (about 30 MB)..."
    Invoke-WebRequest -Uri $release.Url -OutFile $msi -UseBasicParsing
    $got = (Get-FileHash -LiteralPath $msi -Algorithm SHA256).Hash.ToLowerInvariant()
    $signature = Get-AuthenticodeSignature -LiteralPath $msi
    if ($got -ne $release.Sha256 -or $signature.Status -ne 'Valid') {
        Remove-Item -LiteralPath $msi -Force -ErrorAction SilentlyContinue
        Stop-Here 'The Node.js download did not check out (wrong checksum or signature). Run START.bat again, or install the LTS version from https://nodejs.org by hand.'
    }
    Write-Info "Installing Node.js $version..."
    $setup = Start-Process -FilePath 'msiexec.exe' -ArgumentList "/i `"$msi`" /qn /norestart" -Wait -PassThru
    Remove-Item -LiteralPath $msi -Force -ErrorAction SilentlyContinue
    if ($setup.ExitCode -ne 0 -and $setup.ExitCode -ne 3010) {
        Stop-Here "The Node.js installer stopped with code $($setup.ExitCode). Install the LTS version from https://nodejs.org by hand, then run START.bat again."
    }
}

# True when node_modules has exactly the packages package-lock.json asks for
function Test-Packages {
    $null = & $NodeExe (Join-Path $PSScriptRoot 'deps-ok.js') $Root
    return ($LASTEXITCODE -eq 0)
}

function Install-Packages {
    $npm = Join-Path (Split-Path -Parent $NodeExe) 'npm.cmd'
    if (-not (Test-Path -LiteralPath $npm)) { Stop-Here "npm isn't next to Node.js ($npm). Install the LTS version from https://nodejs.org by hand, then run START.bat again." }
    Write-Info 'Installing them with npm (needs the internet, takes a minute)...'
    Push-Location -LiteralPath $Root
    try {
        & $npm ci --omit=dev --no-audit --no-fund | Out-Host
        $code = $LASTEXITCODE
    } finally { Pop-Location }
    if ($code -ne 0) { Stop-Here "npm couldn't install the packages (exit code $code, see above). Check the internet connection and run START.bat again." }
    if (-not (Test-Packages)) { Stop-Here 'npm finished, but the packages still look incomplete. Run START.bat again.' }
    Write-Ok 'Packages installed'
}

# cloudflared, the relay program, from Cloudflare's GitHub releases; kept only if it's signed by Cloudflare
function Install-Relay {
    $null = New-Item -ItemType Directory -Force -Path $RelayDir
    $null = New-Item -ItemType Directory -Force -Path (Join-Path $RelayDir 'home')
    $config = Join-Path $RelayDir 'relay.yml'
    if (-not (Test-Path -LiteralPath $config)) { [IO.File]::WriteAllText($config, "no-autoupdate: true`r`n") }
    if (Test-Path -LiteralPath $RelayExe) { Write-Ok 'cloudflared is here'; return }
    Write-Info 'Downloading cloudflared from Cloudflare''s GitHub page (about 55 MB)...'
    $download = Join-Path $RelayDir 'cloudflared.download.exe'
    Invoke-WebRequest -Uri $CloudflaredUrl -OutFile $download -UseBasicParsing
    if (-not (Test-CloudflareSigned $download)) {
        Remove-Item -LiteralPath $download -Force -ErrorAction SilentlyContinue
        Stop-Here 'The cloudflared download is not signed by Cloudflare, so it was deleted. Run START.bat again.'
    }
    Move-Item -LiteralPath $download -Destination $RelayExe -Force
    Write-Ok 'cloudflared downloaded (signed by Cloudflare)'
}

function Test-CloudflareSigned([string]$Path) {
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    return ($signature.Status -eq 'Valid' -and [string]$signature.SignerCertificate.Subject -match 'O="?Cloudflare, Inc\.')
}

# ---- settings: .env and data\, and the move kit ---------------------------------------------------------------------
function Find-MoveKit {
    $places = @($Root, (Split-Path -Parent $Root), [Environment]::GetFolderPath('Desktop'), (Join-Path $env:USERPROFILE 'Downloads'))
    $kits = @()
    foreach ($place in ($places | Where-Object { $_ } | Select-Object -Unique)) {
        if (Test-Path -LiteralPath $place) { $kits += @(Get-ChildItem -LiteralPath $place -Filter $KitPattern -File -ErrorAction SilentlyContinue) }
    }
    return ($kits | Sort-Object LastWriteTime -Descending | Select-Object -First 1)
}

function Restore-MoveKit($Kit, [switch]$DataOnly) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    Write-Info "Found the move kit $($Kit.FullName)"
    $stage = Join-Path $Root ('.kit-restore-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
    [IO.Compression.ZipFile]::ExtractToDirectory($Kit.FullName, $stage)
    try {
        $kitEnv = Join-Path $stage '.env'
        $kitData = Join-Path $stage 'data'
        if (-not (Test-Path -LiteralPath $kitEnv)) { Stop-Here "$($Kit.Name) has no .env in it, so it isn't a move kit from MOVE-TO-NEW-VPS.bat." }
        $made = ''
        $infoFile = Join-Path $stage 'kit-info.json'
        if (Test-Path -LiteralPath $infoFile) {
            try { $info = [IO.File]::ReadAllText($infoFile) | ConvertFrom-Json; $made = " (packed on $($info.from), $($info.madeAt))" } catch { }
        }
        if (Test-Path -LiteralPath $kitData) {
            if (Test-Path -LiteralPath $DataDir) {
                if (@(Get-ChildItem -LiteralPath $DataDir -Force).Count) {
                    $aside = '{0}.before-move-kit-{1}' -f $DataDir, (Get-Date -Format 'yyyyMMdd-HHmmss')
                    Move-Item -LiteralPath $DataDir -Destination $aside
                    Write-Warn "There was already a data folder here: it's kept as $(Split-Path -Leaf $aside)."
                } else {
                    Remove-Item -LiteralPath $DataDir -Force
                }
            }
            Move-Item -LiteralPath $kitData -Destination $DataDir
        }
        if (-not $DataOnly) { Move-Item -LiteralPath $kitEnv -Destination $EnvFile }
        $count = @(Get-ChildItem -LiteralPath $DataDir -Recurse -File -Force -ErrorAction SilentlyContinue).Count
        if ($DataOnly) { Write-Ok "Restored data\ from the move kit$made, $count files (the .env that was here stays)" }
        else { Write-Ok "Restored .env and data\ from the move kit$made, $count files" }
    } finally {
        Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# True when the bots have their settings (restored from a move kit if needed)
function Confirm-Settings {
    if (-not (Test-Path -LiteralPath $EnvFile)) {
        $kit = Find-MoveKit
        if ($kit) { Restore-MoveKit -Kit $kit; return $true }
        Write-Warn 'There is no .env here yet, and there is no move kit (DaTrenches-move-kit...zip) here, on the desktop or in Downloads.'
        return $false
    }
    Write-Ok '.env is here (the bot tokens and settings)'
    if (Test-Path -LiteralPath $DbFile) { Write-Ok 'data\db.json is here (everything the bots saved)'; return $true }
    $kit = Find-MoveKit
    if ($kit) { Restore-MoveKit -Kit $kit -DataOnly; return $true }
    Write-Warn 'There is no data\db.json here, so the bots would start with no saved settings: no log channels, panels, tickets or gangs.'
    Write-Info 'Moving from another VPS? Close this window, run MOVE-TO-NEW-VPS.bat there, put the zip it makes in this folder and run START.bat again.'
    if (-not $NoPause) {
        $answer = Read-Host '       Start them with no saved settings anyway? Type Y and press Enter (anything else stops)'
        if ([string]$answer -notmatch '^\s*[yY]') { Stop-Here 'Stopped: nothing was started.' }
    }
    return $true
}

function Test-JsonFile([string]$Path) {
    if (Test-Path -LiteralPath $NodeExe) {
        & $NodeExe -e "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))" $Path
        return ($LASTEXITCODE -eq 0)
    }
    try { $null = [IO.File]::ReadAllText($Path) | ConvertFrom-Json; return $true } catch { return $false }
}

# .env and everything in data\ (not half-written *.tmp files), plus kit-info.json saying where and when it was packed
function New-MoveKit {
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $folder = if ($KitFolder) { $KitFolder } else { [Environment]::GetFolderPath('Desktop') }
    if (-not $folder -or -not (Test-Path -LiteralPath $folder)) { $folder = Split-Path -Parent $Root }
    $path = Join-Path $folder ('DaTrenches-move-kit-{0}.zip' -f (Get-Date -Format 'yyyy-MM-dd-HHmmss'))
    $files = New-Object System.Collections.Generic.List[System.IO.FileInfo]
    $files.Add((Get-Item -LiteralPath $EnvFile))
    if (Test-Path -LiteralPath $DataDir) {
        foreach ($f in Get-ChildItem -LiteralPath $DataDir -Recurse -File -Force) { if ($f.Extension -ne '.tmp') { $files.Add($f) } }
    }
    $zip = [IO.Compression.ZipFile]::Open($path, [IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($f in $files) {
            $entry = $f.FullName.Substring($Root.Length + 1).Replace('\', '/')
            $null = [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $f.FullName, $entry, [IO.Compression.CompressionLevel]::Optimal)
        }
        $info = [ordered]@{
            madeAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-dd HH:mm') + ' UTC'
            from = $env:COMPUTERNAME
            folder = $Root
            files = $files.Count
        }
        $writer = New-Object IO.StreamWriter(($zip.CreateEntry('kit-info.json')).Open())
        try { $writer.Write(($info | ConvertTo-Json)) } finally { $writer.Dispose() }
    } finally {
        $zip.Dispose()
    }
    return (Get-Item -LiteralPath $path)
}

# ---- starting and watching ------------------------------------------------------------------------------------------
# New whole lines of a file from byte $Offset on (moves $Offset past them; starts over if the file got smaller)
function Read-NewLines([string]$File, [ref]$Offset) {
    if (-not (Test-Path -LiteralPath $File)) { return @() }
    $stream = [IO.File]::Open($File, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]'ReadWrite, Delete')
    try {
        if ($stream.Length -lt $Offset.Value) { $Offset.Value = 0 }
        $count = [int]($stream.Length - $Offset.Value)
        if ($count -le 0) { return @() }
        $buffer = New-Object byte[] $count
        $null = $stream.Seek($Offset.Value, [IO.SeekOrigin]::Begin)
        $read = $stream.Read($buffer, 0, $count)
        $end = [Array]::LastIndexOf($buffer, [byte]10, $read - 1)
        if ($end -lt 0) { return @() }
        $Offset.Value += $end + 1
        $text = [Text.Encoding]::UTF8.GetString($buffer, 0, $end)
        return @($text -split "`n" | ForEach-Object { $_.TrimEnd("`r") })
    } finally {
        $stream.Dispose()
    }
}

function Start-Bots {
    $stopped = @(Stop-OurProcesses) # a restart when they're running
    if (@($stopped | Where-Object { $_.Name -eq 'node.exe' }).Count) { Write-Info 'The bots were running: restarting them.' }
    $port = Get-BridgePort
    $owner = Get-PortOwner -Port $port
    if ($owner) {
        Stop-Here "Port $port is used by another program, $($owner.Name) (pid $($owner.ProcessId)). The bots need it to receive the FiveM server's logs: close that program and run START.bat again."
    }
    $logStart = 0L
    if (Test-Path -LiteralPath $BotLog) { $logStart = (Get-Item -LiteralPath $BotLog).Length }
    Start-ScheduledTask -TaskName $BotTask
    Write-Ok 'Bots started'
    $relayStartedAt = $null
    if ((Get-ScheduledTask -TaskName $RelayTask).State -eq 'Running') {
        Write-Ok 'The relay is already running (its address stays the same)'
    } else {
        $relayStartedAt = Get-Date
        Start-ScheduledTask -TaskName $RelayTask
        Write-Ok 'Relay started'
    }
    return @{ LogStart = $logStart; RelayStartedAt = $relayStartedAt }
}

# Shows the bots' log until each bot with a token in .env says it's ready (2.5 minutes at most). True when all are.
# -Until: also wait for a log line like this (e.g. payment mode's notice going up).
function Wait-Online($Started, [string]$Until = '') {
    Write-Step 'Waiting for the bots to come online'
    $expected = [ordered]@{ main = $true; staff = [bool](Get-EnvValue 'LOGS_BOT_TOKEN'); faction = [bool](Get-EnvValue 'FACTION_BOT_TOKEN') }
    $ready = @{}
    $failed = @{}
    $untilSeen = -not $Until
    $offset = [long]$Started.LogStart
    $deadline = (Get-Date).AddSeconds(150)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 2
        foreach ($line in @(Read-NewLines $BotLog ([ref]$offset))) {
            $text = Format-LogLine $line
            if ($text) { Write-Host "       | $text" -ForegroundColor DarkGray }
            if ($line -match '^\[(main|staff|faction)-bot\] Ready') { $ready[$Matches[1]] = $true }
            elseif ($line -match '^\[(main|staff|faction)-bot\] Login failed') { $failed[$Matches[1]] = $true }
            if ($Until -and $line -match $Until) { $untilSeen = $true }
        }
        $waiting = @($expected.Keys | Where-Object { $expected[$_] -and -not $ready[$_] -and -not $failed[$_] })
        if (($waiting.Count -eq 0 -and $untilSeen) -or $failed['main']) { break }
    }
    $label = @{ main = 'main bot'; staff = 'staff bot'; faction = 'faction bot' }
    $token = @{ main = 'DISCORD_TOKEN'; staff = 'LOGS_BOT_TOKEN'; faction = 'FACTION_BOT_TOKEN' }
    $allOnline = $true
    foreach ($key in @($expected.Keys)) {
        if (-not $expected[$key]) { Write-Info "The $($label[$key]) is off: $($token[$key]) is empty in .env."; continue }
        if ($ready[$key]) { Write-Ok "The $($label[$key]) is online" }
        elseif ($failed[$key]) { $allOnline = $false; Write-Warn "The $($label[$key]) could not log in: check $($token[$key]) in .env (the log lines above say why)." }
        else { $allOnline = $false; Write-Warn "The $($label[$key]) isn't online yet. It keeps starting in the background: see logs\bot.log." }
    }

    # the relay's address: a new one when the relay was just started (the bot posts it, and the FiveM server follows it)
    if ($Started.RelayStartedAt) {
        $until = (Get-Date).AddSeconds(60)
        while ((Get-Date) -lt $until -and -not ((Test-Path -LiteralPath $RelayUrlFile) -and
                (Get-Item -LiteralPath $RelayUrlFile).LastWriteTime -ge $Started.RelayStartedAt)) { Start-Sleep -Seconds 2 }
    }
    $url = ''
    if (Test-Path -LiteralPath $RelayUrlFile) { $url = ([string](Get-Content -LiteralPath $RelayUrlFile -TotalCount 1)).Trim() }
    if ($url) { Write-Ok "The relay is up: $url" }
    else { Write-Warn 'The relay has no address yet. It keeps trying by itself (Cloudflare sometimes makes it wait a few minutes): see logs\relay-runner.log.' }
    return $allOnline
}

# ---- the three actions ----------------------------------------------------------------------------------------------
function Invoke-Start {
    if (Test-Path -LiteralPath $MovedOutFile) {
        Stop-Here ('The bots were moved from this folder to another VPS (MOVED-OUT.txt here says when), so START.bat does not start them here: they would run twice. ' +
            'To run them on this VPS again, stop them on the other VPS first (STOP.bat there), then delete MOVED-OUT.txt and run START.bat.')
    }
    # the bots' deepest files sit about 80 characters below this folder (more while a move kit is unpacked), and Windows
    # PowerShell can't reach past 260
    if ($Root.Length -gt 150) {
        Stop-Here ("This folder's path is too long for Windows ($($Root.Length) characters): some of the bots' files would end up deeper than Windows allows. " +
            'Move the bot folder somewhere shorter, like C:\DaTrenches, and run START.bat there.')
    }
    if (-not [Environment]::Is64BitOperatingSystem) { Stop-Here 'The bots need 64-bit Windows.' }
    if (-not $NoTasks) { Assert-OnlyCopy }
    Unblock-OurFiles

    Write-Step 'Node.js'
    $major = Get-NodeMajor
    if ($major -lt $MinNode) {
        if ($major) { Write-Info "Node.js $major is too old (the bots need $MinNode or newer), so it gets updated." }
        else { Write-Info 'Node.js is not installed yet.' }
        Install-Node
        if ((Get-NodeMajor) -lt $MinNode) { Stop-Here 'Node.js did not install. Install the LTS version from https://nodejs.org by hand, then run START.bat again.' }
    }
    Write-Ok "Node.js $([string](& $NodeExe --version))"

    Write-Step 'Settings (.env and data)'
    $haveSettings = Confirm-Settings

    Write-Step 'Packages'
    if (Test-Packages) {
        Write-Ok 'The bots'' packages are installed'
    } else {
        if (-not $NoTasks) {
            $stopped = @(Stop-OurProcesses)
            if ($stopped.Count) { Write-Info 'Stopped the running bots to update their packages.' }
        }
        Install-Packages
    }

    Write-Step 'Relay program (cloudflared)'
    Install-Relay

    if (-not $haveSettings) {
        Write-Step 'One more thing'
        Write-Info 'Everything is installed, but the bots need their settings before they can start:'
        Write-Info '- Moving from another VPS: run MOVE-TO-NEW-VPS.bat there, copy the DaTrenches-move-kit zip it makes into this folder (or onto this desktop), then run START.bat again.'
        Write-Info '- New setup: copy .env.example to .env, fill in the bot tokens (README.md, "Setup"), then run START.bat again.'
        return
    }
    if ($NoTasks) {
        Write-Step 'Test run'
        Write-Info 'Everything is ready. The tasks were not set up and nothing was started (-NoTasks).'
        return
    }

    Write-Step 'Starting with Windows'
    Register-OneTask -Name $BotTask -Script (Join-Path $Root 'run-bot.ps1') -What 'Da Trenches bots (main, staff and faction)'
    Register-OneTask -Name $RelayTask -Script (Join-Path $Root 'run-relay.ps1') -What 'Da Trenches relay (carries the FiveM server''s logs and commands)'

    Write-Step 'Starting'
    $started = Start-Bots
    $online = Wait-Online -Started $started

    Write-Step 'Done'
    if ($online) { Write-Ok 'The bots are online. They start by themselves when Windows starts, and again 10 seconds after a crash.' }
    else { Write-Warn 'Not everything is online yet: see the notes above.' }
    if (Test-PaymentOn) { Write-Warn 'Payment mode is ON: the bots only show the payment notice and post no logs. PAYMENT-MODE.bat (or Bot Control) turns it off.' }
    Write-Info 'STOP.bat stops them, START.bat restarts them, and logs\bot.log is their log.'
}

# ---- payment mode ---------------------------------------------------------------------------------------------------
# data\payment-mode.json: { "on": true|false, "since": "<time>", "by": "<who>", "message": "<optional other text>" }.
# The running bots watch it: on, they restart in payment mode (online, but every panel, card and reply says the payment
# was not received, and no logs); off, they restart normally and put every panel and card back. Bot Control (the
# website) writes the same file.
function Get-PaymentMode {
    if (-not (Test-Path -LiteralPath $PaymentFile)) { return $null }
    try { return ([IO.File]::ReadAllText($PaymentFile, [Text.Encoding]::UTF8) | ConvertFrom-Json) } catch { return $null }
}

function Test-PaymentOn {
    $state = Get-PaymentMode
    return [bool]($state -and $state.on -eq $true)
}

function Set-PaymentMode([bool]$On) {
    $old = Get-PaymentMode
    $data = [ordered]@{ on = $On; since = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ'); by = 'PAYMENT-MODE.bat' }
    if ($old -and $old.message) { $data['message'] = [string]$old.message } # a text set in Bot Control stays
    if (-not (Test-Path -LiteralPath $DataDir)) { $null = New-Item -ItemType Directory -Path $DataDir }
    $tmp = "$PaymentFile.tmp"
    [IO.File]::WriteAllText($tmp, ($data | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding $false)) # no BOM
    # swapped in whole: the running bots never see it missing or half written ([NullString]: no backup copy)
    if (Test-Path -LiteralPath $PaymentFile) { [IO.File]::Replace($tmp, $PaymentFile, [NullString]::Value) } else { [IO.File]::Move($tmp, $PaymentFile) }
}

# data\payment-progress.json, written by the bots while they swap every message (payment mode) or put them back (normal
# start). Only a round that started after $After counts (an older file is from before).
function Get-PaymentProgress([datetime]$After) {
    if (-not (Test-Path -LiteralPath $ProgressFile)) { return $null }
    try { $p = [IO.File]::ReadAllText($ProgressFile, [Text.Encoding]::UTF8) | ConvertFrom-Json } catch { return $null }
    if (-not $p -or -not $p.started) { return $null }
    try {
        $startedAt = if ($p.started -is [datetime]) { $p.started.ToUniversalTime() } else {
            [DateTime]::Parse([string]$p.started, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
        }
    } catch { return $null }
    if ($startedAt -lt $After.AddSeconds(-2)) { return $null }
    return $p
}

# Shows how far the bots are with every other message (log cards, welcome cards...), for $Seconds at most
function Watch-PaymentProgress([bool]$TurnOn, [datetime]$After, [int]$Seconds) {
    $doing = if ($TurnOn) { 'Swapped for the notice' } else { 'Put back' }
    $donePhase = if ($TurnOn) { 'swapped' } else { 'restored' }
    if ($Seconds -gt 60) { Write-Info 'This takes about a minute for every 1,500 messages. You can close this window: it carries on by itself, and Bot Control shows how far it is.' }
    $began = Get-Date
    $deadline = $began.AddSeconds($Seconds)
    $last = ''
    $p = $null
    while ((Get-Date) -lt $deadline) {
        $p = Get-PaymentProgress -After $After
        if ($p) {
            $total = [int]$p.total
            $done = [int]$p.done
            $left = ''
            if ($p.phase -ne $donePhase -and $done -ge 20 -and $total -gt $done) {
                $rate = $done / [Math]::Max(1, ((Get-Date) - $began).TotalSeconds)
                $left = ', about {0} min left' -f [Math]::Max(1, [Math]::Ceiling(($total - $done) / $rate / 60))
            }
            $line = '{0}: {1:N0} of {2:N0} message(s) in {3} channel(s){4}' -f $doing, $done, $total, [int]$p.channels, $left
            if ($line -ne $last) { Write-Info $line; $last = $line }
            if ($p.phase -eq $donePhase) { break }
        } elseif (-not $TurnOn -and -not @(Get-ChildItem -LiteralPath $SweepDir -Filter '*.json' -ErrorAction SilentlyContinue).Count) {
            break # nothing was waiting to be put back
        } elseif (((Get-Date) - $began).TotalSeconds -gt 90) {
            break
        }
        Start-Sleep -Seconds 3
    }
    if ($p -and $p.phase -eq $donePhase) {
        if ($TurnOn) { Write-Ok ('Every message the bots posted shows the notice: {0:N0} in {1} channel(s)' -f ([int]$p.done + [int]$p.already), [int]$p.channels) }
        else { Write-Ok ('Every message is back as it was: {0:N0} in {1} channel(s)' -f [int]$p.done, [int]$p.channels) }
        if ([int]$p.failed) {
            $when = if ($TurnOn) { '' } else { ' They are tried again at the next start.' }
            Write-Warn ("{0} message(s) could not be changed (logs\bot.log says why).$when" -f [int]$p.failed)
        }
        if ([int]$p.skipped) {
            if ($TurnOn) { Write-Info ("{0} message(s) stay as they were, in channels the bots can't change: their buttons only answer with the notice." -f [int]$p.skipped) }
            else { Write-Info ("{0} message(s) are in channels the bots can't reach right now: they're put back at the next start." -f [int]$p.skipped) }
        }
    } elseif ($p) {
        Write-Info ('It carries on in the background ({0:N0} of {1:N0} so far): Bot Control shows how far it is.' -f [int]$p.done, [int]$p.total)
    } elseif ($TurnOn) {
        Write-Info 'It starts once the panels show the notice, and carries on in the background: Bot Control shows how far it is.'
    } else {
        Write-Ok 'There were no other messages to put back.'
    }
}

function Invoke-Payment {
    $state = Get-PaymentMode
    $isOn = [bool]($state -and $state.on -eq $true)
    $text = if ($state -and $state.message) { [string]$state.message } else { $PaymentText }
    Write-Step 'Payment mode'
    if ($isOn) {
        $since = if ($state.since) { " (since $($state.since) UTC" + $(if ($state.by) { ", by $($state.by))" } else { ')' }) } else { '' }
        Write-Warn "Payment mode is ON$since. The bots are online, but every message, panel and reply of theirs says the payment was not received, and the logs are paused."
    } else {
        Write-Ok 'Payment mode is off: the bots run normally.'
    }
    $target = $Mode
    if (-not $target) {
        if ($NoPause) { Stop-Here 'Say what to do: -Mode On or -Mode Off.' }
        Write-Host ''
        if ($isOn) {
            Write-Host '  Turning it off restarts the bots normally: every message, panel and card goes back to how it was, and the logs carry on.' -ForegroundColor Yellow
            $answer = Read-Host '  Type OFF and press Enter to turn payment mode off (anything else changes nothing)'
            if ([string]$answer -notmatch '^\s*off\s*$') { Write-Info 'Nothing was changed.'; return }
            $target = 'Off'
        } else {
            Write-Host '  Turning it on keeps the 3 bots online, but every message they ever posted (panels, cards, log cards...) and every reply then says:' -ForegroundColor Yellow
            Write-Host "    $text" -ForegroundColor Yellow
            Write-Host '  and the logs stop until payment mode is turned off again. Each message is saved first, so it all goes back afterwards.' -ForegroundColor Yellow
            $answer = Read-Host '  Type ON and press Enter to turn payment mode on (anything else changes nothing)'
            if ([string]$answer -notmatch '^\s*on\s*$') { Write-Info 'Nothing was changed.'; return }
            $target = 'On'
        }
    }
    $turnOn = $target -eq 'On'
    if ($turnOn -eq $isOn) { Write-Ok "Payment mode is already $($target.ToLower()): nothing to change."; return }

    $logStart = 0L
    if (Test-Path -LiteralPath $BotLog) { $logStart = (Get-Item -LiteralPath $BotLog).Length }
    $switchedAt = (Get-Date).ToUniversalTime()
    Set-PaymentMode -On $turnOn
    if ($turnOn) { Write-Ok 'Payment mode is now ON' } else { Write-Ok 'Payment mode is now OFF' }

    $task = Get-ScheduledTask -TaskName $BotTask -ErrorAction SilentlyContinue
    $running = @(Get-OurProcesses | Where-Object { $_.Name -eq 'node.exe' }).Count -gt 0
    if (-not $running -and (-not $task -or $task.State -ne 'Running')) {
        $how = if ($turnOn) { 'in payment mode' } else { 'normally' }
        Write-Info "The bots aren't running on this VPS, so nothing changes in Discord yet: START.bat starts them $how."
        return
    }

    Write-Step 'Switching the bots'
    # the running bots notice within a few seconds and restart in the other mode (bots from before payment mode
    # existed don't: those are restarted here)
    $started = @{ LogStart = $logStart; RelayStartedAt = $null }
    $offset = $logStart
    $switching = $false
    $deadline = (Get-Date).AddSeconds(25)
    while (-not $switching -and (Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 2
        foreach ($line in @(Read-NewLines $BotLog ([ref]$offset))) {
            $shown = Format-LogLine $line
            if ($shown) { Write-Host "       | $shown" -ForegroundColor DarkGray }
            if ($line -match '^\[payment\] Payment mode was turned|^===== (Bots stopped|Starting the bots)') { $switching = $true }
        }
    }
    if ($switching) { $started.LogStart = $offset }
    else {
        Write-Info "The bots didn't switch by themselves: restarting them."
        $started = Start-Bots
    }
    $until = if ($turnOn) { '^\[payment\] The payment notice is up' } else { '' }
    $online = Wait-Online -Started $started -Until $until

    Write-Step $(if ($turnOn) { 'Every other message (log cards, welcome cards, tickets...)' } else { 'Putting every message back' })
    Watch-PaymentProgress -TurnOn $turnOn -After $switchedAt -Seconds $(if ($NoPause) { 30 } else { 1800 })

    Write-Step 'Done'
    if ($turnOn) {
        if ($online) { Write-Ok 'Payment mode is on. The 3 bots are online and show only the payment notice everywhere; the logs are paused.' }
        else { Write-Warn 'Payment mode is on, but not everything is online yet: see the notes above.' }
        Write-Info 'Run PAYMENT-MODE.bat again (or use the switch in Bot Control) to turn it off: every message goes back to how it was.'
    } else {
        if ($online) { Write-Ok 'Payment mode is off. The bots run normally again: the panels, cards and messages are back, and so are the logs.' }
        else { Write-Warn 'Payment mode is off, but not everything is online yet: see the notes above.' }
    }
}

function Invoke-Stop {
    Write-Step 'Stopping the bots and the relay'
    $stopped = @(Stop-OurProcesses -WithRelay -Disable)
    Write-StopReport -Stopped $stopped
    Write-PortNote
    Write-Step 'Done'
    Write-Ok 'They stay off, also when Windows restarts, until you run START.bat again.'
}

function Invoke-MoveOut {
    if (-not (Test-Path -LiteralPath $EnvFile)) { Stop-Here "There's no .env in this folder, so there's nothing to move." }
    if (Test-Path -LiteralPath $MovedOutFile) { Write-Warn 'The bots were already moved out of this folder once. This packs the same settings again.' }
    if (-not $Yes) {
        Write-Host ''
        Write-Host '  This stops the bots and the relay on THIS VPS (they stay offline until START.bat runs on the new VPS)' -ForegroundColor Yellow
        Write-Host '  and packs their settings into a move kit for the new VPS.' -ForegroundColor Yellow
        $answer = Read-Host '  Type Y and press Enter to go on (anything else stops)'
        if ([string]$answer -notmatch '^\s*[yY]') { Stop-Here 'Stopped: nothing was changed.' }
    }

    Write-Step 'Stopping the bots and the relay here'
    $stopped = @(Stop-OurProcesses -WithRelay -Disable)
    Write-StopReport -Stopped $stopped
    Write-PortNote

    Write-Step 'Checking the saved settings'
    if (Test-Path -LiteralPath $DbFile) {
        if (-not (Test-JsonFile $DbFile)) {
            Stop-Here 'data\db.json is damaged, so nothing was packed. The bots are stopped here: put the newest data\db.backup-*.json back as data\db.json, then run this again.'
        }
        Write-Ok 'data\db.json is fine'
    } else {
        Write-Warn 'There is no data\db.json, so the kit only has .env and whatever else is in data\.'
    }

    Write-Step 'Packing the move kit'
    $kit = New-MoveKit
    Write-Ok $kit.FullName
    Write-Info ('{0:N1} MB: .env and the data folder (everything the bots saved). It holds the bot tokens, so don''t share it or upload it anywhere public.' -f ($kit.Length / 1MB))
    $note = @(
        "The Da Trenches bots were moved out of this folder on $((Get-Date).ToUniversalTime().ToString('yyyy-MM-dd HH:mm')) UTC.",
        "MOVE-TO-NEW-VPS.bat packed their settings into $($kit.FullName).",
        '',
        'START.bat does not start them here any more, so they never run on two VPSes at once (every command would be',
        "answered twice). The tasks $BotTask and $RelayTask are turned off on this VPS.",
        '',
        'To run them on this VPS again: stop them on the other VPS first (STOP.bat there), then delete this file and',
        'run START.bat here.'
    ) -join "`r`n"
    [IO.File]::WriteAllText($MovedOutFile, $note + "`r`n")
    Write-Ok 'START.bat will not start the bots in this folder any more (MOVED-OUT.txt), so they never run on two VPSes at once.'

    Write-Step 'Next, on the new VPS'
    Write-Info '1. Copy the move kit to the new VPS (copy and paste through Remote Desktop works).'
    Write-Info '2. Download the bots there: github.com/relievlng/DaTrenches, Code > Download ZIP. Unzip it where the bots should stay, e.g. C:\DaTrenches.'
    Write-Info '3. Put the move kit in that folder (or leave it on the desktop or in Downloads) and double-click START.bat.'
    Write-Info '4. Once the bots are online there, delete the move kit on both VPSes.'
    Write-Info 'The FiveM server follows the relay to the new VPS by itself (datrenches_bridge 3.6.1 or newer).'
}

# ---- main -----------------------------------------------------------------------------------------------------------
if ($MyInvocation.InvocationName -eq '.') { return } # dot-sourced by the tests: only define the functions

$exitCode = 0
try {
    try { $Host.UI.RawUI.WindowTitle = "Da Trenches bots - $Action" } catch { }
    if (-not (Test-Admin)) {
        if ($Elevated) { Stop-Here 'Windows did not give this window admin rights. Right-click the .bat file and pick "Run as administrator".' }
        Write-Host 'Asking Windows for admin rights (the bots run as Windows tasks)...'
        try { Start-Elevated } catch {
            Stop-Here 'The bots need admin rights to set up and control their Windows tasks. Run the .bat file again and press Yes, or right-click it and pick "Run as administrator".'
        }
        Write-Host 'It goes on in the new window.'
        exit 0
    }
    $title = @{ Start = 'START'; Stop = 'STOP'; MoveOut = 'MOVE TO A NEW VPS'; Payment = 'PAYMENT MODE' }
    Write-Host ''
    Write-Host "  Da Trenches bots - $($title[$Action])" -ForegroundColor Magenta
    Write-Host "  Folder: $Root"
    switch ($Action) {
        'Start' { Invoke-Start }
        'Stop' { Invoke-Stop }
        'MoveOut' { Invoke-MoveOut }
        'Payment' { Invoke-Payment }
    }
} catch {
    $exitCode = 1
    $problem = $_.Exception
    while ($problem.InnerException -and -not ($problem -is [System.ApplicationException])) { $problem = $problem.InnerException }
    Write-Host ''
    if ($problem -is [System.ApplicationException]) {
        Write-Host "   XX  $($problem.Message)" -ForegroundColor Red
    } else {
        Write-Host "   XX  Something went wrong: $($_.Exception.Message)" -ForegroundColor Red
        Write-Host $_.InvocationInfo.PositionMessage -ForegroundColor DarkGray
    }
}
if (-not $NoPause) {
    Write-Host ''
    $null = Read-Host 'Press Enter to close this window'
    $exitCode = 0 # the window showed what happened; the .bat only pauses again for a code that isn't 0
}
exit $exitCode
