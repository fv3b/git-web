#!/bin/bash
# 双击启动网页版 git-web（不安装 App 时使用）。
set -euo pipefail
cd "$(dirname "$0")"

PORT="${GIT_WEB_PORT:-8777}"
HEALTH="http://127.0.0.1:$PORT/api/health"
URL="http://127.0.0.1:$PORT/"

notify() {
  /usr/bin/osascript -e "display notification \"$1\" with title \"Git 工作台\"" >/dev/null 2>&1 || true
}

alert() {
  /usr/bin/osascript -e "display alert \"Git 工作台\" message \"$1\"" >/dev/null 2>&1 || true
}

if curl -fsS --max-time 1 "$HEALTH" 2>/dev/null | grep -q '"app": "git-web"'; then
  open "$URL"
  exit 0
fi

PYTHON="$(command -v python3 || true)"
if [ -z "$PYTHON" ]; then
  alert "没有找到 python3。请先安装 Xcode Command Line Tools（xcode-select --install），或直接下载 DMG 桌面版。"
  exit 1
fi

LOG_DIR="$HOME/Library/Logs/git-web"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/server.log"

nohup "$PYTHON" server.py --port "$PORT" >>"$LOG" 2>&1 &
SERVER_PID=$!

for _ in $(seq 1 50); do
  if curl -fsS --max-time 1 "$HEALTH" 2>/dev/null | grep -q '"app": "git-web"'; then
    open "$URL"
    printf 'Git 工作台已启动：%s\n服务日志：%s\n可以关闭这个终端窗口，服务会继续在后台运行。\n' "$URL" "$LOG"
    exit 0
  fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    break
  fi
  sleep 0.1
done

alert "启动失败。端口 $PORT 可能被占用，或 python3 不可用。日志：$LOG"
printf '启动失败，日志：%s\n' "$LOG" >&2
exit 1
