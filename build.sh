#!/usr/bin/env bash
# 橙汁音乐 打包脚本：发布 WinUI3 宿主 + 内嵌 Node 引擎
set -e
ROOT="$(cd "$(dirname "$0")" && pwd)"
SRC="$ROOT/src"
ENGINE="$ROOT/engine"
OUT="$ROOT/dist/app"

echo "==> 1/5 发布宿主"
python -c "import shutil,sys; shutil.rmtree(sys.argv[1], ignore_errors=True)" "$OUT"
dotnet publish "$SRC/OrangeJuiceMusic.csproj" -c Release -r win-x64 \
  -p:EnableCoreMrtTooling=false -o "$OUT" -v quiet | tail -3

echo "==> 2/5 复制引擎"
mkdir -p "$OUT/engine"
cp "$ENGINE"/*.js "$OUT/engine/"
cp "$ENGINE/package.json" "$OUT/engine/"
cp -r "$ENGINE/src" "$OUT/engine/src"
cp -r "$ENGINE/node_modules" "$OUT/engine/node_modules"

echo "==> 3/5 内嵌 Node 运行时"
NODE_BIN=""
for c in "/c/Program Files/nodejs/node.exe" "$(dirname "$(command -v node)")/node.exe"; do
  [ -f "$c" ] && NODE_BIN="$c" && break
done
if [ -n "$NODE_BIN" ]; then cp "$NODE_BIN" "$OUT/engine/node.exe"; else echo "!! 未找到 node.exe"; exit 1; fi

echo "==> 4/5 初始数据（登录态/歌单/设置）"
if [ -d "$ROOT/devdata" ]; then
  mkdir -p "$OUT/engine/seed"
  for f in cookies.json netease-cookies.json library.json; do
    [ -f "$ROOT/devdata/$f" ] && cp "$ROOT/devdata/$f" "$OUT/engine/seed/"
  done
fi

echo "==> 5/5 完成"
du -sh "$OUT"
