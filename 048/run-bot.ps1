# Keeps the bot running: restarts it 10 seconds after it stops or crashes.
# Output goes to logs\bot.log in this folder.
$ErrorActionPreference = 'Continue'
Set-Location -Path $PSScriptRoot
New-Item -ItemType Directory -Force -Path "$PSScriptRoot\logs" | Out-Null
$log = "$PSScriptRoot\logs\bot.log"
$node = (Get-Command node).Source

while ($true) {
    # Keep the log from growing forever (rotate at 5 MB).
    if ((Test-Path $log) -and (Get-Item $log).Length -gt 5MB) {
        Move-Item -Force $log "$log.old"
    }
    Add-Content -Path $log -Value "`n===== Starting bot at $(Get-Date -Format s) ====="
    cmd /c "`"$node`" src\index.js >> `"$log`" 2>&1"
    Add-Content -Path $log -Value "===== Bot stopped (exit code $LASTEXITCODE) at $(Get-Date -Format s), restarting in 10s ====="
    Start-Sleep -Seconds 10
}
