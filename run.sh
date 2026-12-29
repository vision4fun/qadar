#!/usr/bin/env bash
# 本地开发启动脚本：取代旧 --dev 的 Go 内硬编码默认值，改默认值只需编辑本文件。
# 所有默认值均可用同名环境变量覆盖，额外参数原样透传给网关（显式 flag 优先）。
#
# 前置：PG 与 Dex 容器已启动、./build.sh 已产出二进制（见 docs/multicluster.md）。
# 用法: ./run.sh [--listen-address 0.0.0.0 ...]
#   PORT=9291 OIDC_ISSUER=https://idp.example.com ./run.sh
#   PUBLIC_URL=http://localhost:9273 ./run.sh   # 前端热更新开发
#   DINGTALK_CLIENT_ID=<AppKey> DINGTALK_CLIENT_SECRET=<AppSecret> ./run.sh
#     ↑ 钉钉扫码登录（无需 Dex/OIDC；回调 <PUBLIC_URL>/auth/callback 需登记在钉钉应用）
#     可选 DINGTALK_CORP_ID=<组织corpId>：仅本组织成员可登录
#   FEISHU_CLIENT_ID=<AppID> FEISHU_CLIENT_SECRET=<AppSecret> ./run.sh
#     ↑ 飞书授权登录（无需 Dex/OIDC；回调 <PUBLIC_URL>/auth/callback 需登记在飞书应用重定向 URL）
#     可选 FEISHU_TENANT_KEY=<租户tenant_key>：仅本组织成员可登录
set -euo pipefail
# 路径一律相对脚本自身位置（+ /bin 等），任意工作目录调用均可。
HERE="$(dirname "$0")"

# PG_DSN 是本地脚本兼容别名；没有任何数据库配置时才使用本地测试库。
if [ -z "${RADAR_TIMELINE_POSTGRES_DSN:-}" ]; then
  if [ -n "${PG_DSN:-}" ]; then
    export RADAR_TIMELINE_POSTGRES_DSN="$PG_DSN"
  elif [ -z "${RADAR_POSTGRES_HOST:-}${RADAR_POSTGRES_PORT:-}${RADAR_POSTGRES_USER:-}${RADAR_POSTGRES_PASSWORD:-}${RADAR_POSTGRES_DATABASE:-}${RADAR_POSTGRES_SSLMODE:-}" ]; then
    export RADAR_TIMELINE_POSTGRES_DSN='postgres://radar:radar@127.0.0.1:55432/radar?sslmode=disable'
  fi
fi
OIDC_ISSUER="${OIDC_ISSUER:-http://localhost:5556/dex}"
OIDC_CLIENT_ID="${OIDC_CLIENT_ID:-radar}"
OIDC_CLIENT_SECRET="${OIDC_CLIENT_SECRET:-radar-secret}"
# 钉钉/飞书登录模式：设置凭据后替代 OIDC（三者互斥，见 gateway/config.go）。
DINGTALK_CLIENT_ID="${DINGTALK_CLIENT_ID:-}"
DINGTALK_CLIENT_SECRET="${DINGTALK_CLIENT_SECRET:-}"
DINGTALK_CORP_ID="${DINGTALK_CORP_ID:-}"
FEISHU_CLIENT_ID="${FEISHU_CLIENT_ID:-}"
FEISHU_CLIENT_SECRET="${FEISHU_CLIENT_SECRET:-}"
FEISHU_TENANT_KEY="${FEISHU_TENANT_KEY:-}"
PORT="${PORT:-9290}"
# 浏览器可见入口（OIDC 回调由它推导）；默认与 Go 侧一致，热更新开发时指向 vite。
PUBLIC_URL="${PUBLIC_URL:-http://localhost:$PORT}"
RADAR_BIN="${RADAR_BIN:-$HERE/radar/radar}"
GW_BIN="$HERE/bin/radar-multicluster"

test -x "$GW_BIN" || { echo "missing $GW_BIN — run ./build.sh first" >&2; exit 1; }
test -x "$RADAR_BIN" || { echo "missing $RADAR_BIN — run ./build.sh first" >&2; exit 1; }

if [ -n "$DINGTALK_CLIENT_ID" ]; then
  AUTH_ARGS=(--auth-dingtalk-client-id "$DINGTALK_CLIENT_ID" --auth-dingtalk-client-secret "$DINGTALK_CLIENT_SECRET")
  if [ -n "$DINGTALK_CORP_ID" ]; then
    AUTH_ARGS+=(--auth-dingtalk-corp-id "$DINGTALK_CORP_ID")
  fi
elif [ -n "$FEISHU_CLIENT_ID" ]; then
  AUTH_ARGS=(--auth-feishu-client-id "$FEISHU_CLIENT_ID" --auth-feishu-client-secret "$FEISHU_CLIENT_SECRET")
  if [ -n "$FEISHU_TENANT_KEY" ]; then
    AUTH_ARGS+=(--auth-feishu-tenant-key "$FEISHU_TENANT_KEY")
  fi
else
  AUTH_ARGS=(--auth-oidc-issuer "$OIDC_ISSUER" --auth-oidc-client-id "$OIDC_CLIENT_ID" --auth-oidc-client-secret "$OIDC_CLIENT_SECRET")
  # Dex 配置缺失时按当前 OIDC 参数生成（回调由 --public-url 推导，与启动参数一致）。
  if [ ! -f "$HERE/dev/dex.yaml" ]; then
    "$GW_BIN" --dex-config "$HERE/dev/dex.yaml" --port "$PORT" \
      --public-url "$PUBLIC_URL" \
      "${AUTH_ARGS[@]}"
  fi
fi

exec "$GW_BIN" \
  --port "$PORT" \
  --public-url "$PUBLIC_URL" \
  --radar-bin "$RADAR_BIN" \
  "${AUTH_ARGS[@]}" \
  "$@"