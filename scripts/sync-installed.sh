#!/bin/sh
# sync-installed.sh —— 把维护仓库同步到 profile 实际加载路径（支持 --link 符号链接收敛）
#
# 用法:
#   scripts/sync-installed.sh [profile]          # 完整镜像同步（含 lib/bin/presets/skills/scripts/docs/client.js/cordis.patch.yml/package.json）
#   scripts/sync-installed.sh [profile] --link   # 符号链接收敛：node_modules/dsh-purge 直接指向本仓库
set -eu

PROFILE="desktop"
MODE="copy"
for arg in "$@"; do
  case "$arg" in
    --link) MODE="link" ;;
    --copy) MODE="copy" ;;
    -h|--help)
      echo "用法: scripts/sync-installed.sh [profile] [--link|--copy]"
      exit 0
      ;;
    *) PROFILE="$arg" ;;
  esac
done

SRC="$(cd "$(dirname "$0")/.." && pwd)"
PROFILE_DIR="${DSH_HOME:-$HOME/.dsh}/profiles/$PROFILE"
NM_DIR="$PROFILE_DIR/node_modules"
DST="$NM_DIR/dsh-purge"

if [ ! -d "$NM_DIR" ]; then
  echo "找不到 profile node_modules: $NM_DIR" >&2
  exit 1
fi

if [ "$MODE" = "link" ]; then
  if [ -L "$DST" ]; then
    CUR="$(readlink "$DST")"
    if [ "$CUR" = "$SRC" ]; then
      echo "已是符号链接: $DST -> $SRC"
      node -e "console.log('installed version=' + require('$DST/package.json').version)" 2>/dev/null || true
      exit 0
    fi
    rm "$DST"
  elif [ -e "$DST" ]; then
    BACKUP="${DST}.bak-$(date +%Y%m%d-%H%M%S)"
    mv "$DST" "$BACKUP"
    echo "已备份旧副本至: $BACKUP"
  fi
  ln -s "$SRC" "$DST"
  echo "已建立符号链接: $DST -> $SRC"
  node -e "console.log('installed version=' + require('$DST/package.json').version)" 2>/dev/null || true
  exit 0
fi

# copy 模式：若原路径是 symlink，先移除再建实目录，避免 rsync 反向覆盖仓库。
if [ -L "$DST" ]; then
  rm "$DST"
fi
mkdir -p "$DST"
rsync -a --delete "$SRC/lib/" "$DST/lib/"
[ -d "$SRC/bin" ] && rsync -a --delete "$SRC/bin/" "$DST/bin/"
[ -d "$SRC/scripts" ] && rsync -a --delete "$SRC/scripts/" "$DST/scripts/"
[ -d "$SRC/docs" ] && rsync -a --delete "$SRC/docs/" "$DST/docs/"
[ -d "$SRC/presets" ] && rsync -a --delete "$SRC/presets/" "$DST/presets/"
[ -d "$SRC/skills" ] && rsync -a --delete "$SRC/skills/" "$DST/skills/"
[ -f "$SRC/client.js" ] && cp "$SRC/client.js" "$DST/client.js"
[ -f "$SRC/cordis.patch.yml" ] && cp "$SRC/cordis.patch.yml" "$DST/cordis.patch.yml"
[ -f "$SRC/LICENSE" ] && cp "$SRC/LICENSE" "$DST/LICENSE"
[ -f "$SRC/README.md" ] && cp "$SRC/README.md" "$DST/README.md"
[ -f "$SRC/README.zh-CN.md" ] && cp "$SRC/README.zh-CN.md" "$DST/README.zh-CN.md"
cp "$SRC/package.json" "$DST/package.json"
echo "已同步: $SRC -> $DST"
node -e "console.log('installed version=' + require('$DST/package.json').version)" 2>/dev/null || true
