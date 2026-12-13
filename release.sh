#!/usr/bin/env bash
# 橙汁音乐 · 发布（覆盖式：不删除任何目录，避免批量删除限制）
set -e
set -o pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
ROOTW="$(cd "$(dirname "$0")" && pwd -W)"   # Windows 形式路径，给 makeappx/signtool 用
DIST="$ROOT/dist"
REL="$ROOT/发布"
LAYOUT="$ROOT/build/msix-layout"
KITS="/c/Program Files (x86)/Windows Kits/10/bin/10.0.26100.0/x64"
THUMB="C50A435661AE6A8C11DBC4A3D0B4DA484CBB6173"

# 版本号单一来源：version.txt → 同步 manifest/csproj，并派生所有文件名
VER="$(tr -d ' \r\n' < "$ROOT/version.txt")"
bash "$ROOT/bump-version.sh" "$VER" > /dev/null   # 确保 manifest/csproj 与 version.txt 一致
MSIX_NAME="橙汁音乐_${VER}_x64.msix"
ZIP_NAME="橙汁音乐-${VER}-绿色版.zip"
# layout 按版本号分目录：每次都是全新目录，不会有上一版残留文件混进包，
# 也就不需要每次发布前批量删除旧目录（旧目录留着，人工清理即可）
LAYOUT="$ROOT/build/msix-layout-$VER"
LAYOUTW="$ROOTW\\build\\msix-layout-$VER"
echo "==> 版本 $VER（来源 version.txt）"

echo "==> 自检（打包前回归，失败即中止）"
# 引擎已是进程内 C# 实现，回归用 C# 自检（含真实网络全链路），不再有 Node 自检
if ! dotnet run --project "$ROOT/tools/engine-check/engine-check.csproj" -c Release -v q --nologo; then
  echo "    自检未通过，终止打包"; exit 1
fi

echo "==> 0/6 关闭正在运行的实例（避免锁定输出文件）"
taskkill //IM OrangeJuiceMusic.exe //F > /dev/null 2>&1 || true
sleep 1

echo "==> 1/6 发布宿主"
dotnet publish "$ROOT/src/OrangeJuiceMusic.csproj" -c Release -r win-x64 -t:Rebuild \
  -p:EnableCoreMrtTooling=false -o "$DIST/app" -v quiet | tail -2

echo "==> 1b/6 桌面歌词：已改为主进程内 Win32 分层窗口，不再发布独立 WPF 程序"
echo "    （原有 lyric/ 目录若残留会被清掉，避免旧包混进安装包）"
rm -rf "$DIST/app/lyric"
echo "    主程序体积：$(du -sh "$DIST/app" 2>/dev/null | cut -f1)"

echo "==> 2/6 覆盖前端与初始数据"
mkdir -p "$DIST/app/engine/seed" "$DIST/app/engine/src"
cp "$ROOT/version.txt" "$DIST/app/engine/version.txt"   # 版本号供 /api/version 读取
cp -r "$ROOT/engine/src/." "$DIST/app/engine/src/"
# 引擎已进程内化：清掉历史残留的 Node 产物，避免旧包文件混进安装包
rm -rf "$DIST/app/engine/node_modules" "$DIST/app/engine/node.exe"
rm -f "$DIST/app/engine"/*.js "$DIST/app/engine/package.json" "$DIST/app/engine/package-lock.json"
for f in cookies.json netease-cookies.json library.json; do
  [ -f "$ROOT/devdata/$f" ] && cp -f "$ROOT/devdata/$f" "$DIST/app/engine/seed/"
done
echo "    绿色版：$(du -sh "$DIST/app" | cut -f1)"

echo "==> 3/6 压缩绿色版"
python - "$DIST" "$ZIP_NAME" <<'EOF'
import os, sys, zipfile
dist = sys.argv[1]
src = os.path.join(dist, 'app')
out = os.path.join(dist, sys.argv[2])
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
    for root, _, files in os.walk(src):
        for f in files:
            p = os.path.join(root, f)
            z.write(p, os.path.join('橙汁音乐', os.path.relpath(p, src)))
print('    %.1f MB' % (os.path.getsize(out)/1048576))
EOF

echo "==> 4/6 组装 MSIX 目录"
# layout 目录名带版本号，每次组装都是空目录，不存在旧文件残留
mkdir -p "$LAYOUT/Assets"
cp -r "$DIST/app/." "$LAYOUT/"
cp "$ROOT/build/msix-assets/"*.png "$LAYOUT/Assets/"
cp "$ROOT/build/AppxManifest.xml" "$LAYOUT/"

# 体积优化：只保留中英文资源，其它语言的 .mui 资源目录直接剔除（约省 3.4MB）
# 安装包每小 1MB，境外下载就少等几秒；中文用户完全用不到这 80 多种语言
cd "$LAYOUT"
for d in */; do
  name="${d%/}"
  case "$name" in
    Assets|engine|lyric|zh-Hans|zh-Hant|en-US|en-GB) continue ;;
  esac
  # 语言目录形如 ru-RU / ja-JP：两个字母-两个字母，且内含 .mui
  if [[ "$name" =~ ^[a-z]{2,3}(-[A-Za-z]{2,4})?$ ]] && ls "$name"/*.mui >/dev/null 2>&1; then
    rm -rf "$name"
  fi
done
cd "$ROOT"
echo "    已剔除多余语言资源，当前体积：$(du -sh "$LAYOUT" | cut -f1)"

echo "==> 5/6 打包并签名"
export MSYS2_ARG_CONV_EXCL="*"
MSIX="$ROOTW\\dist\\$MSIX_NAME"
pack_ok=0
for i in 1 2 3; do
  rm -f "$DIST/$MSIX_NAME"
  if "$KITS/makeappx.exe" pack /d "$LAYOUTW" /p "$MSIX" /o > /tmp/makeappx.log 2>&1; then pack_ok=1; break; fi
  echo "    makeappx 第 $i 次失败，重试："
  tail -3 /tmp/makeappx.log | sed 's/^/      /'
  sleep 2
done
[ "$pack_ok" = "1" ] || { echo "    makeappx 打包失败，终止"; exit 1; }

sign_ok=0
for i in 1 2 3; do
  if "$KITS/signtool.exe" sign /sha1 "$THUMB" /fd SHA256 /a "$MSIX" > /tmp/signtool.log 2>&1; then sign_ok=1; break; fi
  echo "    signtool 第 $i 次失败，重试："
  tail -3 /tmp/signtool.log | sed 's/^/      /'
  sleep 2
done
[ "$sign_ok" = "1" ] || { echo "    signtool 签名失败，终止"; exit 1; }
echo "    $(du -h "$DIST/$MSIX_NAME" | cut -f1) 已签名"

echo "==> 6/6 汇总到发布目录"
mkdir -p "$REL"
# 清理旧版本安装包，避免发布目录里多个版本混淆
rm -f "$REL"/橙汁音乐_*_x64.msix "$REL"/橙汁音乐-*-绿色版.zip
cp -f "$DIST/$MSIX_NAME" "$REL/"
cp -f "$DIST/$ZIP_NAME" "$REL/"
cp -f "$ROOT/build/OrangeJuiceMusic.cer" "$REL/"
cp -f "$ROOT/build/AppIcon.ico" "$REL/"
cp -f "$ROOT/build/install.ps1" "$REL/"
cp -f "$ROOT/build/uninstall.ps1" "$REL/"
cp -f "$ROOT/build/安装-橙汁音乐.bat" "$REL/"
cp -f "$ROOT/build/卸载-橙汁音乐.bat" "$REL/"
cp -f "$ROOT/build/使用说明.txt" "$REL/"
# 旧版脚本已废弃（证书导入不校验签名、不支持覆盖安装），发布目录里不再保留
rm -f "$REL/安装-橙汁音乐.ps1" "$REL/卸载-橙汁音乐.ps1"
ls -lh "$REL"
