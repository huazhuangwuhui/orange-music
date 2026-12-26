# 橙汁音乐 · MSIX 安装脚本
# 需要管理员权限。推荐双击同目录的「安装-橙汁音乐.bat」（会自动提权），不要直接双击 .msix。
# 手动运行：在管理员 PowerShell 里执行
#   powershell -ExecutionPolicy Bypass -File .\install.ps1
#Requires -RunAsAdministrator

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$pkgName = 'OrangeJuiceMusic.ChengzhiMusic'
$cer = Join-Path $here 'OrangeJuiceMusic.cer'
$msix = Get-ChildItem -LiteralPath $here -Filter '*.msix' | Select-Object -First 1

function Pause-Exit($code) {
  if (-not $env:CZ_NO_PAUSE) { Read-Host '按回车关闭' | Out-Null }
  exit $code
}

function Fail($msg) {
  Write-Host ''
  Write-Host "  安装失败：$msg" -ForegroundColor Red
  Write-Host ''
  Pause-Exit 1
}

Write-Host ''
Write-Host '  橙汁音乐 · 安装程序' -ForegroundColor DarkYellow
Write-Host '  ------------------------------------------'

if (-not $msix) { Fail '同目录下没有找到 .msix 安装包，请把脚本和安装包放在一起。' }
if (-not (Test-Path $cer)) { Fail '同目录下没有找到 OrangeJuiceMusic.cer 证书文件。' }
Write-Host "  安装包：$($msix.Name)  ($([math]::Round($msix.Length / 1MB, 1)) MB)"

# ---------- 1/3 信任签名证书 ----------
$want = ''
try {
  $want = (New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($cer)).Thumbprint
} catch {
  Fail "读取证书文件失败：$($_.Exception.Message)"
}

$tpStore = 'Cert:\LocalMachine\TrustedPeople'
$hasTp = Get-ChildItem -Path $tpStore -ErrorAction SilentlyContinue | Where-Object { $_.Thumbprint -eq $want }
if ($hasTp) {
  Write-Host '  [1/4] 签名证书已受信任，跳过导入。'
} else {
  Write-Host '  [1/4] 导入签名证书到「受信任人」…'
  Import-Certificate -FilePath $cer -CertStoreLocation $tpStore | Out-Null
}

$sig = Get-AuthenticodeSignature -FilePath $msix.FullName
if ($sig.Status -ne 'Valid') {
  # 少数系统要求自签名证书同时存在于本机根存储，才能建出完整证书链
  Write-Host '        证书链不完整，补信任到本机「受信任的根证书颁发机构」…'
  $hasRoot = Get-ChildItem -Path 'Cert:\LocalMachine\Root' -ErrorAction SilentlyContinue | Where-Object { $_.Thumbprint -eq $want }
  if (-not $hasRoot) {
    Import-Certificate -FilePath $cer -CertStoreLocation 'Cert:\LocalMachine\Root' | Out-Null
  }
  $sig = Get-AuthenticodeSignature -FilePath $msix.FullName
}
if ($sig.Status -ne 'Valid') {
  Fail "安装包签名校验未通过（状态：$($sig.Status)）。证书文件与安装包可能不匹配，请重新下载整套文件。"
}
Write-Host '        签名校验：通过' -ForegroundColor Green

# ---------- 2/3 关闭旧进程、移除旧版本 ----------
Get-Process -Name 'OrangeJuiceMusic' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 900

$old = @(Get-AppxPackage -Name $pkgName -ErrorAction SilentlyContinue)
if ($old.Count -gt 0) {
  Write-Host '  [2/4] 检测到已安装的版本，先卸载旧包（用户数据与登录状态都不受影响）…'
  foreach ($p in $old) {
    try { Remove-AppxPackage -Package $p.PackageFullName -ErrorAction Stop }
    catch { Fail "卸载旧版本失败：$($_.Exception.Message)" }
  }
} else {
  Write-Host '  [2/4] 全新安装。'
}

# ---------- 3/4 安装 ----------
Write-Host '  [3/4] 正在安装，请稍候（约 10-30 秒）…'
try {
  Add-AppxPackage -Path $msix.FullName -ForceApplicationShutdown -ErrorAction Stop
} catch {
  $m = $_.Exception.Message
  $code = ''
  if ($m -match '0x[0-9A-Fa-f]{8}') { $code = $Matches[0] }
  $hint = ''
  if ($code -eq '0x800B010A') { $hint = '证书仍未被信任，请确认是以管理员身份运行，并检查是否被安全软件拦截了证书导入。' }
  elseif ($code -eq '0x80073CF3') { $hint = '依赖包缺失或版本冲突，请先运行系统更新。' }
  elseif ($code -eq '0x80073D02') { $hint = '应用还在运行，请先完全退出橙汁音乐再试。' }
  elseif ($code -eq '0x80073CF9') { $hint = '系统盘空间不足或 WindowsApps 目录被占用。' }
  Fail ("$m" + $(if ($code) { "（错误码 $code）" } else { '' }) + $(if ($hint) { "`n         提示：$hint" } else { '' }))
}

$now = Get-AppxPackage -Name $pkgName -ErrorAction SilentlyContinue
if (-not $now) { Fail '安装命令已执行，但系统里查不到该应用包。' }

# ---------- 3b/4 清掉旧版本留下的运行缓存（每次更新自动清，避免旧数据串进来） ----------
# 只清可再生的缓存：图片/歌词缓存、Edge 登录用 profile、旧版残留进程；
# 登录态与用户数据（cookies / library / catalog / downloads）不动，程序启动时也会按版本号再清一次。
try {
  $czData = Join-Path $env:LOCALAPPDATA 'OrangeJuiceMusic\data'
  foreach ($d in @('cache', 'edge-profile')) {
    $p = Join-Path $czData $d
    if (Test-Path -LiteralPath $p) {
      Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  Write-Host '  [3b/4] 已清旧版本缓存（图片/歌词缓存、登录临时 profile）。'
} catch { }

# ---------- 4/4 创建桌面快捷方式 ----------
Write-Host '  [4/4] 创建桌面快捷方式…'

# MSIX 应用不能直接指向 exe 启动（会丢包身份），标准做法是 explorer.exe + shell:AppsFolder\<包家族名>!<应用ID>
$pfn = $now.PackageFamilyName
$appId = 'App'
try {
  $m = Get-AppxPackageManifest $now -ErrorAction Stop
  $first = @($m.Package.Applications.Application)[0]
  if ($first -and $first.Id) { $appId = $first.Id }
} catch { }
$aumid = "$pfn!$appId"

# 图标：优先用与安装包放在一起的 AppIcon.ico；找不到就从安装后的包里现做一个
$icoDir = Join-Path $env:LOCALAPPDATA 'OrangeJuiceMusic'
$icoPath = Join-Path $icoDir 'OrangeJuiceMusic.ico'
try {
  if (-not (Test-Path -LiteralPath $icoDir)) { New-Item -ItemType Directory -Force -Path $icoDir | Out-Null }
  $icoSrc = Join-Path $here 'AppIcon.ico'
  if (Test-Path -LiteralPath $icoSrc) {
    Copy-Item -LiteralPath $icoSrc -Destination $icoPath -Force
  } elseif (-not (Test-Path -LiteralPath $icoPath)) {
    $png = Join-Path $now.InstallLocation 'Assets\icon_256.png'
    if (Test-Path -LiteralPath $png) {
      # 单张 256px PNG 直接塞进 ICO 容器（Vista 起支持 PNG 压缩的图标项），省掉额外的绘图依赖
      $data = [System.IO.File]::ReadAllBytes($png)
      $ms = New-Object System.IO.MemoryStream
      $bw = New-Object System.IO.BinaryWriter($ms)
      $bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]1)
      $bw.Write([byte]0); $bw.Write([byte]0); $bw.Write([byte]0); $bw.Write([byte]0)
      $bw.Write([uint16]1); $bw.Write([uint16]32)
      $bw.Write([uint32]$data.Length); $bw.Write([uint32]22)
      $bw.Write($data); $bw.Flush()
      [System.IO.File]::WriteAllBytes($icoPath, $ms.ToArray())
      $bw.Dispose(); $ms.Dispose()
    }
  }
} catch {
  Write-Host "        图标准备失败（不影响启动）：$($_.Exception.Message)" -ForegroundColor Yellow
  $icoPath = ''
}

# 桌面位置：提权一般不换账户；万一换了，按 explorer.exe 的属主找回真正的桌面
$desktops = [System.Collections.Generic.List[string]]::new()
$d = [Environment]::GetFolderPath('Desktop')
if ($d -and (Test-Path -LiteralPath $d)) { $desktops.Add($d) }
try {
  $exp = Get-CimInstance Win32_Process -Filter "Name='explorer.exe'" -ErrorAction Stop | Select-Object -First 1
  if ($exp) {
    $owner = Invoke-CimMethod -InputObject $exp -MethodName GetOwner -ErrorAction Stop
    if ($owner -and $owner.User -and $owner.User -ne $env:USERNAME) {
      $d2 = 'C:\Users\' + $owner.User + '\Desktop'
      if (Test-Path -LiteralPath $d2) { $desktops.Add($d2) }
    }
  }
} catch { }
if ($desktops.Count -eq 0) { $desktops.Add((Join-Path $env:USERPROFILE 'Desktop')) }

$made = @()
foreach ($dt in ($desktops | Select-Object -Unique)) {
  if (-not (Test-Path -LiteralPath $dt)) { continue }
  $lnk = Join-Path $dt '橙汁音乐.lnk'
  try {
    $wsh = New-Object -ComObject WScript.Shell
    $sc = $wsh.CreateShortcut($lnk)
    $sc.TargetPath = Join-Path $env:WINDIR 'explorer.exe'
    $sc.Arguments = 'shell:AppsFolder\' + $aumid
    $sc.Description = '橙汁音乐 · B站 / 网易云 / QQ音乐 三音源播放器'
    if ($icoPath) { $sc.IconLocation = $icoPath + ',0' }
    $sc.WindowStyle = 1
    $sc.Save()
    [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($wsh)
    $made += $lnk
  } catch {
    Write-Host "        桌面快捷方式创建失败：$($_.Exception.Message)" -ForegroundColor Yellow
  }
}
if ($made.Count -gt 0) {
  Write-Host "        已创建：$($made -join '  ；  ')" -ForegroundColor Green
} else {
  Write-Host '        未能创建桌面快捷方式（不影响使用，可从开始菜单打开）' -ForegroundColor Yellow
}

Write-Host ''
Write-Host '  安装完成！' -ForegroundColor Green
Write-Host "  版本：$($now.Version)"
Write-Host '  启动：桌面「橙汁音乐」快捷方式，或开始菜单搜索「橙汁音乐」'
Write-Host '        右键快捷方式可固定到任务栏 / 开始屏幕'
Write-Host "  数据：$env:LOCALAPPDATA\OrangeJuiceMusic\data（卸载不会删除）"
Write-Host ''
Pause-Exit 0
