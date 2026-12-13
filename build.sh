#!/usr/bin/env bash
# 橙汁音乐 打包脚本：发布 WinUI3 宿主（引擎已是进程内实现，不再内嵌 Node 运行时）
set -e
ROOT="$(cd "$(dirname "$0")" && pwd)"
SRC="$ROOT/src"
ENGINE="$ROOT/engine"
OUT="$ROOT/dist/app"

echo "==> 1/4 发布宿主"
python -c "import shutil,sys; shutil.rmtree(sys.argv[1], ignore_errors=True)" "$OUT"
dotnet publish "$SRC/OrangeJuiceMusic.csproj" -c Release -r win-x64 \
  -p:EnableCoreMrtTooling=false -o "$OUT" -v quiet | tail -3

echo "==> 2/4 复制前端与版本号"
mkdir -p "$OUT/engine"
cp -r "$ENGINE/src" "$OUT/engine/src"
cp "$ROOT/version.txt" "$OUT/engine/version.txt"

echo "==> 3/4 初始数据（登录态/歌单/设置）"
if [ -d "$ROOT/devdata" ]; then
  mkdir -p "$OUT/engine/seed"
  for f in cookies.json netease-cookies.json library.json; do
    [ -f "$ROOT/devdata/$f" ] && cp "$ROOT/devdata/$f" "$OUT/engine/seed/"
  done
fi

echo "==> 4/4 完成"
du -sh "$OUT"
