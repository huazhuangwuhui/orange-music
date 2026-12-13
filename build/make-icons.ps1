# Generate taskbar icon assets for the MSIX package (transparent canvas + white note).
Add-Type -AssemblyName System.Drawing

$outDir = "F:\WorkBuddy\2026-12-10-13-37-10\chengzhi-music\build\msix-assets"

function New-Canvas([int]$w, [int]$h) {
  $bmp = New-Object System.Drawing.Bitmap($w, $h)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)
  return @{ Bitmap = $bmp; Gfx = $g }
}

# Two beamed eighth notes, drawn as one closed outline in a 24x24 grid.
# Coordinates follow the same visual weight as the UI glyph (#i-music).
function Get-NotePath([double]$size, [double]$cx, [double]$cy) {
  $u = $size / 24.0
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  function P([double]$x, [double]$y) {
    return (New-Object System.Drawing.PointF([single]($cx + ($x - 12) * $u), [single]($cy + ($y - 12) * $u)))
  }
  # left note head (tilted ellipse)
  $p.AddEllipse([single]($cx + (2.2 - 12) * $u), [single]($cy + (15.4 - 12) * $u), [single](7.0 * $u), [single](5.4 * $u))
  # right note head
  $p.AddEllipse([single]($cx + (14.8 - 12) * $u), [single]($cy + (13.2 - 12) * $u), [single](7.0 * $u), [single](5.4 * $u))
  # two stems
  $p.AddRectangle((New-Object System.Drawing.RectangleF([single]($cx + (7.4 - 12) * $u), [single]($cy + (3.2 - 12) * $u), [single](1.9 * $u), [single](15.4 * $u))))
  $p.AddRectangle((New-Object System.Drawing.RectangleF([single]($cx + (20.0 - 12) * $u), [single]($cy + (1.0 - 12) * $u), [single](1.9 * $u), [single](15.4 * $u))))
  # beam connecting the two stems (slightly slanted, thicker at the left)
  $p.AddPolygon(@(
    (P 7.4 2.4), (P 21.9 0.4), (P 21.9 5.6), (P 7.4 7.6)
  ))
  return $p
}

$smallSizes = @(16, 20, 24, 30, 32, 36, 40, 44, 48, 60, 64, 96, 256)
foreach ($s in $smallSizes) {
  $c = New-Canvas $s $s
  $white = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::White)
  $scale = if ($s -le 48) { 1.06 } else { 1.0 }
  $note = Get-NotePath ($s * 0.88 * $scale) ($s / 2.0) ($s / 2.0)
  $c.Gfx.FillPath($white, $note)
  $c.Bitmap.Save((Join-Path $outDir ("Square44x44Logo_targetsize-" + $s + ".png")), [System.Drawing.Imaging.ImageFormat]::Png)
  $note.Dispose(); $white.Dispose(); $c.Gfx.Dispose(); $c.Bitmap.Dispose()
}
Write-Host ("small icons: " + $smallSizes.Count)
