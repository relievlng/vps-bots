# Updates one bot folder from GitHub: fetch, fast-forward (or with -Force reset to GitHub's branch), then run the
# bot's after-update steps. Holds the same lock as C:\auto-update\update.ps1 so the two never update at once.
# The last line of output is "@@RESULT@@{json}" for the agent. Keep this file plain ASCII.
param(
    [Parameter(Mandatory)][string]$Path,
    [string]$Branch = 'main',
    [string]$WorkDir,
    [string]$AfterUpdateB64,
    [switch]$Force,
    [string]$Git = 'git'
)
$ErrorActionPreference = 'Stop'
if (-not $WorkDir) { $WorkDir = $Path }

function Invoke-Git {
    $ErrorActionPreference = 'Continue'   # git writes progress on stderr
    $out = & $Git -C $Path @args 2>&1 | ForEach-Object { "$_" }
    [pscustomobject]@{ Code = $LASTEXITCODE; Out = (($out -join "`n").Trim()) }
}
function Write-Result($obj) { Write-Output ('@@RESULT@@' + ($obj | ConvertTo-Json -Compress -Depth 4)) }

$mutex = $null; $owned = $false
try {
    $mutex = New-Object System.Threading.Mutex($false, 'Global\GitHubAutoUpdate')
    try { $owned = $mutex.WaitOne(120000) } catch [System.Threading.AbandonedMutexException] { $owned = $true }
    if (-not $owned) { throw 'GitHub Auto-Update has been busy for 2 minutes; try again in a moment.' }
} catch [System.UnauthorizedAccessException] {
    Write-Output 'Note: could not take the GitHub Auto-Update lock (it belongs to another Windows user); continuing.'
    $mutex = $null
}

try {
    $current = (Invoke-Git symbolic-ref --short -q HEAD).Out
    if ($current -ne $Branch) { throw "the folder is on branch '$current', but the panel follows '$Branch'" }

    Write-Output "Fetching origin/$Branch ..."
    $r = Invoke-Git fetch origin $Branch
    if ($r.Code) { throw "git fetch failed: $($r.Out)" }

    $old = (Invoke-Git rev-parse HEAD).Out
    $new = (Invoke-Git rev-parse "origin/$Branch").Out
    if ($old -eq $new) {
        Write-Output "Already up to date ($($old.Substring(0, 7)))."
        Write-Result @{ updated = $false; from = $old; to = $new; files = @() }
        return
    }

    $incoming = (Invoke-Git log '--format=  %h %s (%an)' "$old..$new").Out
    Write-Output "New commits:"
    Write-Output $incoming

    if ($Force) {
        Write-Output "Resetting to origin/$Branch (local edits to tracked files are discarded) ..."
        $r = Invoke-Git reset --hard "origin/$Branch"
    } else {
        $r = Invoke-Git merge --ff-only "origin/$Branch"
    }
    if ($r.Code) {
        throw "can't fast-forward: the server copy has its own commits or edits that clash with GitHub. Use 'Force update' to replace them with GitHub's version. Git said: $($r.Out)"
    }

    $files = @((Invoke-Git diff --name-only $old $new).Out -split "`n" | Where-Object { $_ })
    Write-Output ("Updated {0} -> {1}, {2} file(s) changed." -f $old.Substring(0, 7), $new.Substring(0, 7), $files.Count)

    if ($AfterUpdateB64) {
        $code = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($AfterUpdateB64))
        Write-Output "Running after-update steps ..."
        Push-Location -LiteralPath $WorkDir
        try {
            $ChangedFiles = $files
            $ErrorActionPreference = 'Continue'
            & ([scriptblock]::Create($code)) 2>&1 | ForEach-Object { Write-Output "  $_" }
        } finally { Pop-Location }
    }
    Write-Result @{ updated = $true; from = $old; to = $new; files = $files }
} finally {
    if ($mutex) { if ($owned) { $mutex.ReleaseMutex() }; $mutex.Dispose() }
}
