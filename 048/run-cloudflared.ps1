$cfExe = 'C:\discord-bot\cloudflared.exe'
$config = "$env:USERPROFILE\.cloudflared\config.yml"

while ($true) {
    & $cfExe tunnel --config $config run 2>&1
    Write-Host "[$(Get-Date -Format 'u')] cloudflared exited, restarting in 10s..."
    Start-Sleep 10
}
