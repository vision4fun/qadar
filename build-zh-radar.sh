#!/usr/bin/env bash
# 汉化版构建入口（不含网关补丁，仅生成单集群中文版 Radar 二进制）：前端用 vite.config.zh.ts 注入 l10n，
# 其余步骤复用官方 Makefile 目标。radar/ 仓库零修改。
#
# 用法: ./build-zh.sh
# 产物: radar/radar（内嵌汉化前端）
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
RADAR="$HERE/radar"
export CGO_ENABLED="${CGO_ENABLED:-0}"
export GOFLAGS="${GOFLAGS:--buildvcs=false}"

test -d "$RADAR/node_modules" || (cd "$RADAR" && npm install)
test -e "$HERE/node_modules" || ln -s "$RADAR/node_modules" "$HERE/node_modules"

echo "Building frontend (zh-CN)..."
(cd "$RADAR/web" && npm run tsc && npx vite build --config "$HERE/ui/vite.config.zh.ts")

make -C "$RADAR" embed backend
echo "Build complete (zh-CN): $RADAR/radar"