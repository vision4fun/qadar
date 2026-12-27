#!/usr/bin/env bash
# 网关版一键构建：Explorer 使用原版构建，网关前端独立发布。
#   前端: vite transform 补丁（ui/patches.ts）+ 汉化 l10n
#   网关: go build -overlay 把 gateway/**/*.go（物理目录按功能域分组）
#         平铺映射为 radar 模块内的虚拟 cmd/multicluster 路径
#         （internal/auth 导入与 go.mod 依赖自然解析，包结构不变）
#
# 用法: ./build.sh
# 产物: radar/radar（原版） + bin/radar-multicluster + bin/radar-web
#
# 特殊环境可透传环境变量，例如:
#   CGO_ENABLED=0 GOFLAGS=-buildvcs=false ./build.sh
#   RADAR_HIDE_COMMUNITY=0 ./build.sh   # 保留上游社区入口（更新动态/社区/GitHub star/报告页外链）
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
RADAR="$HERE/radar"
export CGO_ENABLED="${CGO_ENABLED:-0}"
export GOFLAGS="${GOFLAGS:--buildvcs=false}"
# 默认隐藏上游社区/推广入口（ui/patches.ts 的 hideCommunityPatches）
export RADAR_HIDE_COMMUNITY="${RADAR_HIDE_COMMUNITY:-1}"

test -d "$RADAR/node_modules" || (cd "$RADAR" && npm install)
# ui 的 vite/vitest 配置从本目录解析依赖，借道 radar 的 node_modules
test -e "$HERE/node_modules" || ln -s "$RADAR/node_modules" "$HERE/node_modules"

echo "[1/4] Building standalone gateway frontend..."
(cd "$RADAR/web" && npm run tsc && npx vite build --config "$HERE/ui/vite.config.gateway.ts" --outDir "$HERE/bin/radar-web")

echo "[2/4] Building unmodified Radar Explorer with its upstream frontend..."
make -C "$RADAR" frontend
make -C "$RADAR" embed
make -C "$RADAR" backend

echo "[3/4] Generating Go overlay map..."
# go test 运行阶段需要真实目录做 chdir；空目录不被 git 跟踪，
# radar 仓库的纯净性不受影响，文件内容全部来自 overlay。
mkdir -p "$RADAR/cmd/multicluster"
# 物理目录仅做功能域分组，虚拟包仍平铺为单一 main 包：
# 递归收集所有 .go 文件、按 basename 映射，因此 basename 必须全局唯一。
dups="$(find "$HERE/gateway" -name '*.go' -exec basename {} \; | sort | uniq -d)"
if [ -n "$dups" ]; then
  echo "ERROR: duplicate gateway file basenames (overlay flattens them):" >&2
  echo "$dups" >&2
  exit 1
fi
{
  printf '{\n  "Replace": {\n'
  sep=''
  while IFS= read -r f; do
    printf '%s    "%s/cmd/multicluster/%s": "%s"' "$sep" "$RADAR" "$(basename "$f")" "$f"
    sep=$',\n'
  done < <(find "$HERE/gateway" -name '*.go' | sort)
  printf '\n  }\n}\n'
} > "$HERE/overlay.json"

echo "[4/4] Building gateway (overlay)..."
(cd "$RADAR" && go build -overlay "$HERE/overlay.json" -o "$HERE/bin/radar-multicluster" ./cmd/multicluster)

echo "Build complete:"
echo "  radar:   $RADAR/radar"
echo "  gateway: $HERE/bin/radar-multicluster"
echo "  gateway frontend: $HERE/bin/radar-web"
echo "Run: $HERE/bin/radar-multicluster --postgres-dsn ... --radar-bin $RADAR/radar"