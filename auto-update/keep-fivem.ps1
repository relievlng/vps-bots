<#
  Starts txAdmin (C:\server\FXServer.exe) if it isn't running. txAdmin then starts the game
  server itself (its Autostart setting, on by default).

  The "Keep txAdmin Running" scheduled task runs this at startup and every minute, so txAdmin
  comes back within a minute after a crash, a reboot, or its window being closed.

  Stopping the game server from the txAdmin web panel is fine: txAdmin itself keeps running,
  so this leaves it alone. To shut txAdmin down for good, disable the task first:
      Disable-ScheduledTask -TaskName "Keep txAdmin Running"
#>
param([string]$FXServer = "C:\server\FXServer.exe")

$log = Join-Path $PSScriptRoot "keep-alive.log"
function Write-Log([string]$Message) {
    if ((Test-Path $log) -and (Get-Item $log).Length -gt 1MB) { Move-Item $log "$log.old" -Force }
    Add-Content -Path $log -Value ("{0}  {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message) -Encoding UTF8
}

# Anything still running from that FXServer.exe (txAdmin, or a game server it left behind)
# counts as running: never start a second copy that would fight it for the ports.
$running = @(Get-CimInstance Win32_Process -Filter "Name='FXServer.exe'" | Where-Object { $_.ExecutablePath -eq $FXServer })
if ($running.Count) { exit 0 }

try {
    $p = Start-Process -FilePath $FXServer -WorkingDirectory (Split-Path $FXServer) -WindowStyle Minimized -PassThru
    Write-Log "txAdmin wasn't running; started it (pid $($p.Id))"
} catch {
    Write-Log "txAdmin wasn't running and couldn't be started: $($_.Exception.Message)"
    exit 1
}
