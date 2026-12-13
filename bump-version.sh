#!/usr/bin/env bash
# 橙汁音乐 · 版本号单一来源管理
# version.txt 是唯一版本源；本脚本把它同步到 manifest / csproj。
# 用法：
#   bash bump-version.sh            # 把当前 version.txt 同步到各文件
#   bash bump-version.sh --bump     # 末位 +1（1.4.3.0 → 1.4.4.0）后同步
#   bash bump-version.sh 1.5.0.0    # 设为指定版本后同步
set -e
ROOT="$(cd "$(dirname "$0")" && pwd)"
VF="$ROOT/version.txt"
MANIFEST="$ROOT/build/AppxManifest.xml"
CSPROJ="$ROOT/src/OrangeJuiceMusic.csproj"

# 读取当前版本
VER="$(tr -d ' \r\n' < "$VF")"

# 参数处理
if [ "${1:-}" = "--bump" ]; then
  IFS='.' read -r a b c d <<< "$VER"
  d=$(( ${d:-0} + 1 ))
  VER="$a.$b.$c.$d"
  printf '%s\n' "$VER" > "$VF"
elif [ -n "${1:-}" ]; then
  VER="$1"
  printf '%s\n' "$VER" > "$VF"
fi

# 校验格式：四段数字
if ! echo "$VER" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$'; then
  echo "版本号格式错误：$VER（应为 x.x.x.x）" >&2
  exit 1
fi
# 三段式（csproj <Version> 用前三段）
VER3="$(echo "$VER" | cut -d. -f1-3)"

# 同步到 manifest
python - "$MANIFEST" "$VER" <<'EOF'
import sys, re
p, v = sys.argv[1], sys.argv[2]
s = open(p, encoding='utf-8').read()
s2 = re.sub(r'(<Identity[^>]*?Version=")[^"]*(")', lambda m: m.group(1)+v+m.group(2), s, count=1)
if s2 == s and v not in s:
    print('警告：manifest 未找到 Version 字段', file=sys.stderr)
open(p, 'w', encoding='utf-8').write(s2)
EOF

# 同步到 csproj（FileVersion 四段 / Version 三段）
python - "$CSPROJ" "$VER" "$VER3" <<'EOF'
import sys, re
p, v, v3 = sys.argv[1], sys.argv[2], sys.argv[3]
s = open(p, encoding='utf-8').read()
s = re.sub(r'(<FileVersion>)[^<]*(</FileVersion>)', lambda m: m.group(1)+v+m.group(2), s, count=1)
s = re.sub(r'(<Version>)[^<]*(</Version>)', lambda m: m.group(1)+v3+m.group(2), s, count=1)
open(p, 'w', encoding='utf-8').write(s)
EOF

echo "版本：$VER（csproj: $VER3）已同步到 manifest / csproj"
