# Draws the gradient clipboard icon.
#   powershell -File dev/make-icons.ps1 -OutDir icons                                  (extension: 16-128)
#   powershell -File dev/make-icons.ps1 -OutDir web/public/icons -Sizes 180,192,512     (web app)
#   ... -Sizes 512 -Maskable -Prefix maskable   (Android home screen: full background, design in the safe zone)
param([string]$OutDir, [int[]]$Sizes = @(16, 32, 48, 128), [switch]$Maskable, [string]$Prefix = 'icon')
Add-Type -AssemblyName System.Drawing
New-Item -ItemType Directory -Force $OutDir | Out-Null

function New-RoundRect([single]$x, [single]$y, [single]$w, [single]$h, [single]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = 2 * $r
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

# Four colours, rainbow-like but fewer: aqua -> indigo -> pink -> warm orange
$colors = @(
  [System.Drawing.Color]::FromArgb(255, 34, 211, 238),
  [System.Drawing.Color]::FromArgb(255, 99, 102, 241),
  [System.Drawing.Color]::FromArgb(255, 236, 72, 153),
  [System.Drawing.Color]::FromArgb(255, 251, 146, 60)
)

foreach ($size in $Sizes) {
  $S = 8                      # draw 8x larger, then scale down smoothly
  $big = $size * $S
  $u = $big / 128.0           # design is laid out on a 128-unit grid
  $small = $size -le 16

  $bmp = New-Object System.Drawing.Bitmap $big, $big
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.Clear([System.Drawing.Color]::Transparent)
  if ($Maskable) {
    # Full-bleed light background; shrink the design into the middle 70% (Android crops the edges).
    $g.Clear([System.Drawing.Color]::FromArgb(255, 246, 245, 255))
    $g.TranslateTransform([single]($big * 0.15), [single]($big * 0.15))
    $g.ScaleTransform([single]0.7, [single]0.7)
  }

  # Board, with a diagonal multi-colour gradient
  $board = New-RoundRect (16 * $u) (18 * $u) (96 * $u) (106 * $u) (18 * $u)
  $rect = New-Object System.Drawing.RectangleF (14 * $u), (2 * $u), (100 * $u), (124 * $u)  # covers board and clip
  $grad = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, $colors[0], $colors[3], 55
  $blend = New-Object System.Drawing.Drawing2D.ColorBlend 4
  $blend.Colors = $colors
  $blend.Positions = [single[]](0, 0.36, 0.7, 1)
  $grad.InterpolationColors = $blend
  $g.FillPath($grad, $board)

  # Clip at the top: white, with a gradient dot for the hole
  $white = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::White)
  $clip = New-RoundRect (38 * $u) (6 * $u) (52 * $u) (28 * $u) (10 * $u)
  $g.FillPath($white, $clip)
  if (-not $small) { $g.FillEllipse($grad, (58 * $u), (14 * $u), (12 * $u), (12 * $u)) }
  # Gradient outline so the clip stays visible on light toolbars
  $pen = New-Object System.Drawing.Pen $grad, ([single](($(if ($small) { 9 } else { 6 })) * $u))
  $g.DrawPath($pen, (New-RoundRect (38 * $u) (6 * $u) (52 * $u) (28 * $u) (10 * $u)))

  # Text lines on the board
  $lineBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(240, 255, 255, 255))
  if ($small) {
    $lines = @(@(56, 64, 16), @(86, 44, 16))      # y, width, height: 2 bold lines that survive 16px
  } else {
    $lines = @(@(52, 64, 11), @(74, 64, 11), @(96, 42, 11))
  }
  foreach ($l in $lines) {
    $h = $l[2]
    $g.FillPath($lineBrush, (New-RoundRect (32 * $u) ($l[0] * $u) ($l[1] * $u) ($h * $u) ($h * $u / 2)))
  }
  $g.Dispose()

  # Scale down to the real size
  $out = New-Object System.Drawing.Bitmap $size, $size
  $g2 = [System.Drawing.Graphics]::FromImage($out)
  $g2.InterpolationMode = 'HighQualityBicubic'
  $g2.PixelOffsetMode = 'HighQuality'
  $g2.CompositingQuality = 'HighQuality'
  $g2.Clear([System.Drawing.Color]::Transparent)
  $g2.DrawImage($bmp, 0, 0, $size, $size)
  $g2.Dispose(); $bmp.Dispose()
  $out.Save((Join-Path $OutDir "$Prefix$size.png"), [System.Drawing.Imaging.ImageFormat]::Png)
  $out.Dispose()
}

# A large preview (icons at actual size and enlarged) for checking by eye
Get-ChildItem $OutDir | Select-Object Name, Length
