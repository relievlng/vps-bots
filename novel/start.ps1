# Starts the bot and the settings website as hidden background processes.
# Logs: logs\bot.log, logs\website.log   Stop with: .\stop.ps1
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$python = if ($env:BOT_PYTHON) { $env:BOT_PYTHON }
          elseif (Test-Path "venv\Scripts\python.exe") { "venv\Scripts\python.exe" }
          elseif (Test-Path "C:\Python312\python.exe") { "C:\Python312\python.exe" }
          else { "python" }

New-Item -ItemType Directory -Force logs | Out-Null
& "$PSScriptRoot\stop.ps1" -Quiet

function Start-Part($name, $script) {
    $p = Start-Process -FilePath $python -ArgumentList "-u", $script -WorkingDirectory $PSScriptRoot `
        -RedirectStandardOutput "logs\$name.out.log" -RedirectStandardError "logs\$name.log" -WindowStyle Hidden -PassThru
    $p.Id | Out-File "logs\$name.pid" -Encoding ascii
    Write-Host "Started $name (PID $($p.Id))"
}

Start-Part "bot" "bot.py"
Start-Sleep -Seconds 3   # let the bot open its internal API first
Start-Part "website" "website\app.py"
