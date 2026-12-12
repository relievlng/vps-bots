# Keeps the Da Trenches bots (Da Trenches + Da Trenches Staff, one program) running: restarts them 10 seconds after
# they stop or crash. Started at boot by the "DaTrenchesBots" scheduled task. Output goes to logs\bot.log in this folder.
$ErrorActionPreference = 'Continue'
Set-Location -Path $PSScriptRoot   # the bots read .env, data\ and assets\ from this folder
New-Item -ItemType Directory -Force -Path "$PSScriptRoot\logs" | Out-Null
$log = "$PSScriptRoot\logs\bot.log"
$node = 'C:\Program Files\nodejs\node.exe'
if (-not (Test-Path $node)) { $node = (Get-Command node).Source }

while ($true) {
    # Keep the log from growing forever (rotate at 5 MB).
    if ((Test-Path $log) -and (Get-Item $log).Length -gt 5MB) {
        Move-Item -Force $log "$log.old"
    }
    Add-Content -Path $log -Value "`n===== Starting the bots at $(Get-Date -Format s) ====="
    cmd /c "`"$node`" src\index.js >> `"$log`" 2>&1"
    Add-Content -Path $log -Value "===== Bots stopped (exit code $LASTEXITCODE) at $(Get-Date -Format s), restarting in 10s ====="
    Start-Sleep -Seconds 10
}
