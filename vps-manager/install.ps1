<#
  Installs Bot Control on this VPS: the website and the bot controls in one Node.js app, served at your address
  through the Cloudflare Tunnel. Run from an elevated PowerShell in the control-panel folder:

    powershell -ExecutionPolicy Bypass -File .\install.ps1

  The panel's address is https://winksleftnut.men. Its own Cloudflare Tunnel (the service cloudflared-winksleftnut,
  config in C:\ProgramData\winksleftnut-tunnel) is already set up, so -TunnelHostname is not needed for it.

  What it does:
    1. Builds the app (npm install, npm run build). -SkipBuild skips this.
    2. Creates .env if there isn't one: OWNER_IDS and a first Discord login are copied from Novel's .env (-NovelEnv),
       and a new GITHUB_WEBHOOK_SECRET is made. Only administrators and you can read the file.
       Login runs through the 048 bot's Discord app: after a fresh install, put that app's client ID and secret in
       .env as DISCORD_CLIENT_ID and DISCORD_CLIENT_SECRET (Novel's app does not have this site's redirect URL).
    3. Removes the old "Bot Control Agent" task if it's there.
    4. Registers the scheduled task "Bot Control Panel": starts at boot, checked every minute, highest privileges
       (it starts and stops bots that run as SYSTEM tasks). It runs whether or not you're signed in, without storing
       your password (S4U). Git then can't use the GitHub login saved in Windows, so put GITHUB_TOKEN in .env for
       private repos. -UsePassword asks for your Windows password and stores it with the task instead.
    5. With -TunnelHostname: points that address at the panel in the Cloudflare Tunnel config (and removes the old
       agent.logicoce.com entry), creates the DNS record and restarts the tunnel service. The address must not be
       in use by anything else on Cloudflare (a Worker, another record).

  The panel itself only listens on 127.0.0.1: no firewall port is opened.
  Restart after editing .env:  .\restart.ps1
  Remove:  Unregister-ScheduledTask -TaskName "Bot Control Panel" -Confirm:$false
  Keep this file plain ASCII: Windows PowerShell 5.1 reads it in the ANSI code page.
#>
param(
    [switch]$SkipBuild,
    [switch]$UsePassword,
    [string]$PublicUrl,
    [int]$Port = 8095,
    [string]$NovelEnv = (Join-Path (Split-Path $PSScriptRoot -Parent) 'Bot\.env'),
    [string]$TunnelHostname,
    [string]$OldHostname = 'agent.logicoce.com',
    [string]$TunnelConfig = "$env:USERPROFILE\.cloudflared\config.yml",
    [string]$TunnelService = 'cloudflared-novel-bot',
    [string]$TaskName = 'Bot Control Panel',
    [string]$OldTaskName = 'Bot Control Agent'
)
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$user = "$env:USERDOMAIN\$env:USERNAME"
if (-not $PublicUrl) { $PublicUrl = if ($TunnelHostname) { "https://$TunnelHostname" } else { 'https://winksleftnut.men' } }

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "Run this from an elevated PowerShell (right-click PowerShell > Run as administrator)."
}

$node = 'C:\Program Files\nodejs\node.exe'
if (-not (Test-Path $node)) { $node = (Get-Command node -ErrorAction Stop).Source }
$nodeVersion = & $node --version
if ([int]($nodeVersion.TrimStart('v').Split('.')[0]) -lt 22) { throw "Bot Control needs Node.js 22 or newer (found $nodeVersion)." }
Write-Host "Node.js $nodeVersion"

# ---- 1. build --------------------------------------------------------------------------------------------------------
Set-Location $here
if (-not $SkipBuild) {
    Write-Host "Installing packages and building ..."
    & npm.cmd install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm install failed." }
    & npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw "npm run build failed." }
}
if (-not (Test-Path "$here\build\server.mjs") -or -not (Test-Path "$here\dist\index.html")) {
    throw "The app isn't built yet: run without -SkipBuild."
}

# ---- 2. .env ---------------------------------------------------------------------------------------------------------
$envFile = Join-Path $here '.env'
function Get-EnvValue([string[]]$Lines, [string]$Key) {
    $line = $Lines | Where-Object { $_ -match "^\s*$Key\s*=" } | Select-Object -First 1
    if (-not $line) { return '' }
    return ($line -split '=', 2)[1].Trim().Trim('"').Trim("'")
}
if (-not (Test-Path $envFile)) {
    $novel = if (Test-Path $NovelEnv) { Get-Content $NovelEnv } else { @() }
    $clientId = Get-EnvValue $novel 'DISCORD_CLIENT_ID'
    $clientSecret = Get-EnvValue $novel 'DISCORD_CLIENT_SECRET'
    $owners = Get-EnvValue $novel 'OWNER_IDS'
    $hookSecret = (& $node -e "console.log(require('crypto').randomBytes(24).toString('hex'))").Trim()
    $lines = @(
        "# Bot Control settings. Keep this file private. After changing it, run .\restart.ps1",
        "PUBLIC_URL=$PublicUrl",
        "PORT=$Port",
        "HOST=127.0.0.1",
        "",
        "# Discord login: the 048 bot's Discord app. The two values below were copied from Novel's .env: replace them with",
        "# the 048 app's client ID and secret. Redirect URL in the Discord developer portal: $PublicUrl/auth/callback",
        "DISCORD_CLIENT_ID=$clientId",
        "DISCORD_CLIENT_SECRET=$clientSecret",
        "# Discord user IDs that are always owners, comma separated",
        "OWNER_IDS=$owners",
        "",
        "# GitHub: a token (fine-grained, Contents: read; Webhooks: write to set up deploy on push) for private repos",
        "GITHUB_TOKEN=",
        "GITHUB_WEBHOOK_SECRET=$hookSecret"
    )
    [IO.File]::WriteAllLines($envFile, $lines)
    Write-Host "Created .env (Discord login and OWNER_IDS copied from $NovelEnv)." -ForegroundColor Cyan
    if (-not $clientSecret) { Write-Host "  DISCORD_CLIENT_SECRET is empty: fill it in, or nobody can log in." -ForegroundColor Yellow }
    if (-not $owners) { Write-Host "  OWNER_IDS is empty: add your Discord user ID." -ForegroundColor Yellow }
} else {
    Write-Host ".env already exists: left as it is."
}
# Only administrators, SYSTEM and this user can read it
& icacls $envFile /inheritance:r /grant:r "*S-1-5-32-544:F" "*S-1-5-18:F" "${user}:F" | Out-Null
$envPort = Get-EnvValue (Get-Content $envFile) 'PORT'
if ($envPort) { $Port = [int]$envPort }

# ---- 3. old agent ----------------------------------------------------------------------------------------------------
if (Get-ScheduledTask -TaskName $OldTaskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $OldTaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $OldTaskName -Confirm:$false
    Write-Host "Removed the old '$OldTaskName' task."
}
Get-CimInstance Win32_Process | Where-Object {
    ($_.Name -eq 'powershell.exe' -and $_.CommandLine -like '*run-agent.ps1*') -or ($_.Name -eq 'node.exe' -and $_.CommandLine -like "*$here\agent\agent.js*")
} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

# ---- 4. scheduled task -----------------------------------------------------------------------------------------------
$runner = Join-Path $here 'run-panel.ps1'
$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$runner`"" -WorkingDirectory $here
$boot = New-ScheduledTaskTrigger -AtStartup
$everyMin = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -DontStopOnIdleEnd
$reg = @{ TaskName = $TaskName; Action = $action; Trigger = @($boot, $everyMin); Settings = $settings; Force = $true
          Description = "Bot Control: the website for starting, stopping and updating the bots ($PublicUrl). Folder: $here" }

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $TaskName }
Get-CimInstance Win32_Process | Where-Object {
    ($_.Name -eq 'powershell.exe' -and $_.CommandLine -like "*$runner*") -or ($_.Name -eq 'node.exe' -and $_.CommandLine -like "*$here\build\server.mjs*")
} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

if ($UsePassword) {
    $cred = Get-Credential -UserName $user -Message "Windows password for $user, so Bot Control runs while you're signed out"
    if (-not $cred) { throw "Cancelled." }
    Register-ScheduledTask @reg -User $user -Password $cred.GetNetworkCredential().Password -RunLevel Highest | Out-Null
} else {
    $p = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Highest
    Register-ScheduledTask @reg -Principal $p | Out-Null
}
Start-ScheduledTask -TaskName $TaskName

$up = $false
for ($i = 0; $i -lt 30 -and -not $up; $i++) {
    Start-Sleep -Seconds 1
    try { $r = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/api/me" -TimeoutSec 3 -ErrorAction Stop } catch { $r = $_.Exception.Response }
    if ($r -and [int]$r.StatusCode -eq 401) { $up = $true }
}
if ($up) {
    Write-Host "Bot Control is running on 127.0.0.1:$Port (task '$TaskName'). Log: $here\logs\panel.log" -ForegroundColor Green
} else {
    Write-Host "Bot Control didn't answer on 127.0.0.1:$Port within 30 seconds. See $here\logs\panel.log" -ForegroundColor Yellow
}

# ---- 5. tunnel -------------------------------------------------------------------------------------------------------
if ($TunnelHostname) {
    if (-not (Test-Path $TunnelConfig)) { throw "Tunnel config not found: $TunnelConfig" }
    $cloudflared = 'C:\Program Files (x86)\cloudflared\cloudflared.exe'
    if (-not (Test-Path $cloudflared)) { $cloudflared = (Get-Command cloudflared -ErrorAction Stop).Source }
    $cfg = [string[]](Get-Content $TunnelConfig)
    $service = "http://127.0.0.1:$Port"

    # Take out the old agent entry (and its "Bot Control" comment) and any entry for our hostname
    $out = New-Object System.Collections.Generic.List[string]
    $i = 0
    while ($i -lt $cfg.Count) {
        $m = [regex]::Match($cfg[$i], '^\s*-\s*hostname:\s*(\S+)\s*$')
        if ($m.Success -and @($OldHostname, $TunnelHostname) -contains $m.Groups[1].Value) {
            while ($out.Count -gt 0 -and $out[$out.Count - 1] -match '^\s*#.*Bot Control') { $out.RemoveAt($out.Count - 1) }
            $i++
            while ($i -lt $cfg.Count -and $cfg[$i] -match '^\s{4,}\S') { $i++ }
            while ($i -lt $cfg.Count -and $cfg[$i].Trim() -eq '') { $i++ }
            continue
        }
        $out.Add($cfg[$i])
        $i++
    }
    # Put ours just above the catch-all rule and the comments that go with it
    $catchAll = -1
    for ($j = 0; $j -lt $out.Count; $j++) { if ($out[$j] -match '^\s*-\s*service:\s*http_status') { $catchAll = $j; break } }
    if ($catchAll -lt 0) { throw "Couldn't find the catch-all '- service: http_status:404' rule in $TunnelConfig" }
    while ($catchAll -gt 0 -and $out[$catchAll - 1] -match '^\s*#') { $catchAll-- }
    $block = @(
        "  # Bot Control: the website that manages the bots (Node.js on 127.0.0.1:$Port)",
        "  - hostname: $TunnelHostname",
        "    service: $service",
        "    originRequest:",
        "      connectTimeout: 10s",
        ""
    )
    $out.InsertRange($catchAll, [string[]]$block)

    Copy-Item $TunnelConfig "$TunnelConfig.bak" -Force
    [IO.File]::WriteAllLines($TunnelConfig, $out.ToArray(), (New-Object Text.UTF8Encoding $false))
    & $cloudflared tunnel --config $TunnelConfig ingress validate
    if ($LASTEXITCODE -ne 0) {
        Copy-Item "$TunnelConfig.bak" $TunnelConfig -Force
        throw "cloudflared didn't accept the new config; the old one is back."
    }
    Write-Host "Tunnel config: $TunnelHostname -> $service (previous config saved as config.yml.bak)"

    $tunnelId = ((Get-Content $TunnelConfig | Where-Object { $_ -match '^\s*tunnel:' } | Select-Object -First 1) -split ':', 2)[1].Trim()
    & $cloudflared tunnel route dns $tunnelId $TunnelHostname
    if ($LASTEXITCODE -ne 0) {
        Write-Host "Couldn't create the DNS record for $TunnelHostname. If something else uses that address on Cloudflare" -ForegroundColor Yellow
        Write-Host "(a Worker custom domain or another record), remove it and run:  cloudflared tunnel route dns $tunnelId $TunnelHostname" -ForegroundColor Yellow
    }
    Restart-Service -Name $TunnelService
    Write-Host "Restarted $TunnelService. Bot Control: $PublicUrl" -ForegroundColor Green
}
