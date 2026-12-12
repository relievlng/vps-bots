# Discord Rich Presence - shows a "Watching ..." card with a timer and button on YOUR
# Discord profile. Run it on the PC where the Discord desktop app is open.
# Start it with Start-Presence.bat (double-click). Nothing to install.

# ============================ YOUR SETTINGS ============================

# Application ID from discord.com/developers/applications
$ClientId   = '1575101362956402798'

# Activity type: 3 = Watching, 0 = Playing, 2 = Listening to, 5 = Competing in
$Type       = 3

# Optional text lines under the title (2-128 chars each, or leave empty string)
$Details    = ''
$State      = ''

# Big picture: an https:// image link or an Art Asset name. Uses the server icon; if the
# icon changes, update the link. Attachment links (?ex=...) expire after 24h - avoid those.
$LargeImage = 'https://cdn.discordapp.com/icons/1567863065423126640/5da8aed536e3db2f8e56971d3650fbb7.png?size=512'
$LargeText  = '048'

# Up to 2 buttons. Label: 1-32 characters. Link must start with https://
$Buttons = @(
    @{ label = 'join'; url = 'https://discord.gg/048bypass' }
)

# Show a timer counting up from when you start this
$ShowTimer  = $true

# =======================================================================

$ErrorActionPreference = 'Stop'
$LogFile = Join-Path $PSScriptRoot 'presence.log'
$script:lastLogged = ''

function Say {
    param([string]$msg, [string]$color = 'Gray')
    Write-Host $msg -ForegroundColor $color
    if ($msg -ne $script:lastLogged) {
        Add-Content -Path $LogFile -Value ('{0:yyyy-MM-dd HH:mm:ss}  {1}' -f (Get-Date), $msg)
        $script:lastLogged = $msg
    }
}

function Send-Frame {
    param($pipe, [int]$op, $obj)
    $body = [Text.Encoding]::UTF8.GetBytes(($obj | ConvertTo-Json -Depth 10 -Compress))
    $head = New-Object byte[] 8
    [BitConverter]::GetBytes([int32]$op).CopyTo($head, 0)
    [BitConverter]::GetBytes([int32]$body.Length).CopyTo($head, 4)
    $pipe.Write($head, 0, 8)
    $pipe.Write($body, 0, $body.Length)
    $pipe.Flush()
}

function Read-Exact {
    param($pipe, [int]$count)
    $buf = New-Object byte[] $count
    $got = 0
    while ($got -lt $count) {
        $n = $pipe.Read($buf, $got, $count - $got)
        if ($n -le 0) { throw 'Discord closed the connection' }
        $got += $n
    }
    , $buf
}

function Read-Frame {
    param($pipe)
    $head = Read-Exact $pipe 8
    $op  = [BitConverter]::ToInt32($head, 0)
    $len = [BitConverter]::ToInt32($head, 4)
    $data = $null
    if ($len -gt 0) {
        $data = [Text.Encoding]::UTF8.GetString((Read-Exact $pipe $len)) | ConvertFrom-Json
    }
    [pscustomobject]@{ op = $op; data = $data }
}

function Connect-Discord {
    for ($i = 0; $i -le 9; $i++) {
        $p = New-Object System.IO.Pipes.NamedPipeClientStream('.', "discord-ipc-$i", [System.IO.Pipes.PipeDirection]::InOut)
        try { $p.Connect(1000); return $p } catch { $p.Dispose() }
    }
    return $null
}

# --- validate settings ---
if ($ClientId -notmatch '^\d{15,22}$') {
    Say 'Paste your Application ID into $ClientId in presence.ps1.' 'Yellow'
    exit 1
}

$useButtons = @()
foreach ($b in $Buttons) {
    if ($b.url -match 'YOUR-INVITE') {
        Say 'Replace YOUR-INVITE-HERE with your real invite link in presence.ps1.' 'Yellow'
        continue
    }
    if ($b.url -notmatch '^https://') {
        Say 'Button link must start with https://' 'Yellow'
        continue
    }
    $useButtons += @{ label = [string]$b.label; url = [string]$b.url }
}

if ($LargeImage.Length -gt 256) {
    Say 'Image link is too long - use an Art Asset name instead. Showing no picture.' 'Yellow'
    $LargeImage = ''
}

# --- build activity ---
$activity = @{ type = [int]$Type }
if ($ShowTimer) { $activity.timestamps = @{ start = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() } }
if ($Details)   { $activity.details = $Details }
if ($State)     { $activity.state   = $State   }

$assets = @{}
if ($LargeImage)              { $assets.large_image = $LargeImage }
if ($LargeImage -and $LargeText) { $assets.large_text  = $LargeText  }
if ($assets.Count)            { $activity.assets    = $assets      }
if ($useButtons.Count)        { $activity.buttons   = @($useButtons | Select-Object -First 2) }

Say 'Presence is running. Keep this window open to keep your status; close it to clear it.' 'Cyan'

while ($true) {
    $pipe = Connect-Discord
    if (-not $pipe) {
        Say 'Waiting for the Discord desktop app to be open...'
        Start-Sleep -Seconds 10
        continue
    }
    try {
        Send-Frame $pipe 0 @{ v = 1; client_id = $ClientId }
        $ready = Read-Frame $pipe
        if ($ready.op -eq 2 -or $ready.data.evt -ne 'READY') {
            Say ('Discord refused the connection: ' + $ready.data.message + '. Check the Application ID.') 'Red'
            exit 1
        }
        Send-Frame $pipe 1 @{
            cmd  = 'SET_ACTIVITY'
            args = @{ pid = $PID; activity = $activity }
            nonce = [guid]::NewGuid().ToString()
        }
        $res = Read-Frame $pipe
        if ($res.data.evt -eq 'ERROR') {
            Say ('Discord rejected the status: ' + $res.data.data.message) 'Red'
            exit 1
        }
        Say ('Status is live on ' + $ready.data.data.user.username + "'s profile.") 'Green'
        while ($true) {
            $f = Read-Frame $pipe
            if ($f.op -eq 3)     { Send-Frame $pipe 4 $f.data }
            elseif ($f.op -eq 2) { throw 'Discord closed the connection' }
        }
    } catch {
        Say ('Lost Discord (' + $_.Exception.Message + '). Retrying in 10 seconds...')
    } finally {
        $pipe.Dispose()
    }
    Start-Sleep -Seconds 10
}
