# Makes a red copy of a purple image (the faction bot's logo and banner come from the Da Trenches ones).
# Only purple/violet/magenta pixels move to red; white, chrome, black and grey stay exactly as they are.
# Usage:  powershell -ExecutionPolicy Bypass -File scripts\recolor.ps1 -In logo.png -Out assets\faction-logo.png [-Size 512]
#   -Size: the longest side of the output in pixels (0 = keep the size). Reads PNG/JPG/BMP/GIF, writes PNG.
param(
  [Parameter(Mandatory = $true)][string]$In,
  [Parameter(Mandatory = $true)][string]$Out,
  [int]$Size = 0
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationCore, WindowsBase
Add-Type -TypeDefinition @'
using System;
public static class PurpleToRed {
  // Hue in degrees. Full shift for 235..320 (violet to magenta), fading out by 205 and 345, so blues and pinks
  // at the edges blend smoothly. The purple band is squeezed onto crimson..red..scarlet (about 347..9 degrees).
  static double Weight(double h) {
    if (h >= 235 && h <= 320) return 1;
    if (h > 205 && h < 235) return (h - 205) / 30.0;
    if (h > 320 && h < 345) return (345 - h) / 25.0;
    return 0;
  }
  public static void Recolor(byte[] px) {
    for (int i = 0; i < px.Length; i += 4) {
      double b = px[i] / 255.0, g = px[i + 1] / 255.0, r = px[i + 2] / 255.0;
      double max = Math.Max(r, Math.Max(g, b)), min = Math.Min(r, Math.Min(g, b)), d = max - min;
      if (d < 0.04 || max <= 0) continue; // grey, white, black: unchanged
      double h;
      if (max == r) h = 60 * (((g - b) / d) % 6);
      else if (max == g) h = 60 * (((b - r) / d) + 2);
      else h = 60 * (((r - g) / d) + 4);
      if (h < 0) h += 360;
      double w = Weight(h);
      if (w <= 0) continue;
      double target = 358 + (h - 278) * 0.25;
      double delta = ((target - h) % 360 + 540) % 360 - 180; // shortest way round the colour wheel
      double nh = ((h + w * delta) % 360 + 360) % 360;
      double s = d / max, v = max;
      double c = v * s, x = c * (1 - Math.Abs((nh / 60) % 2 - 1)), m = v - c;
      double rr, gg, bb;
      if (nh < 60) { rr = c; gg = x; bb = 0; }
      else if (nh < 120) { rr = x; gg = c; bb = 0; }
      else if (nh < 180) { rr = 0; gg = c; bb = x; }
      else if (nh < 240) { rr = 0; gg = x; bb = c; }
      else if (nh < 300) { rr = x; gg = 0; bb = c; }
      else { rr = c; gg = 0; bb = x; }
      px[i] = (byte)Math.Round((bb + m) * 255);
      px[i + 1] = (byte)Math.Round((gg + m) * 255);
      px[i + 2] = (byte)Math.Round((rr + m) * 255);
    }
  }
}
'@

$inPath = (Resolve-Path $In).Path
$fs = [IO.File]::OpenRead($inPath)
$decoder = [Windows.Media.Imaging.BitmapDecoder]::Create($fs, 'PreservePixelFormat', 'OnLoad')
$fs.Close()
$src = New-Object Windows.Media.Imaging.FormatConvertedBitmap($decoder.Frames[0], [Windows.Media.PixelFormats]::Bgra32, $null, 0)
$w = $src.PixelWidth; $h = $src.PixelHeight; $stride = $w * 4
$px = New-Object byte[] ($stride * $h)
$src.CopyPixels($px, $stride, 0)
[PurpleToRed]::Recolor($px)
$bmp = [Windows.Media.Imaging.BitmapSource]::Create($w, $h, 96, 96, [Windows.Media.PixelFormats]::Bgra32, $null, $px, $stride)

if ($Size -gt 0 -and ($w -gt $Size -or $h -gt $Size)) {
  $scale = $Size / [math]::Max($w, $h)
  $nw = [int][math]::Round($w * $scale); $nh = [int][math]::Round($h * $scale)
  $dv = New-Object Windows.Media.DrawingVisual
  [Windows.Media.RenderOptions]::SetBitmapScalingMode($dv, 'HighQuality')
  $dc = $dv.RenderOpen()
  $dc.DrawImage($bmp, (New-Object Windows.Rect(0, 0, $nw, $nh)))
  $dc.Close()
  $rtb = New-Object Windows.Media.Imaging.RenderTargetBitmap($nw, $nh, 96, 96, [Windows.Media.PixelFormats]::Pbgra32)
  $rtb.Render($dv)
  $bmp = $rtb
}

$outPath = if ([IO.Path]::IsPathRooted($Out)) { $Out } else { [IO.Path]::GetFullPath((Join-Path (Get-Location).Path $Out)) }
New-Item -ItemType Directory -Force -Path (Split-Path $outPath) | Out-Null
$enc = New-Object Windows.Media.Imaging.PngBitmapEncoder
$enc.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bmp))
$o = [IO.File]::Create($outPath); $enc.Save($o); $o.Close()
"Wrote $outPath ($($bmp.PixelWidth)x$($bmp.PixelHeight), $((Get-Item $outPath).Length) bytes)"
