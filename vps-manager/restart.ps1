# Restarts Bot Control, for example after editing .env or bots.json's paths. The bots keep running.
# Run from an elevated PowerShell:  .\restart.ps1        Keep this file plain ASCII.
param([string]$TaskName = 'Bot Control Panel')
$ErrorActionPreference = 'Stop'
$server = "$PSScriptRoot\build\server.mjs"
Stop-ScheduledTask -TaskName $TaskName
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*$PSScriptRoot\run-panel.ps1*" -or ($_.Name -eq 'node.exe' -and $_.CommandLine -like "*$server*") } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-ScheduledTask -TaskName $TaskName
$port = 8095
$line = Get-Content "$PSScriptRoot\.env" -ErrorAction SilentlyContinue | Where-Object { $_ -match '^\s*PORT\s*=' } | Select-Object -First 1
if ($line) { $port = [int](($line -split '=', 2)[1].Trim()) }
for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 1
    try {
        $r = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/api/me" -TimeoutSec 3 -ErrorAction Stop
    } catch {
        $r = $_.Exception.Response
    }
    if ($r -and [int]$r.StatusCode -eq 401) { Write-Host "Bot Control is running again on port $port." -ForegroundColor Green; exit 0 }
}
Write-Host "Bot Control didn't answer within 30 seconds. See $PSScriptRoot\logs\panel.log" -ForegroundColor Yellow
exit 1
