# Generates FusionStream brand assets (app icons, APPX tiles, NSIS bitmaps) from the logo pack.
# Idempotent: rerun any time the pack changes. Outputs are committed; the pack is never read at runtime.
param(
  [string]$PackDir = "$PSScriptRoot\..\..\FusionStream_Logo_Pack\FusionStream_Logo_Pack"
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$Root = Resolve-Path "$PSScriptRoot\.."
$PackDir = (Resolve-Path $PackDir).Path

# ---- Validation (before any output is written) ----
$required = @(
  @{ Path = 'PNG\32x32.png'; W = 32; H = 32 },
  @{ Path = 'PNG\128x128.png'; W = 128; H = 128 },
  @{ Path = 'PNG\256x256.png'; W = 256; H = 256 },
  @{ Path = 'PNG\512x512.png'; W = 512; H = 512 }
)
foreach ($r in $required) {
  $p = Join-Path $PackDir $r.Path
  if (-not (Test-Path $p)) { throw "Missing or wrong-size source asset: $p (expected $($r.W)x$($r.H), got missing)" }
  $img = [System.Drawing.Image]::FromFile($p)
  try {
    if ($img.Width -ne $r.W -or $img.Height -ne $r.H) { throw "Missing or wrong-size source asset: $p (expected $($r.W)x$($r.H), got $($img.Width)x$($img.Height))" }
  } finally { $img.Dispose() }
}
$ico = Join-Path $PackDir 'FusionStream_Windows.ico'
if (-not (Test-Path $ico)) { throw "Missing or wrong-size source asset: $ico (expected 256 entry, got missing)" }
$b = [System.IO.File]::ReadAllBytes($ico)
$count = [BitConverter]::ToUInt16($b, 4)
$has256 = $false
for ($i = 0; $i -lt $count; $i++) { if ($b[6 + 16 * $i] -eq 0) { $has256 = $true } }
if (-not $has256) { throw "Missing or wrong-size source asset: $ico (expected 256x256 entry, got none)" }

# ---- Helpers ----
function New-RoundedPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
  $gp = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = 2 * $r
  $gp.AddArc($x, $y, $d, $d, 180, 90)
  $gp.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $gp.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $gp.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $gp.CloseFigure()
  return $gp
}

function Set-Quality($g) {
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
}

# The mark with transparent corners (pack PNGs are opaque with black corners).
function New-RoundedMark([string]$src, [int]$size) {
  $img = [System.Drawing.Image]::FromFile($src)
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  Set-Quality $g
  $g.Clear([System.Drawing.Color]::Transparent)
  $inset = [Math]::Round($size * 0.045)
  $radius = [Math]::Round($size * 0.20)
  $gp = New-RoundedPath $inset $inset ($size - 2 * $inset) ($size - 2 * $inset) $radius
  $g.SetClip($gp)
  $g.DrawImage($img, 0, 0, $size, $size)
  $g.Dispose(); $gp.Dispose(); $img.Dispose()
  return $bmp
}

function Save-Png($bmp, [string]$dest) {
  New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
  $bmp.Save($dest, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}

function New-Bmp([int]$w, [int]$h, [scriptblock]$draw, [string]$dest) {
  $bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  Set-Quality $g
  $g.Clear([System.Drawing.ColorTranslator]::FromHtml('#050807'))
  & $draw $g $w $h
  $g.Dispose()
  New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
  $bmp.Save($dest, [System.Drawing.Imaging.ImageFormat]::Bmp)
  $bmp.Dispose()
}

function C([string]$hex, [int]$a = 255) { $c = [System.Drawing.ColorTranslator]::FromHtml($hex); [System.Drawing.Color]::FromArgb($a, $c) }

$P512 = Join-Path $PackDir 'PNG\512x512.png'
$P256 = Join-Path $PackDir 'PNG\256x256.png'
$P128 = Join-Path $PackDir 'PNG\128x128.png'

# ---- Copies ----
Copy-Item $ico "$Root\build\icon.ico" -Force
Copy-Item $P512 "$Root\build\icon.png" -Force
New-Item -ItemType Directory -Force -Path "$Root\src\assets" | Out-Null
Copy-Item $ico "$Root\src\assets\app-icon.ico" -Force
Copy-Item $P256 "$Root\src\assets\app-icon-256.png" -Force
Copy-Item (Join-Path $PackDir 'PNG\32x32.png') "$Root\src\assets\favicon-32.png" -Force

# ---- Renderer marks ----
Save-Png (New-RoundedMark $P512 512) "$Root\src\assets\logo-mark.png"
Save-Png (New-RoundedMark $P256 256) "$Root\src\assets\logo-mark-256.png"

# ---- APPX tiles (transparent corners) ----
$appx = "$Root\build\appx"
New-Item -ItemType Directory -Force -Path $appx | Out-Null
Get-ChildItem $appx -File | Remove-Item -Force
Save-Png (New-RoundedMark $P512 50) "$appx\StoreLogo.png"
Save-Png (New-RoundedMark $P512 44) "$appx\Square44x44Logo.png"
Save-Png (New-RoundedMark $P512 150) "$appx\Square150x150Logo.png"
Save-Png (New-RoundedMark $P512 71) "$appx\SmallTile.png"
Save-Png (New-RoundedMark $P512 310) "$appx\LargeTile.png"
$wide = New-Object System.Drawing.Bitmap(310, 150, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($wide); Set-Quality $g; $g.Clear([System.Drawing.Color]::Transparent)
$m = New-RoundedMark $P512 120
$g.DrawImage($m, 95, 15, 120, 120); $m.Dispose(); $g.Dispose()
Save-Png $wide "$appx\Wide310x150Logo.png"

# ---- NSIS bitmaps (24-bit, no alpha) ----
$drawSidebar = {
  param($g, $w, $h)
  $lg = New-Object System.Drawing.Drawing2D.LinearGradientBrush((New-Object System.Drawing.Rectangle 0, 0, $w, $h), (C '#050807'), (C '#0B1F12'), 90)
  $g.FillRectangle($lg, 0, 0, $w, $h); $lg.Dispose()
  $gp = New-Object System.Drawing.Drawing2D.GraphicsPath
  $gp.AddEllipse(-40, -20, $w + 80, 200)
  $pg = New-Object System.Drawing.Drawing2D.PathGradientBrush($gp)
  $pg.CenterColor = (C '#2EE66B' 46); $pg.SurroundColors = @((C '#2EE66B' 0))
  $g.FillPath($pg, $gp); $pg.Dispose(); $gp.Dispose()
  $mk = New-RoundedMark $P256 112
  $g.DrawImage($mk, [int](($w - 112) / 2), 70 - 56, 112, 112); $mk.Dispose()
  $font = New-Object System.Drawing.Font('Segoe UI Semibold', 20, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
  $s1 = $g.MeasureString('Fusion', $font); $s2 = $g.MeasureString('Stream', $font)
  $x = ($w - ($s1.Width + $s2.Width - 6)) / 2
  $b1 = New-Object System.Drawing.SolidBrush (C '#F2FFF6'); $b2 = New-Object System.Drawing.SolidBrush (C '#2EE66B')
  $g.DrawString('Fusion', $font, $b1, $x, 210 - $s1.Height / 2)
  $g.DrawString('Stream', $font, $b2, $x + $s1.Width - 6, 210 - $s1.Height / 2)
  $b1.Dispose(); $b2.Dispose(); $font.Dispose()
}
New-Bmp 164 314 $drawSidebar "$Root\build\installerSidebar.bmp"
New-Bmp 164 314 $drawSidebar "$Root\build\uninstallerSidebar.bmp"
New-Bmp 150 57 { param($g, $w, $h) $mk = New-RoundedMark $P128 40; $g.DrawImage($mk, 104, 8, 40, 40); $mk.Dispose() } "$Root\build\installerHeader.bmp"
New-Bmp 96 96 { param($g, $w, $h) $mk = New-RoundedMark $P256 96; $g.DrawImage($mk, 0, 0, 96, 96); $mk.Dispose() } "$Root\build\installer\fs-logo-96.bmp"

function New-ButtonFace([string]$label, [string]$dest) {
  New-Bmp 280 44 {
    param($g, $w, $h)
    $rect = New-Object System.Drawing.Rectangle 0, 0, $w, $h
    $lg = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect, (C '#7CFF5A'), (C '#12B85A'), 0)
    $blend = New-Object System.Drawing.Drawing2D.ColorBlend 3
    $blend.Colors = @((C '#7CFF5A'), (C '#2EE66B'), (C '#12B85A')); $blend.Positions = @(0.0, 0.5, 1.0)
    $lg.InterpolationColors = $blend
    $gp = New-RoundedPath 0 0 ($w - 1) ($h - 1) 21.5
    $g.FillPath($lg, $gp); $lg.Dispose(); $gp.Dispose()
    $font = New-Object System.Drawing.Font('Segoe UI Semibold', 16, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
    $sf = New-Object System.Drawing.StringFormat; $sf.Alignment = 'Center'; $sf.LineAlignment = 'Center'
    $br = New-Object System.Drawing.SolidBrush (C '#03140A')
    $g.DrawString($label, $font, $br, (New-Object System.Drawing.RectangleF 0, 0, $w, $h), $sf)
    $br.Dispose(); $font.Dispose(); $sf.Dispose()
  } $dest  # $label resolves through PowerShell's dynamic scope
}
New-ButtonFace 'Accept and install' "$Root\build\installer\fs-btn-install.bmp"
New-ButtonFace 'Launch FusionStream' "$Root\build\installer\fs-btn-launch.bmp"

Write-Host "Brand assets written to $Root"
