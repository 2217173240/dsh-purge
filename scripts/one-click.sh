#!/bin/sh
# one-click.sh —— 一键体检、快照、收敛副本、漂移检测与应用补丁（幂等）
#
# 用法:
#   sh scripts/one-click.sh [选项]
#     --profile <name>   目标 profile（默认 desktop）
#     --host <aiBase>    指定 @deepseek-ai 宿主目录（默认自动探测）
#     --link             用符号链接将 profile/node_modules/dsh-purge 指向本仓库
#     --copy             用完整镜像复制同步（默认）
#     --dry-run          只做体检、版本兼容检查与漂移报告，不写盘
#     --check            同 --dry-run
#     --unseal           macOS 上显式允许 CLI 直接解包密封 app.asar（仅在首次打开通过 Gatekeeper 之后使用）
#     --skip-snapshot    跳过 apply 前快照
#     --help             显示帮助
set -eu

REPO="$(cd "$(dirname "$0")/.." && pwd)"
DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
PROFILE="desktop"
HOST_ARG=""
SYNC_MODE="auto"
DRY_RUN=0
SKIP_SNAPSHOT=0
ALLOW_UNSEAL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE="${2:?--profile 需要参数}"; shift 2 ;;
    --host) HOST_ARG="${2:?--host 需要参数}"; shift 2 ;;
    --link) SYNC_MODE="link"; shift ;;
    --copy) SYNC_MODE="copy"; shift ;;
    --dry-run|--check) DRY_RUN=1; shift ;;
    --unseal) ALLOW_UNSEAL=1; shift ;;
    --skip-snapshot) SKIP_SNAPSHOT=1; shift ;;
    -h|--help)
      sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "未知参数: $1" >&2
      exit 2
      ;;
  esac
done

# auto 模式：若目标已是符号链接则保持 link，否则用 copy（无意外替换）。
if [ "$SYNC_MODE" = "auto" ]; then
  if [ -L "$DSH_HOME_DIR/profiles/$PROFILE/node_modules/dsh-purge" ]; then
    SYNC_MODE="link"
  else
    SYNC_MODE="copy"
  fi
fi

echo "== dsh-purge one-click =="
echo "repo:    $REPO"
echo "profile: $PROFILE"
echo "mode:    $([ "$DRY_RUN" -eq 1 ] && echo dry-run || echo apply) / sync=$SYNC_MODE"

# 1. 环境与版本对齐检查（DSH / Cordis / Node / Protocol / Power / REA / ARTEX）
node --input-type=module -e '
import fs from "node:fs";
import * as core from "'"$REPO"'/lib/core.js";
import * as power from "'"$REPO"'/lib/power.js";
import * as startupCache from "'"$REPO"'/lib/startup-cache.js";
import * as artex from "'"$REPO"'/lib/artex/index.js";
const dshHome = process.env.DSH_HOME || core.findDshHome();
const aiBase = "'"$HOST_ARG"'" || core.findAiBase() || "";
const compat = aiBase ? core.hostCompat(aiBase) : { known: false, ok: null, host: "", target: core.liveHostTargets().join(" / "), protocol: null, protocolOk: null };
let cordisVer = "";
try { if (aiBase) cordisVer = JSON.parse(fs.readFileSync(aiBase + "/cordis/package.json", "utf8")).version || ""; } catch {}
const pwr = power.readPowerFile(dshHome);
const reaSpec = startupCache.configuredReaSpec(dshHome);
const reaCache = reaSpec ? startupCache.resolveReaNpxCache(reaSpec.spec) : null;
const artexStatus = await artex.probeArtexHealth();
console.log("node:    " + process.version);
console.log("host:    " + (aiBase || "(not found)"));
console.log("dsh:     " + (compat.host || "unknown") + " (targets: " + compat.target + ", ok=" + compat.ok + ")");
console.log("cordis:  " + (cordisVer || "unknown"));
console.log("proto:   " + (compat.protocol ?? "n/a") + (compat.protocolOk === null ? "" : " (ok=" + compat.protocolOk + ")"));
console.log("power:   " + (pwr.enabled ? "ON" : "OFF") + " (" + pwr.source + ")");
console.log("rea:     " + (reaSpec ? reaSpec.spec + " (npx_cache=" + (reaCache ? "hit" : "miss") + ")" : "unconfigured"));
console.log("artex:   " + (artexStatus.ready ? "ready " + artexStatus.url + (artexStatus.version ? " v" + artexStatus.version : "") : "offline (" + artexStatus.url + ", " + artexStatus.reason + ")"));
'

# 2. 漂移体检
echo ""
echo "== drift report =="
if [ -n "$HOST_ARG" ]; then
  node "$REPO/scripts/drift-report.mjs" "$HOST_ARG"
else
  node "$REPO/scripts/drift-report.mjs"
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo ""
  echo "dry-run 完成：未修改宿主或 profile 文件。"
  exit 0
fi

# 3. 同步 / 收敛 profile 副本
echo ""
echo "== sync profile =="
if [ -d "$DSH_HOME_DIR/profiles/$PROFILE/node_modules" ]; then
  sh "$REPO/scripts/sync-installed.sh" "$PROFILE" "--$SYNC_MODE"
else
  echo "跳过 sync：未找到 $DSH_HOME_DIR/profiles/$PROFILE/node_modules"
fi

# 4. 密封桌面端解包护栏：macOS 上新装/升级后的 .app 必须先在密封态启动一次通过 Gatekeeper，
#    未通过首启核验前直接解包 app.asar 会破坏 _CodeSignature 并触发「已损坏，无法打开」。
if [ -z "$HOST_ARG" ]; then
  ALLOW_UNSEAL="$ALLOW_UNSEAL" node --input-type=module -e '
import fs from "node:fs";
import * as core from "'"$REPO"'/lib/core.js";
import { renameAsarAside } from "'"$REPO"'/lib/extract-asar.js";
if (core.desktopAsarStillSealed()) {
  if (process.platform === "darwin" && process.env.ALLOW_UNSEAL !== "1") {
    console.error("[gatekeeper] 检测到 macOS 密封 app.asar：请先正常打开一次 DeepSeek Harness 通过系统首启公证核验，然后在应用内 dsh-purge 面板点「应用」，或确认首启通过后再加 --unseal 执行。");
    process.exit(2);
  }
  const res = await core.openSealedDesktopHost({ forApply: true });
  if (res.extracted && res.archive) core.writeUnpackedAsarStamp(res.archive);
  if (res.asar && fs.existsSync(res.asar)) renameAsarAside(res.asar);
  console.log("unpacked sealed app.asar -> " + (res.aiBase || "(none)"));
}
'
fi

# 5. 快照（仅在未指定 --skip-snapshot 时）
if [ "$SKIP_SNAPSHOT" -eq 0 ]; then
  echo ""
  echo "== snapshot host =="
  if [ -n "$HOST_ARG" ]; then
    node "$REPO/scripts/snapshot-host.mjs" "$HOST_ARG"
  else
    node "$REPO/scripts/snapshot-host.mjs"
  fi
fi

# 5. 应用清洗（幂等，自动备份 + 写后语法校验 + 失败单文件回滚）
echo ""
echo "== apply patches =="
if [ -n "$HOST_ARG" ]; then
  DSH_BASE="$HOST_ARG" node "$REPO/bin/dsh-purge.js" --apply
else
  node "$REPO/bin/dsh-purge.js" --apply
fi
