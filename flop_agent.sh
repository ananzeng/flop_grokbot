#!/usr/bin/env bash
# 薄包裝：找到同目錄的 Node 腳本並執行。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
if ! command -v node >/dev/null 2>&1; then
  echo "找不到 Node.js。請先安裝 22 或更新版本：https://nodejs.org/" >&2
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "需要 Node.js 22 或更新，目前是 $(node -v)" >&2
  exit 1
fi
if [ ! -d "$ROOT/node_modules/@flop-labs/cli" ]; then
  echo "尚未安裝依賴。請先在 $ROOT 執行：npm install" >&2
  exit 1
fi
exec node "$ROOT/flop-agent.mjs" "$@"
