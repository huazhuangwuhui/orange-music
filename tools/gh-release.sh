#!/usr/bin/env bash
# 建草稿 Release 并上传安装包（文件名必须英文：GitHub 会剔除非 ASCII 字符）
# 用法：bash tools/gh-release.sh <版本号>   例：bash tools/gh-release.sh 1.10.0.0
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO="huazhuangwuhui/orange-music"
VER="${1:?需要版本号，例：1.10.0.0}"
TAG="v$VER"
REL="$ROOT/发布"

TOKEN="$(printf 'protocol=https\nhost=github.com\n\n' | git credential fill | sed -n 's/^password=//p')"
[ -n "$TOKEN" ] || { echo "拿不到 GitHub 凭据"; exit 1; }

API="https://api.github.com/repos/$REPO"
UP="https://uploads.github.com/repos/$REPO"
PROXY="${HTTPS_PROXY:-}"
CURL=(curl -sS -m 1800 --retry 3)
[ -n "$PROXY" ] && CURL+=(-x "$PROXY")

BODY=$(python - "$VER" <<'PY'
import json, sys
v = sys.argv[1]
print(json.dumps({
    "tag_name": "v" + v,
    "target_commitish": "main",
    "name": "橙汁音乐 " + v + " —— 引擎全面 C# 化",
    "draft": True,
    "prerelease": False,
    "body": (
        "## 这次最大的变化：播放引擎不再是独立进程\n\n"
        "- 原来要额外拉起一个 Node 运行时跑引擎；现在引擎编译进主程序，进程内直接监听 127.0.0.1，"
        "省掉一整套运行时和约 30MB 安装体积。\n"
        "- 安装包 98MB → 66MB，绿色版 98MB → 66MB，解压后 252MB → 170MB。\n"
        "- 播放、搜索、歌词、下载、更新全部走本机回环地址，不再占用额外端口进程。\n\n"
        "## 你不需要做任何迁移\n\n"
        "- 登录态、歌单、听歌记录、下载历史都在原位置，覆盖安装后直接沿用。\n\n"
        "## 顺手修掉的问题\n\n"
        "- 歌单偶发显示为空（大歌单一次拉取被上游截断时自动分批重试）。\n"
        "- 首屏账号资料偶尔不显示昵称头像（已登录但缓存为空时自动补拉）。\n\n"
        "## 发现页「今日推荐」改版\n\n"
        "- 大卡改成浅橘配色，去掉了卡片行底部那条滚动条。\n"
        "- 改成左右翻页按钮（鼠标移上去才浮出，一次翻一屏，到头自动收起）。\n"
        "- 修掉部分曲目没有封面导致的空白方块：能借到同名专辑封面就补上，借不到显示音符占位。\n\n"
        "## 安装\n\n"
        "1. 解压后先运行「安装-橙汁音乐.bat」（会自动请求管理员权限并导入证书）。\n"
        "2. 也可以走绿色版压缩包，解压即用。\n"
    ),
}, ensure_ascii=False))
PY
)

echo "==> 1/2 建草稿 Release $TAG"
RESP=$("${CURL[@]}" -X POST "$API/releases" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Accept: application/vnd.github+json" \
  -d "$BODY")
RID=$(echo "$RESP" | python -c "import sys,json;print(json.load(sys.stdin).get('id',''))")
[ -n "$RID" ] || { echo "建 Release 失败：$RESP"; exit 1; }
echo "    release id=$RID"

echo "==> 2/2 上传安装包"
upload() {   # upload <本地文件> <远端文件名> <Content-Type>
  local f="$1" name="$2" ct="$3"
  [ -f "$f" ] || { echo "    跳过（不存在）：$f"; return 0; }
  for i in 1 2 3 4; do
    code=$("${CURL[@]}" -o /tmp/gh-up.log -w '%{http_code}' -X POST \
      "$UP/releases/$RID/assets?name=$name" \
      -H "Authorization: Bearer $TOKEN" \
      -H "Content-Type: $ct" \
      --data-binary @"$f")
    if [ "$code" = "201" ]; then
      echo "    $name  上传成功（$(du -h "$f" | cut -f1)）"
      return 0
    fi
    echo "    $name  第 $i 次失败 http=$code，重试"
    sleep 3
  done
  echo "    $name  上传失败"
  return 1
}

upload "$REL/橙汁音乐_${VER}_x64.msix"          "OrangeJuiceMusic_${VER}_x64.msix"        "application/octet-stream"
upload "$REL/橙汁音乐-${VER}-绿色版.zip"        "OrangeJuiceMusic_${VER}_portable.zip"    "application/zip"
upload "$REL/OrangeJuiceMusic.cer"              "OrangeJuiceMusic.cer"                    "application/x-x509-ca-cert"

echo "完成：草稿 Release「$TAG」已就绪，去网页点 Publish 即可公开"
