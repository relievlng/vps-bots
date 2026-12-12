# Run this once to install cloudflared and connect your domain.
# Step 1: Run this script as Administrator in PowerShell
# Step 2: A browser window opens — log in to your Cloudflare account
# Step 3: Come back here, the tunnel finishes setting up automatically

$ErrorActionPreference = 'Stop'
$botDir = 'C:\discord-bot'
$cfExe = "$botDir\cloudflared.exe"
$tunnelName = '048-verify'
$domain = 'verify.mimilost18k.online'   # subdomain the verify page will be at
$localUrl = 'http://localhost:3001'

# 1. Download cloudflared if not already present
if (-not (Test-Path $cfExe)) {
    Write-Host "Downloading cloudflared..." -ForegroundColor Cyan
    $url = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'
    Invoke-WebRequest -Uri $url -OutFile $cfExe -UseBasicParsing
}
Write-Host "cloudflared version: $(& $cfExe --version 2>&1)" -ForegroundColor Green

# 2. Log in to Cloudflare (opens the browser)
Write-Host "`nOpening Cloudflare login..." -ForegroundColor Cyan
& $cfExe login

# 3. Create the named tunnel
Write-Host "`nCreating tunnel '$tunnelName'..." -ForegroundColor Cyan
& $cfExe tunnel create $tunnelName

# 4. Get the tunnel ID
$tunnelId = (& $cfExe tunnel list --output json 2>$null | ConvertFrom-Json | Where-Object name -eq $tunnelName).id
if (-not $tunnelId) { throw "Could not find tunnel '$tunnelName' — did login succeed?" }
Write-Host "Tunnel ID: $tunnelId" -ForegroundColor Green

# 5. Write the tunnel config
$configDir = "$env:USERPROFILE\.cloudflared"
New-Item -ItemType Directory -Force -Path $configDir | Out-Null
$config = @"
tunnel: $tunnelId
credentials-file: $configDir\$tunnelId.json

ingress:
  - hostname: $domain
    service: $localUrl
  - service: http_status:404
"@
$config | Out-File -FilePath "$configDir\config.yml" -Encoding utf8
Write-Host "Config written to $configDir\config.yml" -ForegroundColor Green

# 6. Add the DNS route (points verify.mimilost18k.online → tunnel)
Write-Host "`nCreating DNS record for $domain..." -ForegroundColor Cyan
& $cfExe tunnel route dns $tunnelName $domain

# 7. Install as a Windows service so it starts at boot
Write-Host "`nInstalling cloudflared as a Windows service..." -ForegroundColor Cyan
& $cfExe service install

# 8. Start the service
Start-Service cloudflared
Write-Host "`nDone! The tunnel is running." -ForegroundColor Green
Write-Host "Verify page will be live at: https://$domain" -ForegroundColor Green
Write-Host "`nNow update C:\discord-bot\.env:" -ForegroundColor Yellow
Write-Host "  VERIFY_URL=https://$domain" -ForegroundColor Yellow
Write-Host "Then restart the bot: restart the DiscordBot scheduled task." -ForegroundColor Yellow
