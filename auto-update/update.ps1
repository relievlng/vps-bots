<#
  Keeps the repos listed in repos.ps1 in sync with GitHub.

  The "GitHub Auto-Update" scheduled task runs this with -Loop: it stays running and checks
  every 10 seconds, so a push reaches the server in about 10-15 seconds. The task starts it
  at boot and starts it again within a minute if it ever stops (see install.ps1).

  One-off check by hand, logging every check:
      powershell -ExecutionPolicy Bypass -File C:\auto-update\update.ps1 -Chatty

  For each repo: fetch from GitHub, and if the branch has new commits, fast-forward the folder
  to them and run the repo's AfterUpdate (restart, install deps, ...). It never throws away
  local work: if the server copy has its own commits, or local edits that clash with the
  incoming ones, the repo is skipped and the reason goes in update.log.

  repos.ps1 is re-read on every check, so edits to it apply right away. Saving this file makes
  the watcher exit, and the task starts the new version within a minute (run install.ps1 to
  restart it straight away).
#>
param(
    [string]$Config = (Join-Path $PSScriptRoot "repos.ps1"),
    [switch]$Chatty,               # also log "up to date" checks
    [switch]$Loop,                 # keep running, checking every -IntervalSeconds
    [int]$IntervalSeconds = 10
)

$ErrorActionPreference = "Stop"
$logFile  = Join-Path $PSScriptRoot "update.log"
$stateDir = Join-Path $PSScriptRoot ".state"

# Never let git stop and wait for a login prompt in an unattended run.
$env:GIT_TERMINAL_PROMPT = "0"
$env:GCM_INTERACTIVE     = "never"

function Write-Log([string]$Message) {
    $line = "{0}  {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message
    Add-Content -Path $logFile -Value $line -Encoding UTF8
    Write-Host $line
}

# The same problem (GitHub unreachable, local edits in the way, ...) would otherwise be
# logged on every check; log it once, and again only when it changes or clears.
function Write-Problem([string]$Repo, [string]$Message) {
    New-Item -ItemType Directory -Force $stateDir | Out-Null
    $file = Join-Path $stateDir "$Repo.problem"
    if ((Test-Path -LiteralPath $file) -and ((Get-Content -LiteralPath $file -Raw) -eq $Message)) { return }
    Set-Content -LiteralPath $file -Value $Message -NoNewline -Encoding UTF8
    Write-Log "[$Repo] $Message"
}
function Clear-Problem([string]$Repo) {
    $file = Join-Path $stateDir "$Repo.problem"
    if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file; Write-Log "[$Repo] back to normal" }
}

function Find-Git {
    $cmd = Get-Command git.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    foreach ($p in "$env:ProgramFiles\Git\cmd\git.exe", "${env:ProgramFiles(x86)}\Git\cmd\git.exe") {
        if (Test-Path $p) { return $p }
    }
    # GitHub Desktop bundles git in a folder named after its version (app-3.7.2), which
    # changes every time Desktop updates, so pick the newest one.
    $desktop = Get-ChildItem "$env:LOCALAPPDATA\GitHubDesktop" -Directory -Filter "app-*" -ErrorAction SilentlyContinue |
        Sort-Object { try { [version]($_.Name -replace '^app-', '') } catch { [version]"0.0" } } -Descending
    foreach ($d in $desktop) {
        $p = Join-Path $d.FullName "resources\app\git\cmd\git.exe"
        if (Test-Path $p) { return $p }
    }
    throw "git.exe not found. Install Git for Windows (https://git-scm.com) or GitHub Desktop."
}

function Invoke-Git([string]$Repo, [string[]]$GitArgs) {
    if ($Repo) { $GitArgs = @("-C", $Repo) + $GitArgs }
    # git prints progress on stderr; with "Stop" Windows PowerShell would treat that as a failure.
    $ErrorActionPreference = "Continue"
    $out = & $script:git @GitArgs 2>&1 | ForEach-Object { "$_" }
    [pscustomobject]@{ Code = $LASTEXITCODE; Out = (($out -join "`n").Trim()) }
}

function Invoke-AfterUpdate($Repo, [string[]]$ChangedFiles) {
    if (-not $Repo.AfterUpdate) { return }
    Write-Log "[$($Repo.Name)] running AfterUpdate"
    Push-Location -LiteralPath $Repo.Path   # -LiteralPath: FiveM folders like [mimi] have brackets
    try {
        $ErrorActionPreference = "Continue"
        & $Repo.AfterUpdate $ChangedFiles *>&1 | ForEach-Object { Write-Log "[$($Repo.Name)]   $_" }
    } finally { Pop-Location }
}

function Update-Repo($r) {
    $name   = $r.Name
    $path   = $r.Path
    $branch = if ($r.Branch) { $r.Branch } else { "main" }
    try {
        # First run for a repo that isn't on the server yet: clone it.
        if (-not (Test-Path -LiteralPath (Join-Path $path ".git"))) {
            if (-not $r.Url) { Write-Problem $name "$path is not a git repo and no Url is set"; return }
            if ((Test-Path -LiteralPath $path) -and (Get-ChildItem -LiteralPath $path -Force | Select-Object -First 1)) {
                Write-Problem $name "$path already has files in it but isn't a git repo; not cloning over it"; return
            }
            $res = Invoke-Git $null @("ls-remote", "--heads", $r.Url, $branch)
            if ($res.Code -ne 0) { Write-Problem $name "can't reach $($r.Url): $($res.Out)"; return }
            if (-not $res.Out) { Write-Problem $name "nothing on branch '$branch' on GitHub yet; will clone it once you push"; return }
            $res = Invoke-Git $null @("clone", "--quiet", "--branch", $branch, $r.Url, $path)
            if ($res.Code -ne 0) { Write-Problem $name "clone of $($r.Url) failed: $($res.Out)"; return }
            Clear-Problem $name
            Write-Log "[$name] cloned $($r.Url) ($branch) into $path"
            $files = @((Invoke-Git $path @("ls-files")).Out -split "`n" | Where-Object { $_ })
            Invoke-AfterUpdate $r $files
            return
        }

        $current = (Invoke-Git $path @("symbolic-ref", "--short", "HEAD")).Out
        if ($current -ne $branch) { Write-Problem $name "is on branch '$current', expected '$branch'"; return }

        $res = Invoke-Git $path @("fetch", "--quiet", "origin", $branch)
        if ($res.Code -ne 0) { Write-Problem $name "can't fetch from GitHub: $($res.Out)"; return }

        $old = (Invoke-Git $path @("rev-parse", "HEAD")).Out
        $new = (Invoke-Git $path @("rev-parse", "origin/$branch")).Out
        if ($old -eq $new) {
            Clear-Problem $name
            if ($Chatty) { Write-Log "[$name] up to date ($($old.Substring(0,7)))" }
            return
        }

        # The server is ahead of GitHub (commits made here and not pushed yet): GitHub has nothing new,
        # so there's nothing to install or restart. Without this, the merge below is a no-op that still
        # "succeeds", and AfterUpdate restarted the bot on every check until the commits were pushed.
        if ((Invoke-Git $path @("merge-base", "--is-ancestor", $new, $old)).Code -eq 0) {
            $ahead = (Invoke-Git $path @("rev-list", "--count", "$new..$old")).Out
            Write-Problem $name "has $ahead commit(s) on the server that aren't on GitHub yet: push them. Nothing was restarted."
            return
        }

        $res = Invoke-Git $path @("merge", "--ff-only", "--quiet", "origin/$branch")
        if ($res.Code -ne 0) {
            Write-Problem $name "can't update: the server copy has its own commits or edits that clash with GitHub. Git said: $($res.Out)"
            return
        }
        Clear-Problem $name
        # Only run AfterUpdate when the folder really moved to new commits
        if ((Invoke-Git $path @("rev-parse", "HEAD")).Out -eq $old) { return }

        $files   = @((Invoke-Git $path @("diff", "--name-only", $old, $new)).Out -split "`n" | Where-Object { $_ })
        $commits = (Invoke-Git $path @("log", "--format=%h %s (%an)", "$old..$new")).Out -replace '(?m)^', '    '
        Write-Log "[$name] updated $($old.Substring(0,7)) -> $($new.Substring(0,7)), $($files.Count) file(s) changed`n$commits"
        Invoke-AfterUpdate $r $files
    } catch {
        Write-Problem $name "error: $($_.Exception.Message)"
    }
}

# One check of every repo. Only one check runs at a time, whether from the watcher or by hand
# (keep-bot.ps1 takes the same lock while it restarts the bot).
function Invoke-Check {
    $mutex = New-Object System.Threading.Mutex($false, "Global\GitHubAutoUpdate")
    try { if (-not $mutex.WaitOne(15000)) { $mutex.Dispose(); return } } catch [System.Threading.AbandonedMutexException] { }
    try {
        if ((Test-Path $logFile) -and (Get-Item $logFile).Length -gt 1MB) { Move-Item $logFile "$logFile.old" -Force }
        if (-not $script:git -or -not (Test-Path -LiteralPath $script:git)) { $script:git = Find-Git }
        try {
            $script:repos = @(& $Config)
            Clear-Problem "config"
        } catch {
            Write-Problem "config" "can't read $Config (keeping the last good list): $($_.Exception.Message)"
        }
        foreach ($r in $script:repos) { Update-Repo $r }
    } finally {
        $mutex.ReleaseMutex(); $mutex.Dispose()
    }
}

if (-not $Loop) {
    try { Invoke-Check } catch { Write-Log "check failed: $($_.Exception.Message)"; exit 1 }
    exit 0
}

# ---- Watcher mode ----
# Only one watcher. Wait a bit in case the previous one is still finishing up.
$watcherMutex = New-Object System.Threading.Mutex($false, "Global\GitHubAutoUpdateWatcher")
try { if (-not $watcherMutex.WaitOne(30000)) { exit 0 } } catch [System.Threading.AbandonedMutexException] { }

# Stopping the scheduled task only ends the console host it started, not this process,
# so keep an eye on that parent and stop with it.
$parentId    = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId
$parent      = Get-Process -Id $parentId -ErrorAction SilentlyContinue
$scriptStamp = (Get-Item -LiteralPath $PSCommandPath).LastWriteTimeUtc

Write-Log "watcher started: checking every $IntervalSeconds s (pid $PID)"
while ($true) {
    if ($parent -and $parent.HasExited) { Write-Log "watcher stopped (scheduled task was stopped)"; break }
    if ((Get-Item -LiteralPath $PSCommandPath).LastWriteTimeUtc -ne $scriptStamp) {
        Write-Log "watcher restarting to load the new update.ps1"; break
    }
    $started = Get-Date
    try { Invoke-Check; Clear-Problem "watcher" }
    catch { Write-Problem "watcher" "check failed: $($_.Exception.Message)" }
    $wait = $IntervalSeconds * 1000 - ((Get-Date) - $started).TotalMilliseconds
    if ($wait -gt 0) { Start-Sleep -Milliseconds ([int]$wait) }
}
$watcherMutex.ReleaseMutex()
