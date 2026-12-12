# deploy\vpsbots.ps1 - keeps every bot's code in this repo (GitHub relievlng/vps-bots) and redeploys it.
# The bots keep running from their own folders (deploy\bots.json says which). This repo is a copy of their code:
#   -Action Status    per part: files changed on the VPS since the last save, and changes on GitHub not here yet.
#                     With -Json it prints one JSON object (the VPS Manager's Deploy page reads it).
#   -Action Save      copies the live code into the repo, checks it for secrets, commits and pushes to GitHub. If GitHub
#                     has newer commits, they're merged on GitHub's side only: the live folders are never touched.
#   -Action Redeploy  Save first, then brings GitHub's newest code into the live folders and installs packages where
#                     package.json / requirements.txt changed. The VPS Manager restarts the bots afterwards.
#   -Action Kit       packs what never goes to GitHub (settings, data, tunnel credentials, a database dump, the
#                     scheduled tasks) into a zip for a move to a new VPS. The VPS Manager runs it after it has stopped
#                     the bots.
#   -Action Bundle    writes the repo's code as one git bundle file (-Out), which a new VPS clones from.
# Secrets (.env files, data folders, keys) are never copied into the repo, and every save is checked for known secret
# values and token-shaped text before it's committed. The last output line is "@@RESULT@@{json}" for the panel.
# Keep this file plain ASCII: Windows PowerShell 5.1 reads it in the ANSI code page.
[CmdletBinding()]
param(
    [ValidateSet('Status', 'Save', 'Redeploy', 'Kit', 'Bundle')]
    [string]$Action = 'Status',
    [string[]]$Only,          # part ids (default: all)
    [switch]$Json,            # Status: print JSON only
    [switch]$Fetch,           # Status: ask GitHub what's new first
    [switch]$DryRun,          # Save / Redeploy: say what would happen, change nothing
    [switch]$NoPush,          # Save: commit here only
    [string]$Message,         # Save: commit message
    [string]$By,              # who asked (shown in the commit message)
    [string]$Trailer,         # Save: a last line for the commit message (e.g. Co-Authored-By)
    [string]$Manifest,        # default: deploy\bots.json next to this script
    [string]$KitOut,          # Kit: where the zip goes
    [string]$PanelDb,         # Kit: a consistent copy of the VPS Manager's database to put in the kit
    [string]$Out,             # Bundle: where the bundle file goes
    [string]$ResultFile       # the result (or the error) goes there as JSON instead of a @@RESULT@@ line (the VPS Manager uses it)
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch { }

$Repo = (Resolve-Path -LiteralPath (Split-Path -Parent $PSScriptRoot)).ProviderPath.TrimEnd('\')
if (-not $Manifest) { $Manifest = Join-Path $PSScriptRoot 'bots.json' }
$Config = [IO.File]::ReadAllText($Manifest) | ConvertFrom-Json
$Branch = if ($Config.branch) { [string]$Config.branch } else { 'main' }
$KeyDir = if ($env:VPS_BOTS_KEY_DIR) { $env:VPS_BOTS_KEY_DIR } else { Join-Path $env:ProgramData 'vps-bots' }   # a test copy points elsewhere
$KeyFile = Join-Path $KeyDir 'github-deploy-key'
$KnownHosts = Join-Path $KeyDir 'known_hosts'
$Python = 'C:\Python312\python.exe'

$Git = 'git'
foreach ($c in @((Join-Path $env:ProgramFiles 'Git\cmd\git.exe'), (Join-Path ${env:ProgramFiles(x86)} 'Git\cmd\git.exe'))) {
    if ($c -and (Test-Path -LiteralPath $c)) { $Git = $c; break }
}

# ---- output ---------------------------------------------------------------------------------------------------------
# Straight to stdout, never into PowerShell's pipeline: functions here return values, and Write-Output inside them
# would end up in those values instead of on the screen.
function Say([string]$Text) { if (-not $Json) { [Console]::Out.WriteLine($Text) } }
function Fail([string]$Text) { throw (New-Object System.ApplicationException $Text) }
function Write-Result($Object) {
    $text = $Object | ConvertTo-Json -Compress -Depth 6
    if ($ResultFile) { [IO.File]::WriteAllText($ResultFile, $text, (New-Object Text.UTF8Encoding $false)) } else { [Console]::Out.WriteLine('@@RESULT@@' + $text) }
}

# ---- git --------------------------------------------------------------------------------------------------------------
# The SSH deploy key (C:\ProgramData\vps-bots) lets the VPS Manager reach the private repo: it runs as a Windows task
# that can't use the GitHub sign-in saved in Windows. Without the key, git uses origin as it is (that saved sign-in).
function Set-GitSsh {
    if (-not (Test-Path -LiteralPath $KeyFile)) { return $false }
    $ssh = Join-Path (Split-Path -Parent (Split-Path -Parent $Git)) 'usr\bin\ssh.exe'
    if (-not (Test-Path -LiteralPath $ssh)) { $ssh = 'ssh' }
    $q = { param($p) '"' + ($p -replace '\\', '/') + '"' }
    $env:GIT_SSH_COMMAND = (& $q $ssh) + ' -i ' + (& $q $KeyFile) + ' -o IdentitiesOnly=yes -o BatchMode=yes' +
        ' -o StrictHostKeyChecking=yes -o UserKnownHostsFile=' + (& $q $KnownHosts)
    return $true
}
$UsingKey = Set-GitSsh

function Invoke-Git {
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'   # git writes progress and notes on stderr
    try {
        $out = & $Git -C $Repo -c safe.directory=* -c core.autocrlf=false -c core.quotepath=off @args 2>&1 | ForEach-Object { "$_" }
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $old }
    return [pscustomobject]@{ Code = $code; Out = (($out -join "`n").Trim()) }
}

# stdout only, split on NUL (for -z output)
function Get-GitZ([string]$Dir, [string[]]$GitArgs) {
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $raw = (& $Git -C $Dir -c safe.directory=* -c core.quotepath=off @GitArgs 2>$null) -join "`n"
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $old }
    if ($code -ne 0) { Fail "git $($GitArgs -join ' ') failed in $Dir (exit code $code)" }
    return @($raw -split [char]0 | Where-Object { $_ -ne '' })
}

# Files are stored byte for byte. Some bots carry their own .gitattributes (line-ending conversion), which would
# otherwise apply inside this repo too; .git\info\attributes outranks every .gitattributes in the tree.
function Set-RepoAttributes {
    $file = Join-Path $Repo '.git\info\attributes'
    $want = '* -text -eol -filter -ident -working-tree-encoding'
    $cur = if (Test-Path -LiteralPath $file) { [IO.File]::ReadAllText($file) } else { '' }
    if ($cur.Contains($want)) { return }
    $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $file)
    [IO.File]::WriteAllText($file, ($cur.TrimEnd() + "`n" + $want + "`n").TrimStart(), (New-Object Text.UTF8Encoding $false))
}

function Get-Rev([string]$Rev) {
    $r = Invoke-Git rev-parse --verify -q "$Rev^{commit}"
    if ($r.Code -eq 0 -and $r.Out) { return $r.Out.Split("`n")[0].Trim() }
    return $null
}

function Test-Ancestor([string]$A, [string]$B) { return ((Invoke-Git merge-base --is-ancestor $A $B).Code -eq 0) }

# Where to fetch from and push to: the SSH address when the deploy key is here, else origin as configured
function Get-Remote {
    $url = (Invoke-Git remote get-url origin).Out
    if ($UsingKey -and $url -match '^https://github\.com/([^/]+/[^/]+?)(\.git)?/?$') { return "git@github.com:$($Matches[1]).git" }
    return 'origin'
}

function Get-CommitInfo([string]$Rev) {
    if (-not $Rev) { return $null }
    $sep = [char]0x1f
    $r = Invoke-Git log -1 "--format=%H$sep%h$sep%s$sep%an$sep%ct" $Rev
    if ($r.Code -ne 0 -or -not $r.Out) { return $null }
    $f = $r.Out.Split($sep)
    return [ordered]@{ sha = $f[0]; short = $f[1]; subject = $f[2]; author = $f[3]; date = ([long]$f[4]) * 1000 }
}

function Invoke-Fetch {
    $remote = Get-Remote
    $r = Invoke-Git fetch -q $remote "+refs/heads/${Branch}:refs/remotes/origin/$Branch"
    if ($r.Code -ne 0) {
        if ($r.Out -match "couldn't find remote ref") { return [pscustomobject]@{ Ok = $true; Empty = $true; Error = $null } }
        $hint = ''
        if (-not $UsingKey -and $r.Out -match 'terminal prompts disabled|Authentication failed|could not read Username|not authorized|Repository not found') {
            $hint = ' The VPS Manager needs the GitHub deploy key (C:\ProgramData\vps-bots\github-deploy-key) to reach the private repo.'
        }
        $last = (@($r.Out.Split("`n") | Select-Object -Last 2) -join ' ')
        return [pscustomobject]@{ Ok = $false; Empty = $false; Error = ($last + $hint) }
    }
    return [pscustomobject]@{ Ok = $true; Empty = $false; Error = $null }
}

# ---- which files belong to a part -------------------------------------------------------------------------------------
$SkipDirs = @('.git', 'node_modules', '__pycache__', '.vs', '.venv', 'venv', '.idea', '.pytest_cache', '.mypy_cache')
$SkipFiles = @('*.log', '*.pyc', '*.pem', '*.key', '*.pfx', '*.p12', 'id_rsa*', 'id_ed25519*', 'Thumbs.db', 'desktop.ini', '.DS_Store')

function Test-SecretName([string]$Name) {
    if ($Name -eq '.env') { return $true }
    if ($Name -like '.env.*' -and $Name -notmatch '\.(example|sample|template)$') { return $true }
    if ($Name -like '*.env') { return $true }
    return $false
}

function Test-Skip([string]$Rel, $Patterns) {
    $segs = $Rel.Split('/')
    $name = $segs[$segs.Count - 1]
    if ($segs.Count -gt 1) {
        foreach ($d in $segs[0..($segs.Count - 2)]) {
            if ($SkipDirs -contains $d) { return $true }
            foreach ($p in @($Patterns)) { if ($p -and $p.EndsWith('/') -and $d -like $p.TrimEnd('/')) { return $true } }
        }
    }
    if (Test-SecretName $name) { return $true }
    foreach ($p in $SkipFiles) { if ($name -like $p) { return $true } }
    foreach ($p in @($Patterns)) {
        if (-not $p -or $p.EndsWith('/')) { continue }
        if ($p.Contains('/')) { if ($Rel -like $p) { return $true } } elseif ($name -like $p) { return $true }
    }
    return $false
}

# every file under a folder, not going into skipped folders (node_modules is big) or junctions
function Get-AllFiles([string]$Root, $Patterns) {
    $skip = @($SkipDirs) + @(@($Patterns) | Where-Object { $_ -and $_.EndsWith('/') } | ForEach-Object { $_.TrimEnd('/') })
    $result = New-Object System.Collections.Generic.List[string]
    $stack = New-Object System.Collections.Stack
    $stack.Push('')
    while ($stack.Count -gt 0) {
        $rel = [string]$stack.Pop()
        $dir = if ($rel) { Join-Path $Root $rel } else { $Root }
        foreach ($f in [IO.Directory]::GetFiles($dir)) {
            $n = [IO.Path]::GetFileName($f)
            $result.Add($(if ($rel) { ($rel + '/' + $n) } else { $n }))
        }
        foreach ($d in [IO.Directory]::GetDirectories($dir)) {
            $n = [IO.Path]::GetFileName($d)
            $isSkipped = $false
            foreach ($s in $skip) { if ($n -like $s) { $isSkipped = $true; break } }
            if ($isSkipped) { continue }
            if (([IO.File]::GetAttributes($d) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
            $stack.Push($(if ($rel) { ($rel + '/' + $n) } else { $n }))
        }
    }
    return $result
}

# rel path (with /) -> full path, for the files of a part that belong in git. $null when the live folder is missing.
function Get-LiveFiles($Part) {
    $root = [string]$Part.path
    if (-not (Test-Path -LiteralPath $root -PathType Container)) { return $null }
    $names = New-Object System.Collections.Generic.List[string]
    $mode = [string]$Part.select
    if ($mode -eq 'git' -and -not (Test-Path -LiteralPath (Join-Path $root '.git'))) { $mode = 'all' }
    if ($mode -eq 'git') {
        foreach ($f in (Get-GitZ $root @('ls-files', '-z', '--cached', '--others', '--exclude-standard'))) { $names.Add($f) }
    } elseif ($mode -eq 'only') {
        foreach ($pat in @($Part.include)) {
            foreach ($item in @(Get-ChildItem -LiteralPath $root -Filter $pat -File -Force -ErrorAction SilentlyContinue)) { $names.Add($item.Name) }
        }
    } else {
        foreach ($f in (Get-AllFiles $root $Part.exclude)) { $names.Add($f) }
    }
    $out = @{}
    foreach ($n in $names) {
        $rel = $n.Replace('\', '/')
        if ($out.ContainsKey($rel) -or (Test-Skip $rel $Part.exclude)) { continue }
        $full = Join-Path $root ($rel.Replace('/', '\'))
        if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { continue }   # tracked but deleted on disk
        if ((Get-Item -LiteralPath $full -Force).Length -gt 25MB) { Say "   !! Left out $($Part.folder)/$rel (over 25 MB)"; continue }
        $out[$rel] = $full
    }
    return $out
}

# rel path -> blob sha of a part's files in a commit
function Get-RepoTree([string]$Rev, [string]$Folder) {
    $map = @{}
    if (-not $Rev) { return $map }
    foreach ($entry in (Get-GitZ $Repo @('ls-tree', '-r', '-z', '--full-tree', $Rev, '--', "$Folder/"))) {
        $tab = $entry.IndexOf("`t")
        if ($tab -lt 0) { continue }
        $meta = $entry.Substring(0, $tab).Split(' ')
        if ($meta[1] -ne 'blob') { continue }
        $map[$entry.Substring($tab + 1).Substring($Folder.Length + 1)] = $meta[2]
    }
    return $map
}

$Sha1 = [Security.Cryptography.SHA1]::Create()
function Get-BlobSha([string]$Path) {
    $bytes = [IO.File]::ReadAllBytes($Path)
    $head = [Text.Encoding]::ASCII.GetBytes("blob $($bytes.Length)" + [char]0)
    $all = New-Object byte[] ($head.Length + $bytes.Length)
    [Array]::Copy($head, 0, $all, 0, $head.Length)
    [Array]::Copy($bytes, 0, $all, $head.Length, $bytes.Length)
    return ([BitConverter]::ToString($Sha1.ComputeHash($all)) -replace '-', '').ToLowerInvariant()
}

function Get-Parts {
    $all = @($Config.parts)
    if (-not $Only) { return $all }
    $picked = @($all | Where-Object { $Only -contains $_.id })
    foreach ($o in $Only) { if (-not ($all | Where-Object { $_.id -eq $o })) { Fail "deploy\bots.json has no part '$o'" } }
    return $picked
}

# What changed on the VPS since a commit, for one part
function Get-PartChanges($Part, [string]$Rev) {
    $live = Get-LiveFiles $Part
    $tree = Get-RepoTree $Rev ([string]$Part.folder)
    $added = New-Object System.Collections.Generic.List[string]
    $modified = New-Object System.Collections.Generic.List[string]
    $deleted = New-Object System.Collections.Generic.List[string]
    if ($null -ne $live) {
        foreach ($rel in @($live.Keys | Sort-Object)) {
            if (-not $tree.ContainsKey($rel)) { $added.Add($rel) }
            elseif ((Get-BlobSha $live[$rel]) -ne $tree[$rel]) { $modified.Add($rel) }
        }
        foreach ($rel in @($tree.Keys | Sort-Object)) { if (-not $live.ContainsKey($rel)) { $deleted.Add($rel) } }
    }
    return [pscustomobject]@{
        Part = $Part; Missing = ($null -eq $live); Live = $live; Tree = $tree
        Added = $added; Modified = $modified; Deleted = $deleted
        Count = $added.Count + $modified.Count + $deleted.Count
    }
}

# ---- secret check -------------------------------------------------------------------------------------------------
# Known secrets: the values of TOKEN / SECRET / PASSWORD / KEY / WEBHOOK settings in every bot's settings files and the
# tunnels' credentials. Their values are only compared here, never printed. Plus text shaped like a token or a key.
function Get-KnownSecrets {
    $files = New-Object System.Collections.Generic.List[string]
    foreach ($p in @($Config.parts)) {
        foreach ($s in @($p.kit.secrets)) { if ($s) { $files.Add((Join-Path $p.path $s)) } }
        foreach ($d in @($p.kit.data)) {
            if (-not $d) { continue }
            $dir = Join-Path $p.path $d
            if (Test-Path -LiteralPath $dir -PathType Container) {
                foreach ($e in @(Get-ChildItem -LiteralPath $dir -Filter '*.env' -File -Force -ErrorAction SilentlyContinue)) { $files.Add($e.FullName) }
            }
        }
    }
    $list = New-Object System.Collections.Generic.List[object]
    foreach ($f in $files) {
        if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { continue }
        foreach ($line in [IO.File]::ReadAllLines($f)) {
            if ($line -notmatch '^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$') { continue }
            $key = $Matches[1]; $val = $Matches[2]
            if ($val.Length -ge 2 -and (($val.StartsWith('"') -and $val.EndsWith('"')) -or ($val.StartsWith("'") -and $val.EndsWith("'")))) { $val = $val.Substring(1, $val.Length - 2) }
            if ($val.Length -lt 12 -or $val -match '^\d+$') { continue }
            if ($key -notmatch '(?i)(TOKEN|SECRET|PASSWORD|PASS$|PWD|API_?KEY|_KEY$|^KEY$|WEBHOOK|PRIVATE|CREDENTIAL|DSN|SALT|SIGNING)') { continue }
            if ($key -match '(?i)WEBHOOK' -and $val -notmatch '^https?://') { continue }     # e.g. WEBHOOKS_ENV_PATH
            if ($val -match '^https?://' -and $key -notmatch '(?i)WEBHOOK') { continue }
            if ($val -match '^([A-Za-z]:[\\/]|[/.])') { continue }                             # a file path
            if ($val -match '^\.?([A-Za-z0-9-]{1,63}\.)+[A-Za-z]{2,24}$') { continue }         # a domain name
            if ($val -match '(?i)^(change[-_ ]?me|your[-_ ]|xxx|placeholder|example|<)') { continue }
            $list.Add([pscustomobject]@{ Value = $val; Key = $key; File = [IO.Path]::GetFileName($f) })
        }
    }
    foreach ($m in @($Config.move.folders)) {
        if (-not (Test-Path -LiteralPath $m.path -PathType Container)) { continue }
        foreach ($j in @(Get-ChildItem -LiteralPath $m.path -Filter '*.json' -File -Force -ErrorAction SilentlyContinue)) {
            try { $o = [IO.File]::ReadAllText($j.FullName) | ConvertFrom-Json } catch { continue }
            if ($o.TunnelSecret -and ([string]$o.TunnelSecret).Length -ge 12) { $list.Add([pscustomobject]@{ Value = [string]$o.TunnelSecret; Key = 'TunnelSecret'; File = $j.Name }) }
        }
    }
    return $list
}

$SecretShapes = @(
    @{ Name = 'a Discord bot token'; Re = '[MNO][A-Za-z\d_-]{23,27}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,40}' },
    @{ Name = 'a Discord webhook address with its token'; Re = 'discord(?:app)?\.com/api/webhooks/\d{15,22}/[A-Za-z0-9_-]{40,}' },
    @{ Name = 'a GitHub token'; Re = '(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})' },
    @{ Name = 'a private key'; Re = '-----BEGIN [A-Z ]*PRIVATE KEY-----' },
    @{ Name = 'a Stripe live key'; Re = '(?:sk|rk)_live_[A-Za-z0-9]{20,}' },
    @{ Name = 'a Cloudflare tunnel secret'; Re = '"TunnelSecret"\s*:\s*"[A-Za-z0-9+/=]{30,}"' }
)

# Returns the problems found in these files (part folder + rel -> full path). Never includes the matched text.
function Find-Secrets($Files) {
    $known = Get-KnownSecrets
    $allowed = @($Config.secretScanIgnore)
    $problems = New-Object System.Collections.Generic.List[string]
    foreach ($label in @($Files.Keys | Sort-Object)) {
        $full = $Files[$label]
        $info = Get-Item -LiteralPath $full -Force
        if ($info.Length -gt 5MB) { continue }
        $bytes = [IO.File]::ReadAllBytes($full)
        $probe = [Math]::Min($bytes.Length, 8000)
        $binary = $false
        for ($i = 0; $i -lt $probe; $i++) { if ($bytes[$i] -eq 0) { $binary = $true; break } }
        if ($binary) { continue }
        $text = [Text.Encoding]::UTF8.GetString($bytes)
        foreach ($k in $known) {
            if ($text.IndexOf($k.Value, [StringComparison]::Ordinal) -ge 0) { $problems.Add("${label}: has the value of $($k.Key) from $($k.File)") }
        }
        $ignored = $false
        foreach ($a in $allowed) { if ($a -and $label -like $a) { $ignored = $true } }
        if ($ignored) { continue }
        foreach ($s in $SecretShapes) {
            if ([regex]::IsMatch($text, $s.Re)) { $problems.Add("${label}: has text that looks like $($s.Name)") }
        }
    }
    return $problems
}

# ---- lock: one save / redeploy / kit at a time (Administrator and the VPS Manager share it) ---------------------------
$LockStream = $null
function Lock-Repo {
    $file = Join-Path $Repo '.git\vpsbots.lock'
    for ($i = 0; $i -lt 120; $i++) {
        try {
            $script:LockStream = [IO.File]::Open($file, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
            return
        } catch { Start-Sleep -Seconds 1 }
    }
    Fail 'Another save or redeploy has been running for 2 minutes. Try again when it has finished.'
}
function Unlock-Repo { if ($script:LockStream) { $script:LockStream.Dispose(); $script:LockStream = $null } }

# The bot folders in the repo only ever hold what this script put there: clear anything a crashed run left behind
# (only in those folders: README.md and deploy\ are edited by hand)
function Reset-WorkTree {
    $head = Get-Rev HEAD
    foreach ($p in @($Config.parts)) {
        $folder = "$($p.folder)/"
        $st = Invoke-Git status --porcelain --ignored -- $folder
        if ($st.Code -ne 0) { Fail "git status failed: $($st.Out)" }
        if (-not $st.Out) { continue }
        Say "Clearing files a previous run left half-done in $folder ..."
        $null = Invoke-Git reset -q -- $folder
        if ($head -and (Invoke-Git ls-tree -d $head -- $p.folder).Out) { $null = Invoke-Git checkout -q $head -- $folder }
        $null = Invoke-Git clean -q -fdx -- $folder
    }
}

function Write-CommitMessage([string]$Text) {
    $file = Join-Path $Repo '.git\VPSBOTS_MSG'
    [IO.File]::WriteAllText($file, $Text, (New-Object Text.UTF8Encoding $false))
    return $file
}

# ---- save ---------------------------------------------------------------------------------------------------------
# Copies the live code into the repo and commits it. Returns what changed. Never touches the live folders.
function Save-Live($Parts) {
    $head = Get-Rev HEAD
    $changes = @()
    foreach ($p in $Parts) {
        $c = Get-PartChanges $p $head
        if ($c.Missing) { Say "   !! $($p.name): $($p.path) isn't on this VPS, so it's left as it is in the repo."; continue }
        $changes += $c
        if ($c.Count) { Say ("   {0}: {1} changed, {2} new, {3} deleted" -f $p.name, $c.Modified.Count, $c.Added.Count, $c.Deleted.Count) }
    }
    $changed = @($changes | Where-Object { $_.Count -gt 0 })
    if (-not $changed.Count) { Say 'Nothing changed on the VPS since the last save.'; return [pscustomobject]@{ Committed = $false; Files = 0; Parts = @() } }
    $total = 0; foreach ($c in $changed) { $total += $c.Count }

    # check the new and changed files for secrets before anything is written
    $toCheck = @{}
    foreach ($c in $changed) { foreach ($rel in @($c.Added) + @($c.Modified)) { $toCheck["$($c.Part.folder)/$rel"] = $c.Live[$rel] } }
    $problems = @(Find-Secrets $toCheck)
    if ($problems.Count) {
        foreach ($pr in $problems) { Say "   !! $pr" }
        Fail ("Not saved: {0} file(s) have secrets in them (listed above). Move the secret into the bot's .env file, or add the file to the part's ""exclude"" in deploy\bots.json." -f @($problems | ForEach-Object { $_.Split(':')[0] } | Sort-Object -Unique).Count)
    }
    if ($DryRun) { Say "Dry run: $total file(s) would be saved."; return [pscustomobject]@{ Committed = $false; Files = $total; Parts = @($changed | ForEach-Object { $_.Part.id }) } }

    foreach ($c in $changed) {
        $folder = [string]$c.Part.folder
        foreach ($rel in @($c.Added) + @($c.Modified)) {
            $dst = Join-Path $Repo (($folder + '/' + $rel).Replace('/', '\'))
            $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst)
            [IO.File]::Copy($c.Live[$rel], $dst, $true)
        }
        foreach ($rel in $c.Deleted) {
            $dst = Join-Path $Repo (($folder + '/' + $rel).Replace('/', '\'))
            if (Test-Path -LiteralPath $dst) { Remove-Item -LiteralPath $dst -Force }
        }
        $a = Invoke-Git add -A -f -- "$folder/"
        if ($a.Code -ne 0) { Fail "git add failed: $($a.Out)" }
    }
    $names = ($changed | ForEach-Object { $_.Part.name }) -join ', '
    if ($Message) {
        $lines = @($Message)   # used as it is
    } else {
        $lines = @("Save from the VPS: $names ($total file$(if ($total -ne 1) { 's' }))", '')
        foreach ($c in $changed) {
            foreach ($rel in ($c.Modified | Select-Object -First 15)) { $lines += "  changed  $($c.Part.folder)/$rel" }
            foreach ($rel in ($c.Added | Select-Object -First 15)) { $lines += "  new      $($c.Part.folder)/$rel" }
            foreach ($rel in ($c.Deleted | Select-Object -First 15)) { $lines += "  deleted  $($c.Part.folder)/$rel" }
        }
        if ($By) { $lines += ''; $lines += "Saved by $By on $env:COMPUTERNAME." }
    }
    if ($Trailer) { $lines += ''; $lines += $Trailer }
    $r = Invoke-Git commit -q --no-verify -F (Write-CommitMessage ($lines -join "`n"))
    if ($r.Code -ne 0) { Fail "git commit failed: $($r.Out)" }
    $new = Get-CommitInfo HEAD
    Say "Saved $total file(s) as commit $($new.short)."
    return [pscustomobject]@{ Committed = $true; Files = $total; Parts = @($changed | ForEach-Object { $_.Part.id }) }
}

# Pushes HEAD to GitHub. When GitHub has commits HEAD doesn't, they're merged in a commit made on top of both and
# pushed, while HEAD stays where it is: HEAD always matches the live folders, and Redeploy brings the rest in.
function Push-ToGitHub {
    $f = Invoke-Fetch
    if (-not $f.Ok) { Fail "Couldn't reach GitHub: $($f.Error)" }
    $head = Get-Rev HEAD
    $origin = Get-Rev "refs/remotes/origin/$Branch"
    $remote = Get-Remote
    if (-not $head) { return 'empty' }
    if (-not $origin -or (Test-Ancestor $origin $head)) {
        if ($origin -eq $head) { return 'same' }
        $p = Invoke-Git push -q $remote "${head}:refs/heads/$Branch"
        if ($p.Code -ne 0) { Fail "git push failed: $($p.Out)" }
        $null = Invoke-Git update-ref "refs/remotes/origin/$Branch" $head
        Say "Pushed to GitHub ($($Config.repo), $Branch)."
        return 'pushed'
    }
    if (Test-Ancestor $head $origin) { return 'behind' }
    $mt = Invoke-Git merge-tree --write-tree --name-only --no-messages $head $origin
    $outLines = @($mt.Out.Split("`n") | Where-Object { $_ })
    if ($mt.Code -eq 0) {
        $tree = $outLines[0].Trim()
        $m = Invoke-Git commit-tree $tree -p $head -p $origin -m 'Merge GitHub changes with the save from the VPS'
        if ($m.Code -ne 0) { Fail "git commit-tree failed: $($m.Out)" }
        $merge = $m.Out.Trim()
        $p = Invoke-Git push -q $remote "${merge}:refs/heads/$Branch"
        if ($p.Code -ne 0) { Fail "git push failed: $($p.Out)" }
        $null = Invoke-Git update-ref "refs/remotes/origin/$Branch" $merge
        Say 'GitHub had newer commits too: merged them with this save on GitHub. Redeploy brings them to the VPS.'
        return 'merged'
    }
    if ($mt.Code -eq 1) {
        $side = 'vps-save-' + (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss')
        $null = Invoke-Git push -q $remote "${head}:refs/heads/$side"
        $files = @($outLines | Select-Object -Skip 1 | Select-Object -First 20)
        Fail ("GitHub and the VPS both changed the same files: {0}. The VPS's version is saved on GitHub as branch {1}; fix the files on GitHub (or delete the GitHub change), then save again." -f ($files -join ', '), $side)
    }
    Fail "git merge-tree failed: $($mt.Out)"
}

# ---- redeploy -------------------------------------------------------------------------------------------------------
function Get-Diff([string]$From, [string]$To) {
    $items = @(Get-GitZ $Repo @('diff', '--name-status', '-z', '--no-renames', $From, $To))
    $list = @()
    for ($i = 0; $i + 1 -lt $items.Count; $i += 2) { $list += [pscustomobject]@{ Status = $items[$i].Substring(0, 1); Path = $items[$i + 1] } }
    return $list
}

function Invoke-Native([string]$File, [string[]]$Arguments, [string]$Dir) {
    Push-Location -LiteralPath $Dir
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $File @Arguments 2>&1 | ForEach-Object { Say "      $_" }
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $old; Pop-Location }
    return $code
}

function Install-Deps($Part, [string[]]$Changed) {
    $done = @()
    $deps = $Part.deps
    if (-not $deps) { return $done }
    $root = [string]$Part.path
    $npmChanged = @($Changed | Where-Object { @($deps.npm) -contains $_ }).Count -gt 0
    $pipChanged = @($Changed | Where-Object { @($deps.pip) -contains $_ }).Count -gt 0
    if ($npmChanged) {
        $npm = Join-Path $env:ProgramFiles 'nodejs\npm.cmd'
        if (-not (Test-Path -LiteralPath $npm)) { $npm = 'npm.cmd' }
        $npmArgs = if ($Part.website) { @('install', '--no-audit', '--no-fund') } else { @('install', '--omit=dev', '--no-audit', '--no-fund') }
        Say "   $($Part.name): packages changed, running npm $($npmArgs -join ' ') ..."
        $code = Invoke-Native $npm $npmArgs $root
        if ($code -ne 0) { Fail "npm install failed for $($Part.name) (exit code $code)" }
        $done += 'npm'
    }
    if ($pipChanged) {
        foreach ($req in @($deps.pip)) {
            Say "   $($Part.name): $req changed, running pip install ..."
            $code = Invoke-Native $Python @('-m', 'pip', 'install', '--disable-pip-version-check', '-r', $req) $root
            if ($code -ne 0) { Fail "pip install failed for $($Part.name) (exit code $code)" }
        }
        $done += 'pip'
    }
    if ($deps.build -and $Changed.Count) {
        $npm = Join-Path $env:ProgramFiles 'nodejs\npm.cmd'
        if (-not (Test-Path -LiteralPath $npm)) { $npm = 'npm.cmd' }
        Say "   $($Part.name): building it (npm run build) ..."
        $code = Invoke-Native $npm @('run', 'build') $root
        if ($code -ne 0) { Fail "npm run build failed for $($Part.name) (exit code $code)" }
        $done += 'build'
    }
    return $done
}

# Brings what's on GitHub (and not in the live folders yet) into the live folders
function Invoke-Redeploy($Parts) {
    $old = Get-Rev HEAD
    $target = Get-Rev "refs/remotes/origin/$Branch"
    $result = [ordered]@{ from = $old; to = $target; files = 0; parts = @(); restartWebsite = $false }
    if (-not $target -or $target -eq $old) { Say 'The VPS already has the newest code from GitHub.'; $result.to = $old; return $result }
    if (-not (Test-Ancestor $old $target)) { Fail "GitHub's $Branch doesn't contain the VPS's last save. Save first (Redeploy does that), then try again." }
    $diff = Get-Diff $old $target
    $byPart = @{}
    foreach ($d in $diff) {
        $part = $null
        foreach ($p in @($Config.parts)) { if ($d.Path.StartsWith("$($p.folder)/")) { $part = $p; break } }
        if (-not $part) { continue }   # README, deploy\ ...: repo only
        if (-not $byPart.ContainsKey($part.id)) { $byPart[$part.id] = New-Object System.Collections.Generic.List[object] }
        $byPart[$part.id].Add([pscustomobject]@{ Status = $d.Status; Rel = $d.Path.Substring($part.folder.Length + 1) })
    }
    $commits = (Invoke-Git log '--format=%h %s' "$old..$target").Out
    Say 'New on GitHub:'
    foreach ($l in @($commits.Split("`n") | Select-Object -First 15)) { Say "   $l" }
    foreach ($p in $Parts) {
        if (-not $byPart.ContainsKey($p.id)) { continue }
        $n = $byPart[$p.id].Count
        Say "   $($p.name): $n file(s)"
    }
    if ($DryRun) { Say 'Dry run: nothing was changed.'; return $result }

    $ff = Invoke-Git merge -q --ff-only $target
    if ($ff.Code -ne 0) { Fail "Couldn't move the repo to GitHub's newest commit: $($ff.Out)" }
    foreach ($p in @($Config.parts)) {
        if (-not $byPart.ContainsKey($p.id)) { continue }
        $root = [string]$p.path
        $null = New-Item -ItemType Directory -Force -Path $root
        $rootFull = [IO.Path]::GetFullPath($root).TrimEnd('\') + '\'
        $changedRel = @()
        foreach ($item in $byPart[$p.id]) {
            $rel = [string]$item.Rel
            $dst = [IO.Path]::GetFullPath((Join-Path $root ($rel.Replace('/', '\'))))
            if (-not $dst.StartsWith($rootFull, [StringComparison]::OrdinalIgnoreCase)) { Say "   !! Skipped $($p.folder)/$rel (outside the bot folder)"; continue }
            if (Test-SecretName ([IO.Path]::GetFileName($dst))) { Say "   !! Skipped $($p.folder)/$rel (settings files never come from GitHub)"; continue }
            if ($item.Status -eq 'D') {
                if (Test-Path -LiteralPath $dst -PathType Leaf) { Remove-Item -LiteralPath $dst -Force }
            } else {
                $src = Join-Path $Repo (($p.folder + '/' + $rel).Replace('/', '\'))
                $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst)
                [IO.File]::Copy($src, $dst, $true)
            }
            $changedRel += $rel
        }
        $result.files += $changedRel.Count
        $deps = Install-Deps $p $changedRel
        if ($p.website -and @($changedRel | Where-Object { $_ -like 'server/*' -or $_ -eq 'package.json' }).Count) { $result.restartWebsite = $true }
        $result.parts += [ordered]@{ id = $p.id; name = $p.name; panelBot = $p.panelBot; files = $changedRel.Count; deps = $deps }
        Say "   $($p.name): $($changedRel.Count) file(s) updated$(if ($deps.Count) { ' (' + ($deps -join ', ') + ')' })"
    }
    Say "The VPS now has $((Get-CommitInfo HEAD).short) from GitHub."
    return $result
}

# ---- move kit --------------------------------------------------------------------------------------------------------
function Get-EnvMap([string]$File) {
    $map = @{}
    if (-not (Test-Path -LiteralPath $File -PathType Leaf)) { return $map }
    foreach ($line in [IO.File]::ReadAllLines($File)) {
        if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$') {
            $v = $Matches[2]
            if ($v.Length -ge 2 -and (($v.StartsWith('"') -and $v.EndsWith('"')) -or ($v.StartsWith("'") -and $v.EndsWith("'")))) { $v = $v.Substring(1, $v.Length - 2) }
            $map[$Matches[1]] = $v
        }
    }
    return $map
}

function Find-MariaDbBin {
    $svc = Get-CimInstance Win32_Service -Filter "Name='MariaDB'" -ErrorAction SilentlyContinue
    if ($svc -and $svc.PathName -match '^"?([^"]+\\bin)\\mysqld\.exe') { return $Matches[1] }
    foreach ($d in @(Get-ChildItem -LiteralPath $env:ProgramFiles -Directory -Filter 'MariaDB*' -ErrorAction SilentlyContinue | Sort-Object Name -Descending)) {
        if (Test-Path -LiteralPath (Join-Path $d.FullName 'bin\mariadb-dump.exe')) { return (Join-Path $d.FullName 'bin') }
    }
    return $null
}

function Copy-Tree([string]$From, [string]$To, $Skip) {
    $count = 0
    foreach ($rel in (Get-AllFiles $From @())) {
        $name = [IO.Path]::GetFileName($rel)
        $skipIt = $false
        foreach ($s in @($Skip)) { if ($s -and $name -like $s) { $skipIt = $true } }
        if ($skipIt) { continue }
        $dst = Join-Path $To ($rel.Replace('/', '\'))
        $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst)
        [IO.File]::Copy((Join-Path $From ($rel.Replace('/', '\'))), $dst, $true)
        $count++
    }
    return $count
}

function New-Kit {
    if (-not $KitOut) { Fail '-KitOut is needed' }
    $stage = Join-Path (Split-Path -Parent $KitOut) ('kit-stage-' + [guid]::NewGuid().ToString('N'))
    $null = New-Item -ItemType Directory -Force -Path $stage
    $info = [ordered]@{ version = 1; made = (Get-Date).ToUniversalTime().ToString('o'); from = $env:COMPUTERNAME; head = (Get-Rev HEAD); parts = @(); move = @(); mariadb = @() }
    try {
        foreach ($p in @($Config.parts)) {
            $entry = [ordered]@{ id = $p.id; path = $p.path; secrets = @(); data = @() }
            foreach ($s in @($p.kit.secrets)) {
                if (-not $s) { continue }
                $src = Join-Path $p.path $s
                if (-not (Test-Path -LiteralPath $src -PathType Leaf)) { continue }
                $dst = Join-Path $stage "parts\$($p.id)\files\$s"
                $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst)
                [IO.File]::Copy($src, $dst, $true)
                $entry.secrets += $s
            }
            foreach ($d in @($p.kit.data)) {
                if (-not $d) { continue }
                $src = Join-Path $p.path $d
                if (-not (Test-Path -LiteralPath $src -PathType Container)) { continue }
                $n = Copy-Tree $src (Join-Path $stage "parts\$($p.id)\files\$d") @('*.log')
                $entry.data += [ordered]@{ folder = $d; files = $n }
            }
            # the bot's own git history (its own GitHub repo, updates), so it keeps working the same on the new VPS
            if ($p.kit.gitDir -and (Test-Path -LiteralPath (Join-Path $p.path '.git') -PathType Container)) {
                $src = Join-Path $p.path '.git'
                $dstRoot = Join-Path $stage "parts\$($p.id)\files\.git"
                $n = 0
                foreach ($f in [IO.Directory]::EnumerateFiles($src, '*', [IO.SearchOption]::AllDirectories)) {
                    $dst = Join-Path $dstRoot $f.Substring($src.Length + 1)
                    $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst)
                    [IO.File]::Copy($f, $dst, $true)
                    $n++
                }
                $entry.gitDir = $n
            }
            if ($p.kit.mariadb) {
                $envMap = Get-EnvMap (Join-Path $p.path $p.kit.mariadb)
                $db = $envMap['DB_NAME']
                if ($db) {
                    $bin = Find-MariaDbBin
                    if (-not $bin) { Fail "$($p.name) uses MariaDB, but mariadb-dump wasn't found on this VPS." }
                    $out = Join-Path $stage "mariadb\$($p.id).sql"
                    $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $out)
                    $pw = $envMap['DB_PASSWORD']; if (-not $pw) { $pw = $envMap['DB_PASS'] }
                    $env:MYSQL_PWD = $pw
                    try {
                        $dbHost = if ($envMap['DB_HOST']) { $envMap['DB_HOST'] } else { '127.0.0.1' }
                        $dbPort = if ($envMap['DB_PORT']) { $envMap['DB_PORT'] } else { '3306' }
                        $dumpArgs = @("--host=$dbHost", "--port=$dbPort", "--user=$($envMap['DB_USER'])",
                            '--single-transaction', '--routines', '--triggers', '--events', '--default-character-set=utf8mb4',
                            "--result-file=$out", '--databases', $db)
                        # on this machine: no certificate to check (without this it prints a scary warning and skips the check anyway)
                        if ($dbHost -in @('127.0.0.1', 'localhost', '::1')) { $dumpArgs = @('--ssl-verify-server-cert=0') + $dumpArgs }
                        $code = Invoke-Native (Join-Path $bin 'mariadb-dump.exe') $dumpArgs $stage
                    } finally { Remove-Item Env:\MYSQL_PWD -ErrorAction SilentlyContinue }
                    if ($code -ne 0) { Fail "mariadb-dump failed for $($p.name) (exit code $code)" }
                    $info.mariadb += [ordered]@{ part = $p.id; database = $db; file = "mariadb/$($p.id).sql"; env = $p.kit.mariadb }
                }
            }
            $info.parts += $entry
            Say "   $($p.name): $($entry.secrets.Count) settings file(s), $(@($entry.data).Count) data folder(s)$(if ($entry.gitDir) { ', its git history' })"
        }
        foreach ($m in @($Config.move.folders)) {
            if (-not (Test-Path -LiteralPath $m.path -PathType Container)) { continue }
            $n = Copy-Tree $m.path (Join-Path $stage "move\$($m.id)") $Config.move.skip
            # the service's command line as it is here, so the new VPS runs it the same way
            $svcPath = $null
            if ($m.service) {
                $svc = Get-CimInstance Win32_Service -Filter "Name='$($m.service)'" -ErrorAction SilentlyContinue
                if ($svc) { $svcPath = [string]$svc.PathName }
            }
            if (-not $svcPath -and $m.config) {
                $svcPath = '"' + $Config.move.cloudflared + '" --config "' + (Join-Path $m.path $m.config) + '" tunnel run'
            }
            $info.move += [ordered]@{ id = $m.id; path = $m.path; service = $m.service; servicePath = $svcPath; task = $m.task; files = $n }
            Say "   $($m.id): $n file(s)"
        }
        # the scheduled tasks, exported as they are (the new VPS runs them as SYSTEM)
        $info.tasks = @()
        foreach ($t in @($Config.move.tasks)) {
            $task = @(Get-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue) | Select-Object -First 1
            if (-not $task) { Say "   !! No scheduled task '$t' here, so the new VPS won't get one"; continue }
            $xml = Export-ScheduledTask -TaskName $t -TaskPath $task.TaskPath
            $file = 'tasks/' + ($t -replace '[^A-Za-z0-9_-]', '_') + '.xml'
            $dst = Join-Path $stage ($file.Replace('/', '\'))
            $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst)
            [IO.File]::WriteAllText($dst, $xml, (New-Object Text.UnicodeEncoding $false, $true))
            $info.tasks += [ordered]@{ name = $t; path = $task.TaskPath; file = $file; user = $task.Principal.UserId }
        }
        Say "   scheduled tasks: $(@($info.tasks).Count)"
        if ($PanelDb -and (Test-Path -LiteralPath $PanelDb -PathType Leaf)) {
            $null = New-Item -ItemType Directory -Force -Path (Join-Path $stage 'panel')
            [IO.File]::Copy($PanelDb, (Join-Path $stage 'panel\panel.db'), $true)
            $info.panelDb = 'panel/panel.db'
        }
        if (Test-Path -LiteralPath $KeyFile) {
            $null = New-Item -ItemType Directory -Force -Path (Join-Path $stage 'deploy-key')
            foreach ($f in @($KeyFile, "$KeyFile.pub", $KnownHosts)) { if (Test-Path -LiteralPath $f) { [IO.File]::Copy($f, (Join-Path $stage ('deploy-key\' + [IO.Path]::GetFileName($f))), $true) } }
            $info.deployKey = $true
        }
        [IO.File]::WriteAllText((Join-Path $stage 'kit.json'), ($info | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding $false))
        if (Test-Path -LiteralPath $KitOut) { Remove-Item -LiteralPath $KitOut -Force }
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [IO.Compression.ZipFile]::CreateFromDirectory($stage, $KitOut, [IO.Compression.CompressionLevel]::Optimal, $false)
        Say "Move kit ready ($([Math]::Round((Get-Item -LiteralPath $KitOut).Length / 1MB, 1)) MB)."
        return $info
    } finally {
        Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# ---- status ---------------------------------------------------------------------------------------------------------
function Get-Status {
    $fetchError = $null
    if ($Fetch) { $f = Invoke-Fetch; if (-not $f.Ok) { $fetchError = $f.Error } }
    $head = Get-Rev HEAD
    $origin = Get-Rev "refs/remotes/origin/$Branch"
    $ahead = 0; $behind = 0
    if ($head -and $origin) {
        $c = (Invoke-Git rev-list --left-right --count "$head...$origin").Out.Split("`t ".ToCharArray(), [StringSplitOptions]::RemoveEmptyEntries)
        if ($c.Count -ge 2) { $ahead = [int]$c[0]; $behind = [int]$c[1] }
    }
    $incomingByPart = @{}
    $incoming = @()
    if ($head -and $origin -and $behind -gt 0 -and (Test-Ancestor $head $origin)) {
        foreach ($d in (Get-Diff $head $origin)) {
            foreach ($p in @($Config.parts)) { if ($d.Path.StartsWith("$($p.folder)/")) { $incomingByPart[$p.id] = 1 + [int]$incomingByPart[$p.id]; break } }
        }
        $sep = [char]0x1f
        foreach ($l in @((Invoke-Git log -n 20 "--format=%H$sep%h$sep%s$sep%an$sep%ct" "$head..$origin").Out.Split("`n") | Where-Object { $_ })) {
            $f = $l.Split($sep); $incoming += [ordered]@{ sha = $f[0]; short = $f[1]; subject = $f[2]; author = $f[3]; date = ([long]$f[4]) * 1000 }
        }
    }
    $parts = @()
    foreach ($p in (Get-Parts)) {
        $c = Get-PartChanges $p $head
        $sample = @()
        foreach ($rel in ($c.Modified | Select-Object -First 8)) { $sample += "changed  $rel" }
        foreach ($rel in ($c.Added | Select-Object -First 8)) { $sample += "new      $rel" }
        foreach ($rel in ($c.Deleted | Select-Object -First 8)) { $sample += "deleted  $rel" }
        $parts += [ordered]@{
            id = $p.id; name = $p.name; folder = $p.folder; path = $p.path; panelBot = $p.panelBot; website = [bool]$p.website
            exists = -not $c.Missing; files = $(if ($c.Live) { $c.Live.Count } else { 0 })
            modified = $c.Modified.Count; added = $c.Added.Count; deleted = $c.Deleted.Count; sample = $sample
            incoming = [int]$incomingByPart[$p.id]
        }
    }
    return [ordered]@{
        repo = $Config.repo; branch = $Branch; folder = $Repo; key = $UsingKey; remote = (Invoke-Git remote get-url origin).Out
        head = (Get-CommitInfo $head); origin = (Get-CommitInfo $origin); ahead = $ahead; behind = $behind
        diverged = [bool]($head -and $origin -and $ahead -gt 0 -and $behind -gt 0)
        fetchError = $fetchError; incoming = $incoming; parts = $parts; at = (Get-Date).ToUniversalTime().ToString('o')
    }
}

# ---- main -----------------------------------------------------------------------------------------------------------
try {
    if (-not (Test-Path -LiteralPath (Join-Path $Repo '.git'))) { Fail "$Repo isn't a git repo." }
    Set-RepoAttributes
    switch ($Action) {
        'Status' {
            $s = Get-Status
            if ($Json) { [Console]::Out.WriteLine(($s | ConvertTo-Json -Compress -Depth 6)) } else {
                Say "Repo $($s.repo) ($($s.branch)): here $($s.head.short) '$($s.head.subject)'"
                if ($s.origin) { Say "GitHub $($s.origin.short): $($s.ahead) commit(s) not on GitHub, $($s.behind) on GitHub not here" }
                foreach ($p in $s.parts) {
                    $state = if (-not $p.exists) { 'not on this VPS' } elseif (($p.modified + $p.added + $p.deleted) -eq 0) { 'saved' } else { "$($p.modified) changed, $($p.added) new, $($p.deleted) deleted" }
                    Say ("  {0,-22} {1}{2}" -f $p.name, $state, $(if ($p.incoming) { ", $($p.incoming) file(s) waiting on GitHub" } else { '' }))
                }
            }
        }
        'Save' {
            Lock-Repo
            try {
                Reset-WorkTree
                Say "Saving the bots' code from the VPS ..."
                $saved = Save-Live (Get-Parts)
                $push = 'skipped'
                if (-not $NoPush -and -not $DryRun) { $push = Push-ToGitHub }
                $head = Get-CommitInfo HEAD
                Write-Result ([ordered]@{ saved = $saved.Committed; files = $saved.Files; parts = $saved.Parts; push = $push; head = $head })
            } finally { Unlock-Repo }
        }
        'Redeploy' {
            Lock-Repo
            try {
                Reset-WorkTree
                Say "Step 1 of 2: saving what changed on the VPS, so nothing is lost ..."
                $saved = Save-Live @($Config.parts)
                if ($DryRun) {
                    $f = Invoke-Fetch
                    if (-not $f.Ok) { Fail "Couldn't reach GitHub: $($f.Error)" }
                } else { $null = Push-ToGitHub }
                Say "Step 2 of 2: bringing GitHub's newest code to the VPS ..."
                $r = Invoke-Redeploy @($Config.parts)
                $r.saved = $saved.Committed
                $r.savedFiles = $saved.Files
                Write-Result $r
            } finally { Unlock-Repo }
        }
        'Bundle' {
            if (-not $Out) { Fail '-Out is needed' }
            Lock-Repo
            try {
                $head = Get-Rev HEAD
                if (-not $head) { Fail 'The repo has no commits yet.' }
                if (Test-Path -LiteralPath $Out) { Remove-Item -LiteralPath $Out -Force }
                $b = Invoke-Git bundle create -q $Out HEAD $Branch
                if ($b.Code -ne 0) { Fail "git bundle failed: $($b.Out)" }
                Say "Bundle ready ($([Math]::Round((Get-Item -LiteralPath $Out).Length / 1MB, 1)) MB, $((Get-CommitInfo HEAD).short))."
                Write-Result ([ordered]@{ bundle = $Out; head = $head; size = (Get-Item -LiteralPath $Out).Length })
            } finally { Unlock-Repo }
        }
        'Kit' {
            Lock-Repo
            try {
                Say 'Packing the move kit (settings, data, tunnel credentials, database) ...'
                $info = New-Kit
                Write-Result ([ordered]@{ kit = $KitOut; parts = @($info.parts).Count; move = @($info.move).Count; mariadb = @($info.mariadb).Count })
            } finally { Unlock-Repo }
        }
    }
    exit 0
} catch {
    $msg = $_.Exception.Message
    if (-not ($_.Exception -is [System.ApplicationException])) { $msg += " (line $($_.InvocationInfo.ScriptLineNumber))" }
    if ($ResultFile) { [IO.File]::WriteAllText($ResultFile, (([ordered]@{ error = $msg }) | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding $false)) }
    elseif ($Json) { [Console]::Out.WriteLine((([ordered]@{ error = $msg }) | ConvertTo-Json -Compress)) } else { [Console]::Out.WriteLine("ERROR: $msg") }
    exit 1
}
