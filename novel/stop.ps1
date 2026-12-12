param([switch]$Quiet)
Set-Location $PSScriptRoot
foreach ($name in "website", "bot") {
    $pidFile = "logs\$name.pid"
    if (-not (Test-Path $pidFile)) { continue }
    $id = [int](Get-Content $pidFile)
    $proc = Get-Process -Id $id -ErrorAction SilentlyContinue
    if ($proc -and $proc.ProcessName -like "python*") {
        Stop-Process -Id $id -Force
        if (-not $Quiet) { Write-Host "Stopped $name (PID $id)" }
    }
    Remove-Item $pidFile -ErrorAction SilentlyContinue
}
