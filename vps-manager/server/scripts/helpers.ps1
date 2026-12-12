# Helper functions for the start / stop / restart snippets in bots.json. The panel loads this file before running
# a snippet, inside the bot's folder. Keep this file plain ASCII: Windows PowerShell 5.1 reads it in the ANSI code page.

# The panel's process lister (BOTCONTROL_PROCSNAP, compiled from ProcSnap.cs) reads the process list in a few ms;
# WMI (Get-CimInstance) takes 100+ ms per call and keeps the WMI service busy. Same property names either way.
$script:BotControlFastList = $false
if ($env:BOTCONTROL_PROCSNAP -and (Test-Path -LiteralPath $env:BOTCONTROL_PROCSNAP)) {
    try { [void][Reflection.Assembly]::LoadFrom($env:BOTCONTROL_PROCSNAP); $script:BotControlFastList = $true } catch { }
}
function Get-AllProcesses {
    if ($script:BotControlFastList) {
        try { return [BotControl.ProcSnap]::List() } catch { }
    }
    return Get-CimInstance Win32_Process
}

# Every process under the given root PIDs (children first, roots last). A "child" created before its parent is a
# reused PID, not a real child, so it is left alone.
function Get-ProcessTreeIds {
    param([int[]]$RootIds, $All = @(Get-AllProcesses))
    $byParent = @{}
    foreach ($p in $All) {
        if (-not $byParent.ContainsKey([int]$p.ParentProcessId)) { $byParent[[int]$p.ParentProcessId] = @() }
        $byParent[[int]$p.ParentProcessId] += $p
    }
    $byId = @{}; foreach ($p in $All) { $byId[[int]$p.ProcessId] = $p }
    $order = New-Object System.Collections.Generic.List[int]
    $seen = @{}
    function Visit([int]$id) {
        if ($seen.ContainsKey($id)) { return }
        $seen[$id] = $true
        $me = $byId[$id]
        foreach ($c in @($byParent[$id])) {
            if (-not $c) { continue }
            if ($me -and $c.CreationDate -and $me.CreationDate -and $c.CreationDate -lt $me.CreationDate) { continue }
            Visit ([int]$c.ProcessId)
        }
        $order.Add($id)
    }
    foreach ($r in $RootIds) { Visit $r }
    return $order
}

# Stops every process matching all of the given filters, together with everything it started.
#   Stop-ProcessTree -CommandLine '*C:\discord-bot\run-bot.ps1*'
#   Stop-ProcessTree -Exe 'C:\server\FXServer.exe'
function Stop-ProcessTree {
    param([string]$CommandLine, [string]$Name, [string]$Exe, [string]$ParentCommandLine)
    if (-not ($CommandLine -or $Name -or $Exe -or $ParentCommandLine)) { throw "Stop-ProcessTree needs a filter" }
    $all = @(Get-AllProcesses)
    $byId = @{}; foreach ($p in $all) { $byId[[int]$p.ProcessId] = $p }
    $roots = @($all | Where-Object {
        $_.ProcessId -ne $PID -and
        (-not $Name -or $_.Name -eq $Name) -and
        (-not $Exe -or $_.ExecutablePath -eq $Exe) -and
        (-not $CommandLine -or $_.CommandLine -like $CommandLine) -and
        (-not $ParentCommandLine -or ($byId[[int]$_.ParentProcessId] -and $byId[[int]$_.ParentProcessId].CommandLine -like $ParentCommandLine))
    })
    if (-not $roots.Count) { Write-Output "Nothing running that matches."; return 0 }
    $ids = Get-ProcessTreeIds -RootIds ($roots | ForEach-Object { [int]$_.ProcessId }) -All $all
    $n = 0
    foreach ($id in $ids) {
        if ($id -eq $PID) { continue }
        $p = $byId[$id]
        try {
            Stop-Process -Id $id -Force -ErrorAction Stop
            $n++
            Write-Output ("  stopped {0} (PID {1})" -f $(if ($p) { $p.Name } else { '?' }), $id)
        } catch { }
    }
    Write-Output "Stopped $n process(es)."
    return $n
}

function Test-ProcessRunning {
    param([string]$CommandLine, [string]$Name, [string]$Exe)
    $found = @(Get-AllProcesses | Where-Object {
        $_.ProcessId -ne $PID -and
        (-not $Name -or $_.Name -eq $Name) -and
        (-not $Exe -or $_.ExecutablePath -eq $Exe) -and
        (-not $CommandLine -or $_.CommandLine -like $CommandLine)
    })
    return [bool]$found.Count
}

# Waits up to $Seconds for $Test to return true.
function Wait-Until {
    param([scriptblock]$Test, [int]$Seconds = 30, [string]$What = "it")
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        if (& $Test) { Write-Output "$What is up."; return $true }
        Start-Sleep -Milliseconds 750
    }
    Write-Output "$What didn't come up within $Seconds s; check the logs."
    return $false
}

# Bots that run from a scheduled task with a keep-running loop (run-bot.ps1 style).
# Start: enable the task (so it also starts with Windows again) and run it.
function Start-BotTask {
    param([Parameter(Mandatory)][string]$TaskName)
    $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
    if ($t.State -eq 'Disabled') { Enable-ScheduledTask -TaskName $TaskName | Out-Null; Write-Output "Enabled task '$TaskName'." }
    if ((Get-ScheduledTask -TaskName $TaskName).State -eq 'Running') { Write-Output "Task '$TaskName' is already running."; return }
    Start-ScheduledTask -TaskName $TaskName
    Write-Output "Started task '$TaskName'."
}

# Stops a keep-running loop and everything it started. The tree is stopped BEFORE the task: stopping the task ends
# only the loop's own PowerShell, and the program it started (cmd + node) would keep running, no longer findable by
# the loop's command line. -Orphans matches leftovers from an earlier stop, e.g. '*C:\discord-bot\logs\bot.log*'.
function Stop-LoopTree {
    param([Parameter(Mandatory)][string]$TaskName, [string]$Script, [string]$Orphans)
    if ($Script) { [void](Stop-ProcessTree -CommandLine "*$Script*") }
    if ($Orphans) { [void](Stop-ProcessTree -CommandLine $Orphans) }
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    for ($i = 0; $i -lt 20 -and (Get-ScheduledTask -TaskName $TaskName).State -eq 'Running'; $i++) { Start-Sleep -Milliseconds 250 }
}

# Stop: disable the task (so it stays off, reboots included, until started from the panel), then stop the loop and
# everything it started.
function Stop-BotTask {
    param([Parameter(Mandatory)][string]$TaskName, [string]$Script, [string]$Orphans)
    $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
    if ($t.State -ne 'Disabled') { Disable-ScheduledTask -TaskName $TaskName | Out-Null; Write-Output "Disabled task '$TaskName' so it stays stopped." }
    Stop-LoopTree -TaskName $TaskName -Script $Script -Orphans $Orphans
}

# Restart for bots run by a scheduled task with a keep-running loop: stop the loop and everything it started, then
# start the task again straight away (Restart-LoopChild waits for the loop's own delay, usually 10 s).
# Leaves the task enabled, so it still starts with Windows.
function Restart-BotTask {
    param([Parameter(Mandatory)][string]$TaskName, [Parameter(Mandatory)][string]$Script, [string]$Orphans)
    $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
    if ($t.State -eq 'Disabled') { Enable-ScheduledTask -TaskName $TaskName | Out-Null; Write-Output "Enabled task '$TaskName'." }
    Stop-LoopTree -TaskName $TaskName -Script $Script -Orphans $Orphans
    Start-ScheduledTask -TaskName $TaskName
    Write-Output "Started task '$TaskName' again."
}

# Restart for keep-running loops: stop just the program (matched by its wrapper's log/command line); the loop starts
# it again. If the loop itself isn't running, start the task instead.
function Restart-LoopChild {
    param([Parameter(Mandatory)][string]$TaskName, [Parameter(Mandatory)][string]$Script,
          [Parameter(Mandatory)][string]$ChildParentCommandLine, [string]$ChildName = 'node.exe', [int]$LoopDelay = 10)
    if (-not (Test-ProcessRunning -CommandLine "*$Script*" -Name 'powershell.exe')) {
        Write-Output "The keep-running loop isn't running; starting the task."
        Start-BotTask -TaskName $TaskName
        return
    }
    [void](Stop-ProcessTree -Name $ChildName -ParentCommandLine $ChildParentCommandLine)
    Write-Output "The loop starts it again in about $LoopDelay s."
}

# Runs a program for a console command and passes its output (stdout and stderr) through as plain lines.
function Invoke-Native {
    param([Parameter(Mandatory)][string]$FilePath, [string[]]$Arguments = @(), [int[]]$OkCodes = @(0))
    $ErrorActionPreference = 'Continue'   # pip, npm and git write warnings and progress on stderr
    & $FilePath @Arguments 2>&1 | ForEach-Object { "$_" }
    if ($OkCodes -notcontains $LASTEXITCODE) { throw "$([IO.Path]::GetFileNameWithoutExtension($FilePath)) exited with code $LASTEXITCODE" }
}
