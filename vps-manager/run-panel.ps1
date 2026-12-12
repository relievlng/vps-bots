# Keeps Bot Control running: starts it again 5 seconds after it stops or crashes.
# Started at boot by the "Bot Control Panel" scheduled task (install.ps1). Output: logs\panel.log in this folder.
# Keep this file plain ASCII: Windows PowerShell 5.1 reads it in the ANSI code page.
$ErrorActionPreference = 'Continue'
Set-Location -Path $PSScriptRoot
New-Item -ItemType Directory -Force -Path "$PSScriptRoot\logs" | Out-Null
$log = "$PSScriptRoot\logs\panel.log"
$server = "$PSScriptRoot\build\server.mjs"
$node = 'C:\Program Files\nodejs\node.exe'
if (-not (Test-Path $node)) { $node = (Get-Command node).Source }

# A copy left over from before (for example after the task was stopped) would keep the port: stop it first
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like "*$server*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

while ($true) {
    if ((Test-Path $log) -and (Get-Item $log).Length -gt 5MB) { Move-Item -Force $log "$log.old" }
    Add-Content -Path $log -Value "`n===== Starting Bot Control at $(Get-Date -Format s) ====="
    cmd /c "`"$node`" `"$server`" >> `"$log`" 2>&1"
    Add-Content -Path $log -Value "===== Stopped (exit code $LASTEXITCODE) at $(Get-Date -Format s), starting again in 5s ====="
    Start-Sleep -Seconds 5
}
