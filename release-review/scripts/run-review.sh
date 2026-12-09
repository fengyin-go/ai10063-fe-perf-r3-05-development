#!/usr/bin/env bash
# 按入口取证发布复核 —— 一键复现脚本（Linux arm64/Debian 12 容器已验证）。
# 步骤：准备本地 Chromium 系统库前缀 -> 启动后端/生产静态服务 ->
#       17 会话布局采样矩阵 -> 完整/缺段重放 -> 候选发布页核对与签发对账 -> 校验和。
# 用法：bash scripts/run-review.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# 1) 本地解压的 Debian 依赖库（无 root 环境下供 Playwright Chromium 使用）
LIBDIRS="$ROOT/sysdeps/root/usr/lib/aarch64-linux-gnu:$ROOT/sysdeps/root/lib/aarch64-linux-gnu"
if [ -d "$ROOT/sysdeps/root" ]; then
  export LD_LIBRARY_PATH="$LIBDIRS${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi
# CJK 字体安装在用户字体目录（sysdeps 阶段已 dpkg-deb 解压 fonts-wqy-* 到 ~/.local/share/fonts）
export HOME="${HOME:-/home/node}"

wait_health() {
  local url="$1" tries="${2:-40}" i
  for ((i=1; i<=tries; i++)); do
    if curl -fsS -m 3 "$url" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "服务未就绪: $url" >&2; return 1
}

# 2) 后端（FastAPI :8000）
if ! curl -fsS -m 3 http://127.0.0.1:8000/api/health >/dev/null 2>&1; then
  echo "[run-review] 启动后端 ..."
  ( cd /workspace/backend && .venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000 \
      > "$ROOT/backend.log" 2>&1 & )
fi
wait_health http://127.0.0.1:8000/api/health

# 3) 生产构建静态服务 + /api 反代（:4173）
if ! curl -fsS -m 3 http://127.0.0.1:4173/api/health >/dev/null 2>&1; then
  echo "[run-review] 启动生产静态服务 ..."
  ( node "$ROOT/scripts/serve-prod.mjs" > "$ROOT/prod-server.log" 2>&1 & )
fi
wait_health http://127.0.0.1:4173/api/health

# 4) 浏览器取证矩阵（基线复现 + 三操作×5 + 甲漏段复现 + 节点台账）
echo "[run-review] (1/3) 布局采样矩阵 ..."
node "$ROOT/scripts/measure.mjs"

# 5) 完整 / 缺段 / 丢段 / 旧样本路由 重放
echo "[run-review] (2/3) 重放核对 ..."
node "$ROOT/scripts/replay.mjs"

# 6) 候选发布页核对、乙替代签发、审计留痕、列表页重放对账（幂等）
echo "[run-review] (3/3) 候选发布页核对与签发 ..."
node "$ROOT/scripts/verify-release.mjs"

# 7) 证据校验和
echo "[run-review] 生成 SHA256SUMS ..."
( cd "$ROOT" && find evidence ledger replay/output replay/streams -type f \( -name '*.json' -o -name '*.jsonl' -o -name '*.png' \) \
    -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS )

echo "[run-review] 完成。报告：$ROOT/发布复核报告.md"
