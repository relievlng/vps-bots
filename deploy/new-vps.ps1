# deploy\new-vps.ps1 - sets up a new Windows VPS with every bot from this repo and takes them over from the old VPS.
# The VPS Manager on the old VPS (Deploy page, "Move to a new VPS") gives a one-time command that downloads this
# script with its address and code filled in. Run that command in PowerShell as Administrator on the NEW VPS. It:
#   1. installs Git, Node.js, Python and cloudflared (downloads checked against their publishers' signatures)
#   2. gets the code from the old VPS, puts every bot in the same folder as on the old VPS, installs its packages
#   3. waits until you click "Hand over" on the old VPS Manager: the old VPS then turns its bots' tasks off, stops
#      every bot and sends their settings, data, Novel's database and the tunnels' credentials
#   4. puts those in place, installs MariaDB with Novel's database, sets up the scheduled tasks (as SYSTEM) and the
#      tunnel services, starts every bot and the VPS Manager, tells the old VPS it's done (the old VPS then stops its
#      tunnels) and starts the tunnels here, so winksleftnut.men and the bots' websites point here.
# If a step fails, fix the cause and run this file again: finished steps are skipped (state.json in the setup folder).
# -TestRoot <folder> tries it anywhere without changing the machine: every path goes under that folder and nothing
# is installed, registered or started.
# Keep this file plain ASCII: Windows PowerShell 5.1 reads it in the ANSI code page.
[CmdletBinding()]
param(
    [string]$Base = '__VPS_BOTS_BASE__',
    [string]$Code = '__VPS_BOTS_CODE__',
    [string]$TestRoot,
    [switch]$SkipPackages
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }

$Test = [bool]$TestRoot
$Setup = if ($Test) { Join-Path $TestRoot 'vps-bots-setup' } else { 'C:\vps-bots-setup' }
$StateFile = Join-Path $Setup 'state.json'
$Base = $Base.TrimEnd('/')

# ---- output -----------------------------------------------------------------------------------------------------
function Write-Step([string]$Text) { Write-Host ''; Write-Host "== $Text" -ForegroundColor Cyan; Send-Progress $Text 'step' }
function Write-Ok([string]$Text) { Write-Host "   OK  $Text" -ForegroundColor Green; Send-Progress $Text 'ok' }
function Write-Info([string]$Text) { Write-Host "       $Text" }
function Write-Warn([string]$Text) { Write-Host "   !!  $Text" -ForegroundColor Yellow; Send-Progress $Text 'warn' }
function Stop-Here([string]$Text) { throw (New-Object System.ApplicationException $Text) }

# ---- talking to the old VPS ---------------------------------------------------------------------------------------
function Invoke-Move([string]$Method, [string]$What, $Body) {
    $uri = "$Base/api/move/$Code/$What"
    for ($try = 1; ; $try++) {
        try {
            if ($Method -eq 'GET') { return Invoke-RestMethod -Uri $uri -Method Get -UseBasicParsing -TimeoutSec 60 }
            $json = if ($null -ne $Body) { $Body | ConvertTo-Json -Depth 6 -Compress } else { '{}' }
            return Invoke-RestMethod -Uri $uri -Method Post -Body ([Text.Encoding]::UTF8.GetBytes($json)) -ContentType 'application/json' -UseBasicParsing -TimeoutSec 60
        } catch {
            $status = 0
            try { $status = [int]$_.Exception.Response.StatusCode } catch { }
            $detail = ''
            if ($_.ErrorDetails -and $_.ErrorDetails.Message) { $detail = $_.ErrorDetails.Message }   # PowerShell 5.1 keeps the reply's body here
            if ($status -ge 400 -and $status -lt 500) {
                $msg = $detail; try { $msg = ($detail | ConvertFrom-Json).error } catch { }
                if (-not $msg) { $msg = "HTTP $status" }
                Stop-Here "The old VPS Manager said: $msg"
            }
            if ($try -ge 5) { Stop-Here "Can't reach the old VPS Manager at $Base ($($_.Exception.Message))." }
            Start-Sleep -Seconds (3 * $try)
        }
    }
}

$script:Reporting = $true
function Send-Progress([string]$Text, [string]$Kind = 'info') {
    if (-not $script:Reporting -or $Code -like '__*') { return }
    try {
        $json = (@{ text = $Text; kind = $Kind } | ConvertTo-Json -Compress)
        $null = Invoke-RestMethod -Uri "$Base/api/move/$Code/progress" -Method Post -Body ([Text.Encoding]::UTF8.GetBytes($json)) -ContentType 'application/json' -UseBasicParsing -TimeoutSec 15
    } catch { }   # progress is only shown on the old VPS's page: never stop for it
}

function Get-MoveFile([string]$What, [string]$OutFile) {
    for ($try = 1; ; $try++) {
        try {
            Invoke-WebRequest -Uri "$Base/api/move/$Code/$What" -OutFile $OutFile -UseBasicParsing -TimeoutSec 600
            return
        } catch {
            $status = 0
            try { $status = [int]$_.Exception.Response.StatusCode } catch { }
            if (($status -ge 400 -and $status -lt 500) -or $try -ge 4) { Stop-Here "Couldn't download the $What from the old VPS Manager ($($_.Exception.Message))." }
            Start-Sleep -Seconds (5 * $try)
        }
    }
}

# ---- state: finished steps are skipped when this runs again --------------------------------------------------------
function Get-State {
    if (Test-Path -LiteralPath $StateFile) { try { return ([IO.File]::ReadAllText($StateFile) | ConvertFrom-Json) } catch { } }
    return [pscustomobject]@{ done = @() }
}
function Test-Done([string]$Step) { return @((Get-State).done) -contains $Step }
function Set-Done([string]$Step) {
    $s = Get-State
    $s.done = @(@($s.done) + $Step | Select-Object -Unique)
    [IO.File]::WriteAllText($StateFile, ($s | ConvertTo-Json -Depth 4), (New-Object Text.UTF8Encoding $false))
}

# ---- paths ---------------------------------------------------------------------------------------------------------
# On the new VPS every bot lives in the same folder as on the old one. A test run puts C:\x\y under <TestRoot>\C\x\y.
function Get-Target([string]$Path) {
    if (-not $Test) { return $Path }
    $full = [IO.Path]::GetFullPath($Path)
    return (Join-Path $TestRoot ($full.Substring(0, 1) + $full.Substring(2)))
}

function Copy-Folder([string]$From, [string]$To) {
    $null = New-Item -ItemType Directory -Force -Path $To
    $null = & robocopy.exe $From $To /E /XO /R:2 /W:2 /NFL /NDL /NJH /NJS /NP
    if ($LASTEXITCODE -ge 8) { Stop-Here "Copying $From to $To failed (robocopy code $LASTEXITCODE)." }
}

function Set-AdminOnly([string]$Path) {
    if ($Test) { return }
    $null = & icacls.exe $Path /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F'
}

# ---- downloads, checked against the publisher's signature ----------------------------------------------------------
function Get-Signed([string]$Url, [string]$OutFile, [string]$Publisher, [string]$Sha256) {
    Write-Info "Downloading $Url ..."
    Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing -TimeoutSec 900
    if ($Sha256) {
        $got = (Get-FileHash -LiteralPath $OutFile -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($got -ne $Sha256.ToLowerInvariant()) { Remove-Item -LiteralPath $OutFile -Force; Stop-Here "$([IO.Path]::GetFileName($OutFile)): wrong checksum." }
    }
    $sig = Get-AuthenticodeSignature -LiteralPath $OutFile
    if ($sig.Status -ne 'Valid' -or ($Publisher -and $sig.SignerCertificate.Subject -notlike "*$Publisher*")) {
        Remove-Item -LiteralPath $OutFile -Force
        Stop-Here "$([IO.Path]::GetFileName($OutFile)) isn't signed by $Publisher, so it wasn't run."
    }
}

function Invoke-Setup([string]$File, [string]$Arguments, [string]$What) {
    $p = Start-Process -FilePath $File -ArgumentList $Arguments -Wait -PassThru
    if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010) { Stop-Here "The $What installer stopped with code $($p.ExitCode)." }
}

$GitExe = Join-Path $env:ProgramFiles 'Git\cmd\git.exe'
$NodeDir = Join-Path $env:ProgramFiles 'nodejs'

function Install-Git {
    if (Test-Path -LiteralPath $GitExe) { Write-Ok "Git is already installed"; return }
    $rel = Invoke-RestMethod -Uri 'https://api.github.com/repos/git-for-windows/git/releases/latest' -UseBasicParsing -Headers @{ 'User-Agent' = 'vps-bots-setup' }
    $asset = @($rel.assets | Where-Object { $_.name -match '^Git-[\d.]+-64-bit\.exe$' }) | Select-Object -First 1
    if (-not $asset) { Stop-Here 'Could not find the Git for Windows installer on GitHub. Install Git from https://git-scm.com, then run this again.' }
    $file = Join-Path $Setup $asset.name
    Get-Signed $asset.browser_download_url $file 'Johannes Schindelin' $null
    Write-Info "Installing $($asset.name) ..."
    Invoke-Setup $file '/VERYSILENT /NORESTART /NOCANCEL /SP- /SUPPRESSMSGBOXES' 'Git'
    if (-not (Test-Path -LiteralPath $GitExe)) { Stop-Here "Git didn't end up in $GitExe." }
    Write-Ok "Git installed"
}

function Install-Node([string]$Version) {
    $node = Join-Path $NodeDir 'node.exe'
    if (Test-Path -LiteralPath $node) {
        $have = (& $node -v).Trim().TrimStart('v')
        if ($have.Split('.')[0] -eq $Version.Split('.')[0]) { Write-Ok "Node.js $have is already installed"; return }
    }
    $name = "node-v$Version-x64.msi"
    $base = "https://nodejs.org/dist/v$Version"
    $sums = [string](Invoke-WebRequest -Uri "$base/SHASUMS256.txt" -UseBasicParsing).Content
    $sha = $null
    foreach ($line in ($sums -split "`n")) { if ($line -match "^([0-9a-fA-F]{64})\s+$([regex]::Escape($name))\s*$") { $sha = $Matches[1] } }
    if (-not $sha) { Stop-Here "nodejs.org has no checksum for $name." }
    $file = Join-Path $Setup $name
    Get-Signed "$base/$name" $file 'OpenJS Foundation' $sha
    Write-Info "Installing Node.js $Version ..."
    Invoke-Setup 'msiexec.exe' "/i `"$file`" /qn /norestart" 'Node.js'
    Write-Ok "Node.js $Version installed"
}

function Install-Python([string]$Version, [string]$Dir) {
    if (Test-Path -LiteralPath (Join-Path $Dir 'python.exe')) { Write-Ok "Python is already in $Dir"; return }
    $name = "python-$Version-amd64.exe"
    $file = Join-Path $Setup $name
    Get-Signed "https://www.python.org/ftp/python/$Version/$name" $file 'Python Software Foundation' $null
    Write-Info "Installing Python $Version into $Dir ..."
    Invoke-Setup $file "/quiet InstallAllUsers=1 TargetDir=`"$Dir`" PrependPath=1 Include_test=0 Include_launcher=1" 'Python'
    Write-Ok "Python $Version installed"
}

function Install-Cloudflared([string]$Path) {
    if (Test-Path -LiteralPath $Path) { Write-Ok "cloudflared is already installed"; return }
    $file = Join-Path $Setup 'cloudflared-windows-amd64.exe'
    Get-Signed 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' $file 'Cloudflare' $null
    $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Path)
    Copy-Item -LiteralPath $file -Destination $Path -Force
    Write-Ok "cloudflared installed"
}

function Find-MariaDbBin {
    $svc = Get-CimInstance Win32_Service -Filter "Name='MariaDB'" -ErrorAction SilentlyContinue
    if ($svc -and $svc.PathName -match '^"?([^"]+\\bin)\\(mysqld|mariadbd)\.exe') { return $Matches[1] }
    return $null
}

function New-Password {
    $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'.ToCharArray()
    $bytes = New-Object byte[] 28
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    return -join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] })
}

# Installs MariaDB if it isn't there; returns its bin folder and root password (kept in C:\ProgramData\vps-bots)
function Install-MariaDb([string]$Version) {
    $pwFile = 'C:\ProgramData\vps-bots\mariadb-root.txt'
    $bin = Find-MariaDbBin
    if ($bin) {
        if (-not (Test-Path -LiteralPath $pwFile)) { Stop-Here "MariaDB is already installed here, but its root password isn't in $pwFile. Put it there (one line), then run this again." }
        Write-Ok "MariaDB is already installed"
        return @{ Bin = $bin; Root = ([IO.File]::ReadAllText($pwFile).Trim()) }
    }
    $name = "mariadb-$Version-winx64.msi"
    $file = Join-Path $Setup $name
    Get-Signed "https://archive.mariadb.org/mariadb-$Version/winx64-packages/$name" $file 'MariaDB' $null
    $root = New-Password
    $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $pwFile)
    [IO.File]::WriteAllText($pwFile, $root, (New-Object Text.UTF8Encoding $false))
    Write-Info "Installing MariaDB $Version (root password saved in $pwFile) ..."
    Invoke-Setup 'msiexec.exe' "/i `"$file`" SERVICENAME=MariaDB PORT=3306 PASSWORD=$root UTF8=1 /qn /norestart" 'MariaDB'
    for ($i = 0; $i -lt 30 -and -not (Find-MariaDbBin); $i++) { Start-Sleep -Seconds 2 }
    $bin = Find-MariaDbBin
    if (-not $bin) { Stop-Here 'MariaDB installed, but its service did not show up.' }
    Write-Ok "MariaDB $Version installed"
    return @{ Bin = $bin; Root = $root }
}

function Read-EnvFile([string]$File) {
    $map = @{}
    if (-not (Test-Path -LiteralPath $File)) { return $map }
    foreach ($line in [IO.File]::ReadAllLines($File)) {
        if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$') {
            $v = $Matches[2]
            if ($v.Length -ge 2 -and (($v.StartsWith('"') -and $v.EndsWith('"')) -or ($v.StartsWith("'") -and $v.EndsWith("'")))) { $v = $v.Substring(1, $v.Length - 2) }
            $map[$Matches[1]] = $v
        }
    }
    return $map
}

function Invoke-Native([string]$File, [string[]]$Arguments, [string]$Dir, [string]$What) {
    Push-Location -LiteralPath $Dir
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $File @Arguments 2>&1 | ForEach-Object { Write-Info "$_" }
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $old; Pop-Location }
    if ($code -ne 0) { Stop-Here "$What failed (exit code $code)." }
}

# ---- the steps -------------------------------------------------------------------------------------------------------
function Invoke-NewVps {
    $null = New-Item -ItemType Directory -Force -Path $Setup
    if ($Code -like '__*') { Stop-Here 'This copy has no move code in it. Use the command from the old VPS Manager (Deploy page, Move to a new VPS).' }
    if (-not $Test) {
        $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        if (-not $admin) { Stop-Here 'Run this in PowerShell as Administrator (right-click PowerShell, Run as administrator).' }
    }

    Write-Step "Setting up this VPS for the bots$(if ($Test) { ' (test run: nothing is installed or started)' })"
    $claim = Invoke-Move 'POST' 'claim' @{ host = $env:COMPUTERNAME; os = [string](Get-CimInstance Win32_OperatingSystem).Caption; test = $Test }
    Write-Ok "The old VPS Manager ($Base) knows this VPS: $($env:COMPUTERNAME)"
    $rt = $claim.runtimes

    if (-not (Test-Done 'runtimes')) {
        Write-Step 'Installing Git, Node.js, Python and cloudflared'
        if ($Test) { Write-Info 'Test run: skipped (this machine uses what it has).' } else {
            Install-Git
            Install-Node ([string]$rt.node)
            Install-Python ([string]$rt.python) ([string]$rt.pythonDir)
            Install-Cloudflared ([string]$claim.cloudflared)
        }
        Set-Done 'runtimes'
    }
    $git = if ($Test) { 'git' } else { $GitExe }
    $python = if ($Test) { 'C:\Python312\python.exe' } else { Join-Path ([string]$rt.pythonDir) 'python.exe' }
    $npm = Join-Path $NodeDir 'npm.cmd'
    if (-not (Test-Path -LiteralPath $npm)) { $npm = 'npm.cmd' }

    $repo = Get-Target ([string]$claim.repoDir)
    if (-not (Test-Done 'code')) {
        Write-Step 'Getting the code from the old VPS'
        $bundle = Join-Path $Setup 'code.bundle'
        Get-MoveFile 'bundle' $bundle
        if (-not (Test-Path -LiteralPath (Join-Path $repo '.git'))) {
            $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $repo)
            Invoke-Native $git @('clone', '-q', '--no-checkout', $bundle, $repo) $Setup 'git clone'
        }
        # byte for byte, like on the old VPS (some bots have their own .gitattributes)
        $attr = Join-Path $repo '.git\info\attributes'
        $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $attr)
        [IO.File]::WriteAllText($attr, "* -text -eol -filter -ident -working-tree-encoding`n", (New-Object Text.UTF8Encoding $false))
        foreach ($kv in @(@('core.autocrlf', 'false'), @('core.quotepath', 'off'), @('user.name', 'VPS Manager'), @('user.email', [string]$claim.gitEmail))) {
            Invoke-Native $git @('-C', $repo, 'config', $kv[0], $kv[1]) $Setup 'git config'
        }
        Invoke-Native $git @('-C', $repo, '-c', 'safe.directory=*', 'reset', '-q', '--hard', 'HEAD') $Setup 'git checkout'
        Invoke-Native $git @('-C', $repo, 'remote', 'set-url', 'origin', "https://github.com/$($claim.repo).git") $Setup 'git remote'
        $short = ([string]$claim.head + '       ').Substring(0, 7).Trim()
        Write-Ok "Code at $repo ($short)"
        Set-Done 'code'
    }
    $manifest = [IO.File]::ReadAllText((Join-Path $repo 'deploy\bots.json')) | ConvertFrom-Json

    if (-not (Test-Done 'layout')) {
        Write-Step 'Putting every bot in its folder'
        foreach ($p in @($manifest.parts)) {
            $dst = Get-Target ([string]$p.path)
            Copy-Folder (Join-Path $repo $p.folder) $dst
            Write-Ok "$($p.name): $dst"
        }
        Set-Done 'layout'
    }

    if (-not (Test-Done 'packages')) {
        Write-Step 'Installing the bots'' packages'
        if ($SkipPackages) { Write-Info 'Skipped (-SkipPackages).' } else {
            foreach ($p in @($manifest.parts)) {
                if (-not $p.deps) { continue }
                $dir = Get-Target ([string]$p.path)
                if (@($p.deps.npm).Count) {
                    $npmArgs = if ($p.website) { @('install', '--no-audit', '--no-fund') } else { @('install', '--omit=dev', '--no-audit', '--no-fund') }
                    Write-Info "$($p.name): npm $($npmArgs -join ' ')"
                    Invoke-Native $npm $npmArgs $dir "npm install for $($p.name)"
                }
                foreach ($req in @($p.deps.pip)) {
                    Write-Info "$($p.name): pip install -r $req"
                    Invoke-Native $python @('-m', 'pip', 'install', '--disable-pip-version-check', '-r', $req) $dir "pip install for $($p.name)"
                }
                if (@($p.deps.pipExtra).Count) {
                    Invoke-Native $python (@('-m', 'pip', 'install', '--disable-pip-version-check') + @($p.deps.pipExtra)) $dir "pip install for $($p.name)"
                }
                if ($p.deps.build) {
                    Write-Info "$($p.name): npm run build"
                    Invoke-Native $npm @('run', 'build') $dir "the $($p.name) build"
                }
                Write-Ok "$($p.name): packages installed"
            }
        }
        Set-Done 'packages'
    }

    if (-not (Test-Done 'kit')) {
        $null = Invoke-Move 'POST' 'ready' @{ host = $env:COMPUTERNAME }
        Write-Step 'Ready. Waiting for the handover'
        Write-Host ''
        Write-Host '   On the OLD VPS Manager (Deploy page), click "Hand over". The old VPS then stops every bot' -ForegroundColor Yellow
        Write-Host '   and sends their settings and data here. Leave this window open.' -ForegroundColor Yellow
        $script:Reporting = $false
        $last = Get-Date
        for (;;) {
            $st = Invoke-Move 'GET' 'status' $null
            if ($st.state -eq 'kit-ready' -or $st.state -eq 'restoring') { break }
            if ($st.state -in @('cancelled', 'undone', 'expired')) { Stop-Here "The move was $($st.state) on the old VPS." }
            if ($st.state -eq 'failed') { Stop-Here "The handover failed on the old VPS: $($st.error)" }
            if (((Get-Date) - $last).TotalMinutes -ge 2) { Write-Info "Still waiting (old VPS: $($st.state)) ..."; $last = Get-Date }
            Start-Sleep -Seconds 5
        }
        $script:Reporting = $true
        Write-Step 'Getting the settings, data and credentials from the old VPS'
        $kit = Join-Path $Setup 'kit.zip'
        Get-MoveFile 'kit' $kit
        Set-AdminOnly $Setup
        Set-Done 'kit'
    }

    $kitDir = Join-Path $Setup 'kit'
    try {
        if (-not (Test-Done 'restore')) {
            Write-Step 'Putting the settings, data and credentials in place'
            if (Test-Path -LiteralPath $kitDir) { Remove-Item -LiteralPath $kitDir -Recurse -Force }
            Add-Type -AssemblyName System.IO.Compression.FileSystem
            [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $Setup 'kit.zip'), $kitDir)
            $info = [IO.File]::ReadAllText((Join-Path $kitDir 'kit.json')) | ConvertFrom-Json
            foreach ($p in @($info.parts)) {
                $src = Join-Path $kitDir "parts\$($p.id)\files"
                if (Test-Path -LiteralPath $src) { Copy-Folder $src (Get-Target ([string]$p.path)); Write-Ok "$($p.id): settings and data" }
            }
            foreach ($m in @($info.move)) {
                Copy-Folder (Join-Path $kitDir "move\$($m.id)") (Get-Target ([string]$m.path))
                Write-Ok "$($m.id): tunnel settings"
            }
            if ($info.panelDb) {
                $panelPart = @($manifest.parts | Where-Object { $_.id -eq $manifest.move.panel.part }) | Select-Object -First 1
                $dbDir = Join-Path (Get-Target ([string]$panelPart.path)) 'data'
                $null = New-Item -ItemType Directory -Force -Path $dbDir
                $db = Join-Path $dbDir 'panel.db'
                if (Test-Path -LiteralPath $db) { Move-Item -LiteralPath $db -Destination "$db.before-move" -Force }
                foreach ($x in '-wal', '-shm') { Remove-Item -LiteralPath "$db$x" -Force -ErrorAction SilentlyContinue }   # they belong to the old file
                Copy-Item -LiteralPath (Join-Path $kitDir 'panel\panel.db') -Destination $db -Force
                Write-Ok 'VPS Manager: its database (logins, history, subscriptions)'
            }
            if ($info.deployKey) {
                $keyDir = Get-Target 'C:\ProgramData\vps-bots'
                $null = New-Item -ItemType Directory -Force -Path $keyDir
                Set-AdminOnly $keyDir
                Copy-Folder (Join-Path $kitDir 'deploy-key') $keyDir
                Write-Ok 'GitHub deploy key'
            }
            foreach ($d in @($info.mariadb)) {
                if ($Test) { Write-Info "Test run: skipped the MariaDB database $($d.database)."; continue }
                $maria = Install-MariaDb ([string]$rt.mariadb)
                $part = @($info.parts | Where-Object { $_.id -eq $d.part }) | Select-Object -First 1
                $envMap = Read-EnvFile (Join-Path ([string]$part.path) ([string]$d.env))
                $user = $envMap['DB_USER']; $pw = $envMap['DB_PASSWORD']; if (-not $pw) { $pw = $envMap['DB_PASS'] }
                $q = { param($s) ([string]$s).Replace('\', '\\').Replace("'", "''") }
                $sql = @()
                foreach ($h in 'localhost', '127.0.0.1') {
                    $sql += "CREATE USER IF NOT EXISTS '$(& $q $user)'@'$h' IDENTIFIED BY '$(& $q $pw)';"
                    $sql += "ALTER USER '$(& $q $user)'@'$h' IDENTIFIED BY '$(& $q $pw)';"
                    $sql += "GRANT ALL PRIVILEGES ON ``$($d.database)``.* TO '$(& $q $user)'@'$h';"
                }
                $sql += 'FLUSH PRIVILEGES;'
                $sqlFile = Join-Path $Setup 'users.sql'
                [IO.File]::WriteAllText($sqlFile, ($sql -join "`n"), (New-Object Text.UTF8Encoding $false))
                $env:MYSQL_PWD = $maria.Root
                try {
                    $mariadb = Join-Path $maria.Bin 'mariadb.exe'
                    if (-not (Test-Path -LiteralPath $mariadb)) { $mariadb = Join-Path $maria.Bin 'mysql.exe' }
                    $dump = (Join-Path $kitDir ([string]$d.file).Replace('/', '\')) -replace '\\', '/'
                    Invoke-Native $mariadb @('--ssl-verify-server-cert=0', '--user=root', '--host=127.0.0.1', '--default-character-set=utf8mb4', "--execute=SOURCE $dump") $Setup "importing $($d.database)"
                    Invoke-Native $mariadb @('--ssl-verify-server-cert=0', '--user=root', '--host=127.0.0.1', "--execute=SOURCE $($sqlFile -replace '\\', '/')") $Setup "the $($d.database) user"
                } finally {
                    Remove-Item Env:\MYSQL_PWD -ErrorAction SilentlyContinue
                    Remove-Item -LiteralPath $sqlFile -Force -ErrorAction SilentlyContinue
                }
                Write-Ok "MariaDB: database $($d.database) and its user"
            }
            Set-Done 'restore'
        }
        $info = [IO.File]::ReadAllText((Join-Path $kitDir 'kit.json')) | ConvertFrom-Json

        if (-not (Test-Done 'tasks')) {
            Write-Step 'Setting up the scheduled tasks and tunnel services'
            foreach ($t in @($info.tasks)) {
                $xml = [IO.File]::ReadAllText((Join-Path $kitDir ([string]$t.file).Replace('/', '\')))
                # runs as SYSTEM here (the old VPS's users don't exist on this one), and is switched on
                $id = 'Author'
                if ($xml -match '<Principal id="([^"]+)"') { $id = $Matches[1] }
                $xml = [regex]::Replace($xml, '(?s)<Principals>.*?</Principals>', "<Principals><Principal id=""$id""><UserId>S-1-5-18</UserId><RunLevel>HighestAvailable</RunLevel></Principal></Principals>")
                $xml = [regex]::Replace($xml, '(?s)(<Triggers>.*?</Triggers>)', { param($m) [regex]::Replace($m.Value, '<UserId>[^<]*</UserId>', '') })
                $xml = [regex]::Replace($xml, '(?s)(<Settings>.*?)<Enabled>false</Enabled>', '$1<Enabled>true</Enabled>')
                if ($Test) {
                    $out = Join-Path $Setup ('tasks\' + [IO.Path]::GetFileName(([string]$t.file).Replace('/', '\')))
                    $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $out)
                    [IO.File]::WriteAllText($out, $xml, (New-Object Text.UnicodeEncoding $false, $true))
                    Write-Info "Test run: task '$($t.name)' written to $out"
                } else {
                    $null = Register-ScheduledTask -TaskName $t.name -TaskPath $t.path -Xml $xml -Force
                    Write-Ok "Task '$($t.name)' (runs as SYSTEM)"
                }
            }
            foreach ($m in @($info.move)) {
                if (-not $m.service -or -not $m.servicePath) { continue }
                if ($Test) { Write-Info "Test run: service $($m.service) would run: $($m.servicePath)"; continue }
                if (-not (Get-Service -Name $m.service -ErrorAction SilentlyContinue)) {
                    $null = New-Service -Name $m.service -BinaryPathName $m.servicePath -DisplayName "Cloudflare Tunnel ($($m.id))" -StartupType Automatic
                    $null = & sc.exe failure $m.service reset= 86400 actions= restart/5000/restart/5000/restart/30000
                }
                Write-Ok "Service $($m.service) (starts at the end)"
            }
            Set-Done 'tasks'
        }

        if (-not (Test-Done 'start')) {
            Write-Step 'Starting every bot and the VPS Manager'
            if ($Test) { Write-Info 'Test run: nothing started.' } else {
                foreach ($t in @($info.tasks)) {
                    try { Start-ScheduledTask -TaskName $t.name -TaskPath $t.path; Write-Ok "Started $($t.name)" } catch { Write-Warn "Couldn't start $($t.name): $($_.Exception.Message)" }
                }
                $port = [int]$manifest.move.panel.port
                $up = $false
                for ($i = 0; $i -lt 60 -and -not $up; $i++) {
                    Start-Sleep -Seconds 2
                    try { $null = Invoke-WebRequest -Uri "http://127.0.0.1:$port/api/me" -UseBasicParsing -TimeoutSec 5 } catch {
                        try { if ([int]$_.Exception.Response.StatusCode -eq 401) { $up = $true } } catch { }
                    }
                }
                if ($up) { Write-Ok "The VPS Manager runs here (port $port)" } else { Write-Warn "The VPS Manager didn't answer on port $port yet: see its logs\panel.log" }
            }
            Set-Done 'start'
        }

        if (-not (Test-Done 'done')) {
            # Tell the old VPS first (its tunnels still carry winksleftnut.men to it), then take the tunnels over
            $null = Invoke-Move 'POST' 'done' @{ host = $env:COMPUTERNAME }
            Set-Done 'done'
            $script:Reporting = $false
            Write-Step 'Taking over the tunnels'
            if ($Test) { Write-Info 'Test run: no services started.' } else {
                Start-Sleep -Seconds 8
                foreach ($m in @($info.move)) {
                    if (-not $m.service) { continue }
                    try { Start-Service -Name $m.service; Write-Ok "Started $($m.service)" } catch { Write-Warn "Couldn't start $($m.service): $($_.Exception.Message)" }
                }
            }
        }
    } catch {
        $msg = $_.Exception.Message
        try { $null = Invoke-Move 'POST' 'failed' @{ error = $msg } } catch { }
        throw
    }

    # The kit's settings and credentials are in place now: don't leave a second copy lying around
    if (-not $Test) {
        Remove-Item -LiteralPath $kitDir -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath (Join-Path $Setup 'kit.zip') -Force -ErrorAction SilentlyContinue
    }
    Write-Host ''
    Write-Host 'Done: every bot runs on this VPS now.' -ForegroundColor Green
    Write-Host "The old VPS keeps its copy with the bots stopped and its tunnels off. $($manifest.repo) on GitHub has the code." -ForegroundColor Green
}

try {
    Invoke-NewVps
} catch {
    Write-Host ''
    Write-Host "STOPPED: $($_.Exception.Message)" -ForegroundColor Red
    if (-not ($_.Exception -is [System.ApplicationException])) { Write-Host "  (line $($_.InvocationInfo.ScriptLineNumber))" -ForegroundColor Red }
    Write-Host "Fix that, then run this again: $PSCommandPath" -ForegroundColor Red
    Send-Progress "Setup stopped: $($_.Exception.Message)" 'error'
    exit 1
}
