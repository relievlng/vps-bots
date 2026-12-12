# Renders the bots' custom emojis to 128x128 PNGs using WPF (built into Windows).
# Usage:  powershell -ExecutionPolicy Bypass -File scripts\render-emojis.ps1              (purple: main + staff bot)
#         powershell -ExecutionPolicy Bypass -File scripts\render-emojis.ps1 -Theme red   (red: the faction bot)
# Icons are drawn on a 24x24 grid using SVG-style path data. Edit/add icons below, re-run,
# then run /emojis resync in Discord to upload the changes.
param(
  [ValidateSet('purple', 'red')][string]$Theme = 'purple',
  [string]$OutDir = '',
  [string]$Preview = ''
)
$ErrorActionPreference = 'Stop'
if (-not $OutDir) { $OutDir = Join-Path $PSScriptRoot $(if ($Theme -eq 'red') { '..\assets\emojis-red' } else { '..\assets\emojis' }) }
if (-not $Preview) { $Preview = Join-Path $PSScriptRoot $(if ($Theme -eq 'red') { '..\docs\emoji-preview-red.png' } else { '..\docs\emoji-preview.png' }) }
Add-Type -AssemblyName PresentationCore, WindowsBase
[System.Threading.Thread]::CurrentThread.CurrentCulture = [Globalization.CultureInfo]::InvariantCulture
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
New-Item -ItemType Directory -Force -Path (Split-Path $Preview) | Out-Null

function C([double]$cx, [double]$cy, [double]$r) { "M$($cx-$r) $cy A$r $r 0 1 1 $($cx+$r) $cy A$r $r 0 1 1 $($cx-$r) $cy Z " }
function D([double]$x, [double]$y) { "M$x $y L$($x+0.01) $y " }

# d = stroked path, f = filled + stroked path, p = palette (violet | magenta | gray | bright)
$icons = [ordered]@{
  warning     = @{ d = "M12 3.2 L21.6 19.8 H2.4 Z M12 9.5 V13.8 " + (D 12 16.9) }
  shield      = @{ d = "M12 2.6 L19.8 5.6 V11.2 C19.8 15.9 16.5 19.6 12 21.4 C7.5 19.6 4.2 15.9 4.2 11.2 V5.6 Z" }
  shieldcheck = @{ d = "M12 2.6 L19.8 5.6 V11.2 C19.8 15.9 16.5 19.6 12 21.4 C7.5 19.6 4.2 15.9 4.2 11.2 V5.6 Z M8.6 12.1 L11 14.5 L15.6 9.8" }
  noentry     = @{ d = (C 12 12 9) + "M5.7 5.7 L18.3 18.3"; p = 'magenta' }
  staff       = @{ d = (C 12 7.8 3.6) + "M4.8 20.6 C4.8 16.4 8 14 12 14 C16 14 19.2 16.4 19.2 20.6" }
  users       = @{ d = (C 9 8 3.2) + "M2.8 20 C2.8 16.4 5.5 14.2 9 14.2 C12.5 14.2 15.2 16.4 15.2 20 M15.5 4.9 C17.4 5.3 18.6 6.6 18.6 8.3 C18.6 10 17.4 11.3 15.6 11.6 M17.6 14.5 C19.8 15.1 21.2 17 21.2 19.6" }
  check       = @{ d = "M4.8 12.6 L9.6 17.4 L19.2 7.2"; p = 'bright' }
  cross       = @{ d = "M6.2 6.2 L17.8 17.8 M17.8 6.2 L6.2 17.8"; p = 'magenta' }
  online      = @{ f = (C 12 12 5.6); d = (C 12 12 9.4); p = 'bright' }
  offline     = @{ d = (C 12 12 7.6); p = 'gray' }
  server      = @{ d = "M4 3.8 H20 V10.2 H4 Z M4 13.8 H20 V20.2 H4 Z M11.5 7 H16.5 M11.5 17 H16.5 " + (D 7.6 7) + (D 7.6 17) }
  clock       = @{ d = (C 12 12 9) + "M12 7 V12 L15.3 14" }
  hammer      = @{ d = "M12.2 5.9 L15.1 3 L21 8.9 L18.1 11.8 Z M15.15 8.85 L4.8 19.2"; p = 'magenta' }
  kick        = @{ d = (C 10 7.8 3.6) + "M3 20.6 C3 16.4 6.2 14 10 14 C11.6 14 13 14.4 14.2 15 M16.5 14.5 L21 19 M21 14.5 L16.5 19" }
  timeout     = @{ d = "M6.5 3 H17.5 M6.5 21 H17.5 M8 3 V5.5 C8 8.5 12 10 12 12 C12 14 8 15.5 8 18.5 V21 M16 3 V5.5 C16 8.5 12 10 12 12 C12 14 16 15.5 16 18.5 V21" }
  trash       = @{ d = "M4 6.8 H20 M9.2 6.8 V4.2 H14.8 V6.8 M6 6.8 L7 20.2 H17 L18 6.8 M10 10.8 V16.4 M14 10.8 V16.4"; p = 'magenta' }
  pencil      = @{ d = "M4.2 19.8 L5 15.8 L15.8 5 C16.7 4.1 18 4.1 18.9 5 C19.8 5.9 19.8 7.2 18.9 8.1 L8.2 19 Z M13.8 7 L17 10.2" }
  join        = @{ d = "M14 3.8 H19.2 V20.2 H14 M3.8 12 H14 M10.2 8.2 L14 12 L10.2 15.8"; p = 'bright' }
  leave       = @{ d = "M10 3.8 H4.8 V20.2 H10 M9.6 12 H20.2 M16.4 8.2 L20.2 12 L16.4 15.8"; p = 'magenta' }
  tag         = @{ d = "M3.4 3.4 H11 L20.6 13 L13 20.6 L3.4 11 Z " + (D 7.6 7.6) }
  voice       = @{ d = "M3.8 9.2 H7.6 L12.6 5 V19 L7.6 14.8 H3.8 Z M16 9 C17.3 10.4 17.3 13.6 16 15 M18.6 6.4 C21.2 9.4 21.2 14.6 18.6 17.6" }
  file        = @{ d = "M6 2.8 H14 L19 7.8 V21.2 H6 Z M13.6 2.8 V8.2 H19 M9 12.6 H16 M9 16.6 H14" }
  link        = @{ d = "M9.6 14.4 L14.4 9.6 M10.8 6.7 L12.9 4.6 C14.8 2.7 17.9 2.7 19.6 4.4 C21.3 6.1 21.3 9.2 19.4 11.1 L17.3 13.2 M13.2 17.3 L11.1 19.4 C9.2 21.3 6.1 21.3 4.4 19.6 C2.7 17.9 2.7 14.8 4.6 12.9 L6.7 10.8" }
  megaphone   = @{ d = "M3.5 10 V14 H6.5 L15.5 19 V5 L6.5 10 Z M6.8 14 L8.2 19.8 H10.6 L9.6 14.6 M18.4 9.4 C19.8 10.8 19.8 13.2 18.4 14.6" }
  restart     = @{ d = "M19.9 13.1 A8 8 0 1 1 17.3 6.4 M18.6 2.6 V6.9 H14.3" }
  ping        = @{ d = "M5 19.5 V16 M9.7 19.5 V12.5 M14.3 19.5 V9 M19 19.5 V5"; p = 'bright' }
  crown       = @{ d = "M3.2 8 L7.6 12.2 L12 5 L16.4 12.2 L20.8 8 L19 18.6 H5 Z" }
  tx          = @{ d = "M6.4 5 V16.2 C6.4 18 7.4 19 9.2 19 M3.6 9.4 H9.4 M12.4 9.4 L20.4 19 M20.4 9.4 L12.4 19" }
  bolt        = @{ f = "M13.4 2.6 L4.8 13.6 H11.2 L10.4 21.4 L19.2 10.2 H12.6 Z" }
  trap        = @{ d = (C 12 12 8.2) + "M12 1.8 V6 M12 18 V22.2 M1.8 12 H6 M18 12 H22.2 " + (D 12 12); p = 'magenta' }
  hash        = @{ d = "M9.6 3.6 L7.6 20.4 M16.4 3.6 L14.4 20.4 M4.2 8.6 H20.4 M3.6 15.4 H19.8" }
  info        = @{ d = (C 12 12 9) + "M12 11 V16.6 " + (D 12 7.7) }
  id          = @{ d = "M2.8 5 H21.2 V19 H2.8 Z " + (C 8.6 10.4 2) + "M5.4 16 C5.9 14.3 7.1 13.6 8.6 13.6 C10.1 13.6 11.3 14.3 11.8 16 M14.4 10 H18.4 M14.4 14 H17" }
  gamepad     = @{ d = "M7.4 7 H16.6 C19.6 7 21.6 9.8 21.6 13.6 C21.6 16.6 20.4 18.4 18.4 18.4 C16.9 18.4 16 17.1 15 16 H9 C8 17.1 7.1 18.4 5.6 18.4 C3.6 18.4 2.4 16.6 2.4 13.6 C2.4 9.8 4.4 7 7.4 7 Z M7.6 10.6 V14.6 M5.6 12.6 H9.6 " + (D 15.6 11.4) + (D 17.8 13.6) }
  chat        = @{ d = "M4 4.6 H20 V16 H10.4 L5.6 20 V16 H4 Z " + (D 8.4 10.3) + (D 12 10.3) + (D 15.6 10.3) }
  skull       = @{ d = "M12 3 C7.2 3 4 6.4 4 10.8 C4 13.4 5.2 15.2 7.2 16.2 V20.2 H16.8 V16.2 C18.8 15.2 20 13.4 20 10.8 C20 6.4 16.8 3 12 3 Z M10.4 20.2 V17.8 M13.6 20.2 V17.8"; f = (C 8.9 11 1.6) + (C 15.1 11 1.6); p = 'magenta' }
  arrow       = @{ d = "M9 5.6 L15.4 12 L9 18.4" }
  sparkle     = @{ f = "M12 2.8 C12.9 8.4 15.6 11.1 21.2 12 C15.6 12.9 12.9 15.6 12 21.2 C11.1 15.6 8.4 12.9 2.8 12 C8.4 11.1 11.1 8.4 12 2.8 Z"; p = 'bright' }
  sliders     = @{ d = "M4 7 H9.6 M15.4 7 H20 M4 17 H13.4 M19.2 17 H20 " + (C 12.5 7 2.8) + (C 16.3 17 2.8) }
  plus        = @{ d = "M12 5 V19 M5 12 H19"; p = 'bright' }
  minus       = @{ d = "M5 12 H19"; p = 'magenta' }
  lock        = @{ d = "M5.6 10.8 H18.4 V20.6 H5.6 Z M8.4 10.8 V7.6 C8.4 5.4 10 3.8 12 3.8 C14 3.8 15.6 5.4 15.6 7.6 V10.8 M12 14.6 V16.8" }
  unlock      = @{ d = "M5.6 10.8 H18.4 V20.6 H5.6 Z M8.4 10.8 V7.6 C8.4 5.4 10 3.8 12 3.8 C13.7 3.8 15.1 4.9 15.5 6.5 M12 14.6 V16.8" }
  heart       = @{ d = "M12 20 C12 20 3.4 14.6 3.4 8.8 C3.4 6 5.5 4 8 4 C9.8 4 11.2 5 12 6.4 C12.8 5 14.2 4 16 4 C18.5 4 20.6 6 20.6 8.8 C20.6 14.6 12 20 12 20 Z" }
  mail        = @{ d = "M3 5.6 H21 V18.4 H3 Z M3.4 6 L12 12.8 L20.6 6" }
  list        = @{ d = "M9.2 6 H20 M9.2 12 H20 M9.2 18 H20 " + (D 4.6 6) + (D 4.6 12) + (D 4.6 18) }
  cube        = @{ d = "M12 2.8 L20 7.4 V16.6 L12 21.2 L4 16.6 V7.4 Z M4 7.4 L12 12 L20 7.4 M12 12 V21.2" }
  calendar    = @{ d = "M4 5.6 H20 V20.4 H4 Z M4 10 H20 M8.2 3.4 V7.6 M15.8 3.4 V7.6" }
  key         = @{ d = (C 8 15.6 3.8) + "M10.8 12.8 L19.6 4 M16.2 7.4 L18.8 10 M13.9 9.7 L16 11.8" }
  terminal    = @{ d = "M3 4.6 H21 V19.4 H3 Z M7 9.4 L10.2 12 L7 14.6 M12.4 15 H17" }
  car         = @{ d = "M3.4 16.6 V12.9 L5.8 7.6 C6.1 7 6.7 6.6 7.4 6.6 H16.6 C17.3 6.6 17.9 7 18.2 7.6 L20.6 12.9 V16.6 M3.8 12.6 H20.2 M9.8 17 H14.2 " + (C 7.4 17 2.2) + (C 16.6 17 2.2) + (D 6.4 14.6) + (D 17.6 14.6) }
  money       = @{ d = "M2.8 6.4 H21.2 V17.6 H2.8 Z " + (C 12 12 2.8) + (D 6.2 12) + (D 17.8 12); p = 'bright' }
  briefcase   = @{ d = "M3.4 8 H20.6 V19.6 H3.4 Z M8.6 8 V5.4 H15.4 V8 M3.4 13 H20.6 M10.6 13 V14.8 H13.4 V13" }
  # ticket system
  ticket      = @{ d = "M2.8 6.6 H21.2 V10 C19.9 10 18.9 10.9 18.9 12 C18.9 13.1 19.9 14 21.2 14 V17.4 H2.8 V14 C4.1 14 5.1 13.1 5.1 12 C5.1 10.9 4.1 10 2.8 10 Z M14.6 7.4 V8.8 M14.6 11.3 V12.7 M14.6 15.2 V16.6" }
  report      = @{ d = (C 9 7.6 3.3) + "M2.6 20.4 C2.6 16.6 5.4 14.2 9 14.2 C10.5 14.2 11.8 14.6 12.9 15.3 M18.6 6.2 V12.6 " + (D 18.6 16.4); p = 'magenta' }
  flower      = @{ d = (C 12 7.3 3.1) + (C 16.5 10.6 3.1) + (C 14.8 15.9 3.1) + (C 9.2 15.9 3.1) + (C 7.5 10.6 3.1); f = (C 12 12 2.2); p = 'bright' }
  coins       = @{ d = "M5 6.6 A7 2.6 0 1 0 19 6.6 A7 2.6 0 1 0 5 6.6 Z M5 6.6 V10.6 A7 2.6 0 0 0 19 10.6 V6.6 M5 10.6 V14.6 A7 2.6 0 0 0 19 14.6 V10.6 M5 14.6 V18.2 A7 2.6 0 0 0 19 18.2 V14.6" }
  stop        = @{ d = "M8.3 2.8 H15.7 L21.2 8.3 V15.7 L15.7 21.2 H8.3 L2.8 15.7 V8.3 Z M12 7.2 V13.2 " + (D 12 16.6); p = 'magenta' }
  cart        = @{ d = "M2.8 4 H5.4 L7.9 15.4 H18.4 L20.6 7.6 H6.4 " + (C 9.4 19.2 1.5) + (C 17 19.2 1.5) }
  bookmark    = @{ d = "M6.6 3.4 H17.4 V20.6 L12 16.4 L6.6 20.6 Z"; p = 'bright' }
  # FiveM logs (damage, shooting, explosions, screenshots, postal, IP)
  blood       = @{ d = "M12 3.2 C12 3.2 5.4 10.6 5.4 14.8 C5.4 18.4 8.4 21.2 12 21.2 C15.6 21.2 18.6 18.4 18.6 14.8 C18.6 10.6 12 3.2 12 3.2 Z M8.8 15.2 C8.8 16.9 9.9 18.1 11.4 18.4"; p = 'magenta' }
  gun         = @{ d = "M3.2 6.6 H20.8 V10.8 H3.2 Z M5.2 10.8 L3.8 19.6 H7.8 L9 14 H12.8 L13.6 10.8 M10.8 14 V15.9 M18.6 6.6 V5.2 M6.2 8.7 H14.4" }
  boom        = @{ d = "M12 2.4 L13.8 7.8 L18.8 5.2 L16.2 10.2 L21.6 12 L16.2 13.8 L18.8 18.8 L13.8 16.2 L12 21.6 L10.2 16.2 L5.2 18.8 L7.8 13.8 L2.4 12 L7.8 10.2 L5.2 5.2 L10.2 7.8 Z"; f = (C 12 12 2.4); p = 'magenta' }
  camera      = @{ d = "M3 7.8 H7.4 L9 5.2 H15 L16.6 7.8 H21 V19 H3 Z " + (C 12 13.2 3.6) + (D 17.9 10.4) }
  pin         = @{ d = "M12 21.4 C12 21.4 5.2 14.8 5.2 9.8 C5.2 6 8.2 3 12 3 C15.8 3 18.8 6 18.8 9.8 C18.8 14.8 12 21.4 12 21.4 Z " + (C 12 9.8 2.6) }
  globe       = @{ d = (C 12 12 9) + "M3 12 H21 M12 3 C9.4 5.6 8.3 8.6 8.3 12 C8.3 15.4 9.4 18.4 12 21 M12 3 C14.6 5.6 15.7 8.6 15.7 12 C15.7 15.4 14.6 18.4 12 21" }
  # community (giveaways, invites, reaction roles, sticky messages)
  gift        = @{ d = "M3.6 8.6 H20.4 V12.4 H3.6 Z M5 12.4 V20.6 H19 V12.4 M12 8.6 V20.6 M12 8.6 C10.8 5.8 8.9 4.2 7.4 5 C6 5.8 6.7 8.2 12 8.6 M12 8.6 C13.2 5.8 15.1 4.2 16.6 5 C18 5.8 17.3 8.2 12 8.6"; p = 'bright' }
  party       = @{ d = "M3.4 20.6 L8 7.6 L16.4 16 Z M8 7.6 L9.6 12.4 M11.6 11.2 L12.6 14.8 M13.6 4.2 C14.6 5.4 14.4 6.8 13.2 7.8 M17.4 9.6 C18.6 8.6 20 8.8 20.8 9.8 " + (D 10.6 3.4) + (D 20.4 13.8) + (D 17.4 4.8) + (D 15.8 11.4); p = 'magenta' }
  trophy      = @{ d = "M7.2 3.6 H16.8 V9.4 C16.8 12.1 14.7 14.2 12 14.2 C9.3 14.2 7.2 12.1 7.2 9.4 Z M7.2 5.4 H3.8 C3.8 8.4 5.3 10.2 7.6 10.6 M16.8 5.4 H20.2 C20.2 8.4 18.7 10.2 16.4 10.6 M12 14.2 V17.6 M9 17.6 H15 V20.6 H9 Z" }
  pushpin     = @{ d = "M8.8 3.4 H15.2 M10 3.4 V9.4 L6.6 13.2 H17.4 L14 9.4 V3.4 M12 13.2 V21"; p = 'magenta' }
  smile       = @{ d = (C 12 12 9) + "M8 14.2 C9 16 10.4 16.8 12 16.8 C13.6 16.8 15 16 16 14.2 " + (D 9 9.8) + (D 15 9.8); p = 'bright' }
  invite      = @{ d = (C 9 7.8 3.6) + "M2.4 20.6 C2.4 16.4 5.4 14 9 14 C11.2 14 13.1 14.9 14.4 16.4 M18.6 8.2 V14.6 M15.4 11.4 H21.8" }
  # ticket feedback ratings (filled + empty star)
  star        = @{ f = "M12 2.8 L14.75 8.6 L21.1 9.3 L16.35 13.6 L17.65 19.9 L12 16.7 L6.35 19.9 L7.65 13.6 L2.9 9.3 L9.25 8.6 Z"; p = 'bright' }
  starempty   = @{ d = "M12 2.8 L14.75 8.6 L21.1 9.3 L16.35 13.6 L17.65 19.9 L12 16.7 L6.35 19.9 L7.65 13.6 L2.9 9.3 L9.25 8.6 Z"; p = 'gray' }
  # factions (gangs, promotions, strike appeals)
  flag        = @{ d = "M5 21.2 V3.2 M5 4 C7.6 2.8 9.8 3.6 12 4.6 C14.2 5.6 16.4 6.2 19.4 5 V13.2 C16.4 14.4 14.2 13.8 12 12.8 C9.8 11.8 7.6 11 5 12.2" }
  levelup     = @{ d = "M6.4 12.6 L12 7 L17.6 12.6 M6.4 18.2 L12 12.6 L17.6 18.2"; p = 'bright' }
  leveldown   = @{ d = "M6.4 5.8 L12 11.4 L17.6 5.8 M6.4 11.4 L12 17 L17.6 11.4"; p = 'magenta' }
  scale       = @{ d = "M12 3.4 V19.8 M7.8 20.4 H16.2 M4.4 6.8 H19.6 M4.4 6.8 L2.2 12.6 M4.4 6.8 L6.6 12.6 M2.2 12.6 H6.6 C6.2 14.8 2.6 14.8 2.2 12.6 Z M19.6 6.8 L17.4 12.6 M19.6 6.8 L21.8 12.6 M17.4 12.6 H21.8 C21.4 14.8 17.8 14.8 17.4 12.6 Z" }
  # dev tickets (clothing, mapping, bots, the dev panel)
  shirt       = @{ d = "M9 3.6 C9.6 4.9 10.7 5.6 12 5.6 C13.3 5.6 14.4 4.9 15 3.6 L20.6 6.2 L18.8 10.6 L16.6 9.8 V20.4 H7.4 V9.8 L5.2 10.6 L3.4 6.2 Z" }
  robot       = @{ d = "M4.8 7.8 H19.2 V19.6 H4.8 Z M12 7.8 V5 M9.8 15.6 H14.2 M2.8 11.6 V15.4 M21.2 11.6 V15.4 " + (C 12 3.8 1.2) + (D 9.2 11.6) + (D 14.8 11.6) }
  map         = @{ d = "M3.4 6.2 L8.8 4 L15.2 6.2 L20.6 4 V17.8 L15.2 20 L8.8 17.8 L3.4 20 Z M8.8 4 V17.8 M15.2 6.2 V20" }
  wrench      = @{ d = "M18 3.6 A4.8 4.8 0 1 0 20.4 6 L18 8.4 L15.6 6 Z M12.6 11.4 L4.4 19.6" }
}

function Col([string]$hex) { [Windows.Media.ColorConverter]::ConvertFromString($hex) }
function New-Grad([string[]]$stops) {
  $g = New-Object Windows.Media.LinearGradientBrush
  $g.MappingMode = 'Absolute'; $g.StartPoint = '3,2'; $g.EndPoint = '21,22'
  for ($i = 0; $i -lt $stops.Count; $i++) { $g.GradientStops.Add((New-Object Windows.Media.GradientStop((Col $stops[$i]), ($i / ($stops.Count - 1))))) }
  $g.Freeze(); $g
}
$palettes = @{
  violet  = @{ grad = (New-Grad @('#F3E8FF', '#C084FC', '#7C3AED')); glow = '#40A855F7'; edge = '#2E1065' }
  bright  = @{ grad = (New-Grad @('#FAF5FF', '#D8B4FE', '#A855F7')); glow = '#55C084FC'; edge = '#3B0764' }
  magenta = @{ grad = (New-Grad @('#FAE8FF', '#E879F9', '#A21CAF')); glow = '#40D946EF'; edge = '#4A044E' }
  gray    = @{ grad = (New-Grad @('#E4E4E7', '#A1A1AA', '#52525B')); glow = '#00000000'; edge = '#27272A' }
}
if ($Theme -eq 'red') {
  # the same icons in the faction bot's red: red, bright red, and crimson for the "danger" ones
  $palettes.violet  = @{ grad = (New-Grad @('#FEE2E2', '#F87171', '#DC2626')); glow = '#40EF4444'; edge = '#450A0A' }
  $palettes.bright  = @{ grad = (New-Grad @('#FEF2F2', '#FCA5A5', '#EF4444')); glow = '#55F87171'; edge = '#450A0A' }
  $palettes.magenta = @{ grad = (New-Grad @('#FFE4E6', '#FB7185', '#BE123C')); glow = '#40F43F5E'; edge = '#4C0519' }
}
function New-Pen($brush, [double]$w) {
  $p = New-Object Windows.Media.Pen($brush, $w)
  $p.StartLineCap = 'Round'; $p.EndLineCap = 'Round'; $p.DashCap = 'Round'; $p.LineJoin = 'Round'; $p.Freeze(); $p
}

$S = 128; $scale = 4.6; $off = ($S - 24 * $scale) / 2
$rendered = [ordered]@{}
foreach ($name in $icons.Keys) {
  $icon = $icons[$name]
  $pal = $palettes[$(if ($icon.p) { $icon.p } else { 'violet' })]
  $glowPen = New-Pen (New-Object Windows.Media.SolidColorBrush((Col $pal.glow))) 4.6
  $edgePen = New-Pen (New-Object Windows.Media.SolidColorBrush((Col $pal.edge))) 3.3
  $mainPen = New-Pen $pal.grad 2.1
  $dv = New-Object Windows.Media.DrawingVisual
  $dc = $dv.RenderOpen()
  $dc.PushTransform((New-Object Windows.Media.MatrixTransform($scale, 0, 0, $scale, $off, $off)))
  $parts = @()
  if ($icon.d) { $parts += , @([Windows.Media.Geometry]::Parse($icon.d), $null) }
  if ($icon.f) { $parts += , @([Windows.Media.Geometry]::Parse($icon.f), $pal.grad) }
  foreach ($pt in $parts) { $dc.DrawGeometry($null, $glowPen, $pt[0]) }
  foreach ($pt in $parts) { $dc.DrawGeometry($null, $edgePen, $pt[0]) }
  foreach ($pt in $parts) { $dc.DrawGeometry($pt[1], $mainPen, $pt[0]) }
  $dc.Pop(); $dc.Close()
  $rtb = New-Object Windows.Media.Imaging.RenderTargetBitmap($S, $S, 96, 96, [Windows.Media.PixelFormats]::Pbgra32)
  $rtb.Render($dv); $rtb.Freeze()
  $enc = New-Object Windows.Media.Imaging.PngBitmapEncoder
  $enc.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($rtb))
  $fs = [IO.File]::Create((Join-Path $OutDir "$name.png")); $enc.Save($fs); $fs.Close()
  $rendered[$name] = $rtb
}

# Preview sheet: dark theme on top, light theme below
$cols = 10; $cell = 96; $rows = [math]::Ceiling($rendered.Count / $cols)
$W = $cols * $cell; $H = $rows * $cell * 2
$dv = New-Object Windows.Media.DrawingVisual
$dc = $dv.RenderOpen()
$tf = New-Object Windows.Media.Typeface('Segoe UI')
$themes = @(@{ bg = '#313338'; fg = '#DBDEE1' }, @{ bg = '#FFFFFF'; fg = '#313338' })
for ($t = 0; $t -lt 2; $t++) {
  $y0 = $t * $rows * $cell
  $dc.DrawRectangle((New-Object Windows.Media.SolidColorBrush((Col $themes[$t].bg))), $null, (New-Object Windows.Rect(0, $y0, $W, ($rows * $cell))))
  $i = 0
  foreach ($name in $rendered.Keys) {
    $x = ($i % $cols) * $cell; $y = $y0 + [math]::Floor($i / $cols) * $cell
    $dc.DrawImage($rendered[$name], (New-Object Windows.Rect(($x + 24), ($y + 10), 48, 48)))
    $ft = New-Object Windows.Media.FormattedText($name, [Globalization.CultureInfo]::InvariantCulture, 'LeftToRight', $tf, 12, (New-Object Windows.Media.SolidColorBrush((Col $themes[$t].fg))))
    $dc.DrawText($ft, (New-Object Windows.Point(($x + ($cell - $ft.Width) / 2), ($y + 66))))
    $i++
  }
}
$dc.Close()
$rtb = New-Object Windows.Media.Imaging.RenderTargetBitmap($W, $H, 96, 96, [Windows.Media.PixelFormats]::Pbgra32)
$rtb.Render($dv)
$enc = New-Object Windows.Media.Imaging.PngBitmapEncoder
$enc.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($rtb))
$fs = [IO.File]::Create($Preview); $enc.Save($fs); $fs.Close()
"Rendered $($rendered.Count) emojis to $OutDir"
