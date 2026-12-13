# 橙汁音乐 · 卸载脚本
# 推荐双击同目录的「卸载-橙汁音乐.bat」（会自动提权）
#Requires -RunAsAdministrator

$ErrorActionPreference = 'Stop'
$pkgName = 'OrangeJuiceMusic.ChengzhiMusic'

function Pause-Exit($code) {
  if (-not $env:CZ_NO_PAUSE) { Read-Host '按回车关闭' | Out-Null }
  exit $code
}

Write-Host ''
Write-Host '  橙汁音乐 · 卸载' -ForegroundColor DarkYellow
Write-Host '  ------------------------------------------'

Get-Process -Name 'OrangeJuiceMusic' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 900

# 先清桌面快捷方式与图标缓存（即使包已经不在了也一并收拾干净）
$lnks = @()
$d = [Environment]::GetFolderPath('Desktop')
if ($d) { $lnks += (Join-Path $d '橙汁音乐.lnk') }
if ($env:PUBLIC) { $lnks += (Join-Path $env:PUBLIC 'Desktop\橙汁音乐.lnk') }
foreach ($l in ($lnks | Select-Object -Unique)) {
  if (Test-Path -LiteralPath $l) {
    try {
      Remove-Item -LiteralPath $l -Force -ErrorAction Stop
      Write-Host "  已删除桌面快捷方式：$l"
    } catch {
      Write-Host "  删除快捷方式失败：$($_.Exception.Message)" -ForegroundColor Yellow
    }
  }
}
$ico = Join-Path $env:LOCALAPPDATA 'OrangeJuiceMusic\OrangeJuiceMusic.ico'
if (Test-Path -LiteralPath $ico) { Remove-Item -LiteralPath $ico -Force -ErrorAction SilentlyContinue }

$old = @(Get-AppxPackage -Name $pkgName -ErrorAction SilentlyContinue)
if ($old.Count -eq 0) {
  Write-Host '  没有检测到已安装的橙汁音乐。' -ForegroundColor Yellow
  Pause-Exit 0
}

foreach ($p in $old) {
  try {
    Remove-AppxPackage -Package $p.PackageFullName -ErrorAction Stop
    Write-Host "  已卸载：$($p.PackageFullName)" -ForegroundColor Green
  } catch {
    Write-Host "  卸载失败：$($_.Exception.Message)" -ForegroundColor Red
    Pause-Exit 1
  }
}

Write-Host ''
Write-Host "  用户数据仍保留在：$env:LOCALAPPDATA\OrangeJuiceMusic\data"
Write-Host '  如需彻底清空，手动删除该目录即可。'
Write-Host ''
Pause-Exit 0
