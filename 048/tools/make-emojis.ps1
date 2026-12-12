# Draws the bot's custom emoji icons (128x128 PNGs, black-and-white gradient style) into assets\emojis.
# The bot uploads them as application emojis on startup.
# Usage: powershell -File tools\make-emojis.ps1 [-Sheet preview.png]
param(
    [string]$Out = (Join-Path $PSScriptRoot '..\assets\emojis'),
    [string]$Sheet
)
Add-Type -AssemblyName System.Drawing

# name = Segoe MDL2 Assets glyph code, or plain text
$icons = [ordered]@{
    join = 0xE8FA; leave = 0xE77B; verified = 0xE73E; failed = 0xE711; shield = 0xEA18
    member = 0xE77B; roles = 0xE8EC; nickname = 0xE70F; avatar = 0xE722; message = 0xE8BD
    edit = 0xE70F; delete = 0xE74D; purge = 0xE894; ghost = 0xE8C9; ban = 0xE8F8
    unban = 0xE785; kick = 0xE7E8; timeout = 0xE916; automod = 0xE945; mod = 0xE7EF
    voice_join = 0xE767; voice_leave = 0xE74F; voice_move = 0xE8AB; mic = 0xE720; deafen = 0xE7F6
    stream = 0xE7F4; camera = 0xE714; server = 0xE713; channel = '#'; invite = 0xE71B
    emoji = 0xE76E; webhook = 0xE909; thread = 0xE8F2; event = 0xE787; boost = 0xE735
    warning = 0xE7BA; info = 0xE946; id = 'ID'; calendar = 0xE787; clock = 0xE823
    history = 0xE81C; key = 0xE8D7; link = 0xE71B; badge = 0xE734; bot = 0xE99A
    lock = 0xE72E; pin = 0xE718; attach = 0xE723; people = 0xE716; logs = 0xE7C3
}

function New-RoundedPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
    $p = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $r * 2
    $p.AddArc($x, $y, $d, $d, 180, 90)
    $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $p.CloseFigure()
    return $p
}

function Get-Color([string]$hex) { [System.Drawing.ColorTranslator]::FromHtml($hex) }

New-Item -ItemType Directory -Force -Path $Out | Out-Null
$size = 128
$fmt = New-Object System.Drawing.StringFormat
$fmt.Alignment = 'Center'; $fmt.LineAlignment = 'Center'
$full = New-Object System.Drawing.RectangleF 0, 0, $size, $size

foreach ($name in $icons.Keys) {
    $glyph = $icons[$name]
    $bmp = New-Object System.Drawing.Bitmap $size, $size
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = 'AntiAlias'
    $g.TextRenderingHint = 'AntiAliasGridFit'
    $g.Clear([System.Drawing.Color]::Transparent)

    # Background: charcoal fading to black, top-left to bottom-right.
    $path = New-RoundedPath 4 4 120 120 30
    $bg = New-Object System.Drawing.Drawing2D.LinearGradientBrush($full, (Get-Color '#5C5C5C'), (Get-Color '#050505'), 45)
    $g.FillPath($bg, $path)

    # Thin rim: bright at the top, fading out toward the bottom.
    $rimBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($full, (Get-Color '#E6E6E6'), (Get-Color '#2A2A2A'), 90)
    $rim = New-Object System.Drawing.Pen($rimBrush, 3)
    $g.DrawPath($rim, $path)

    # Glyph: white fading to light grey, top to bottom.
    $fg = New-Object System.Drawing.Drawing2D.LinearGradientBrush($full, (Get-Color '#FFFFFF'), (Get-Color '#A8A8A8'), 90)
    if ($glyph -is [int]) {
        $text = [string][char]$glyph
        $font = New-Object System.Drawing.Font('Segoe MDL2 Assets', 66, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
        $rect = New-Object System.Drawing.RectangleF 0, 2, $size, $size
    } else {
        $text = $glyph
        $px = if ($glyph.Length -gt 1) { 54 } else { 80 }
        $font = New-Object System.Drawing.Font('Segoe UI', $px, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
        $rect = New-Object System.Drawing.RectangleF 0, 4, $size, $size
    }
    $g.DrawString($text, $font, $fg, $rect, $fmt)
    $bmp.Save((Join-Path $Out "$name.png"), [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose(); $bmp.Dispose(); $font.Dispose(); $bg.Dispose(); $fg.Dispose(); $rim.Dispose(); $rimBrush.Dispose(); $path.Dispose()
}
"Wrote $($icons.Count) icons to $((Resolve-Path $Out).Path)"

# Optional preview sheet with labels, on light and dark backgrounds like Discord's themes.
if ($Sheet) {
    $cols = 10; $cell = 150
    $rows = [math]::Ceiling($icons.Count / $cols)
    $sheetBmp = New-Object System.Drawing.Bitmap ($cols * $cell), ($rows * $cell)
    $sg = [System.Drawing.Graphics]::FromImage($sheetBmp)
    $sg.Clear((Get-Color '#313338'))
    $sg.FillRectangle((New-Object System.Drawing.SolidBrush (Get-Color '#FFFFFF')), 0, 0, ($cols * $cell / 2), ($rows * $cell))
    $label = New-Object System.Drawing.Font('Segoe UI', 14, [System.Drawing.GraphicsUnit]::Pixel)
    $i = 0
    foreach ($name in $icons.Keys) {
        $x = ($i % $cols) * $cell; $y = [math]::Floor($i / $cols) * $cell
        $img = [System.Drawing.Image]::FromFile((Resolve-Path (Join-Path $Out "$name.png")).Path)
        $sg.DrawImage($img, $x + 11, $y + 2, 128, 128)
        $img.Dispose()
        $textBrush = if (($i % $cols) -lt ($cols / 2)) { [System.Drawing.Brushes]::Black } else { [System.Drawing.Brushes]::White }
        $sg.DrawString($name, $label, $textBrush, (New-Object System.Drawing.RectangleF $x, ($y + 128), $cell, 22), $fmt)
        $i++
    }
    $sheetBmp.Save($Sheet, [System.Drawing.Imaging.ImageFormat]::Png)
    "Preview: $Sheet"
}
