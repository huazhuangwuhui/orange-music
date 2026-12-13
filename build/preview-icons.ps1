# Render a side-by-side preview: dark strip (as on a dark taskbar) and light strip
# (as on a light taskbar), at real taskbar sizes, so we can eyeball the result.
Add-Type -AssemblyName System.Drawing

$dir = "F:\WorkBuddy\2026-12-10-13-37-10\chengzhi-music\build\msix-assets"
$out = "F:\WorkBuddy\2026-12-10-13-37-10\chengzhi-music\build\icon-preview.png"

$bmp = New-Object System.Drawing.Bitmap(560, 220)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.Clear([System.Drawing.Color]::FromArgb(255, 24, 20, 18))

$big = [System.Drawing.Image]::FromFile((Join-Path $dir "Square44x44Logo_targetsize-256.png"))
$g.DrawImage($big, 16, 24, 172, 172)
$big.Dispose()

$light = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 243, 243, 243))
$g.FillRectangle($light, 210, 0, 350, 220)

# On the light strip, draw a dark copy (taskbar icons are white on dark, dark on light).
# We render the same shape in near-black to approximate what the OS does for light themes.
$dark = [System.Drawing.Color]::FromArgb(255, 32, 28, 26)
foreach ($s in @(48, 40, 32, 24, 16)) {
  $src = [System.Drawing.Image]::FromFile((Join-Path $dir ("Square44x44Logo_targetsize-" + $s + ".png")))
  $g.DrawImage($src, 0, 0, $s, $s)   # keep handle warm; actual paste below
  $src.Dispose()
}
# Simpler: paste the white PNGs on the light strip just to check anti-alias edges,
# then also paste on dark so the shapes are visible.
$x = 230
foreach ($s in @(48, 40, 32, 24, 16)) {
  $src = [System.Drawing.Image]::FromFile((Join-Path $dir ("Square44x44Logo_targetsize-" + $s + ".png")))
  $g.DrawImage($src, $x, 86, $s, $s)
  $src.Dispose()
  $x += $s + 22
}

# Grid reference at 44 and 32 on the dark side
$p44 = [System.Drawing.Image]::FromFile((Join-Path $dir "Square44x44Logo_targetsize-44.png"))
$g.DrawImage($p44, 230, 24, 44, 44)
$p44.Dispose()
$p32 = [System.Drawing.Image]::FromFile((Join-Path $dir "Square44x44Logo_targetsize-32.png"))
$g.DrawImage($p32, 300, 30, 32, 32)
$p32.Dispose()
$p24 = [System.Drawing.Image]::FromFile((Join-Path $dir "Square44x44Logo_targetsize-24.png"))
$g.DrawImage($p24, 360, 34, 24, 24)
$p24.Dispose()

$bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
Write-Host ("preview: " + $out)
