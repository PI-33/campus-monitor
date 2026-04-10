#!/usr/bin/env bash
# campus-monitor 进程管理
set -euo pipefail

CM_HOME="${CM_HOME:-$HOME/.campus-monitor}"
SKILL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
MONITOR_SCRIPT="$SKILL_DIR/scripts/monitor.mjs"
PID_FILE="$CM_HOME/runtime/monitor.pid"
STATUS_FILE="$CM_HOME/runtime/status.json"
LOG_DIR="$CM_HOME/logs"
LOG_FILE="$LOG_DIR/monitor.log"
CDP_PROXY_PORT="${CDP_PROXY_PORT:-3457}"

ensure_dirs() {
  mkdir -p "$CM_HOME/runtime" "$LOG_DIR"
}

is_running() {
  if [ -f "$PID_FILE" ]; then
    local pid
    pid=$(cat "$PID_FILE")
    if kill -0 "$pid" 2>/dev/null; then
      echo "$pid"
      return 0
    fi
    # PID 文件残留，清理
    rm -f "$PID_FILE"
  fi
  return 1
}

cmd_start() {
  ensure_dirs

  if pid=$(is_running); then
    echo "已在运行 (PID: $pid)"
    exit 0
  fi

  # 检查配置
  if [ ! -f "$CM_HOME/config.json" ]; then
    echo "错误: 配置文件不存在: $CM_HOME/config.json"
    echo "请先复制并编辑配置: cp $SKILL_DIR/config.example.json $CM_HOME/config.json"
    exit 1
  fi

  echo "启动 campus-monitor..."
  CDP_PROXY_PORT="$CDP_PROXY_PORT" nohup node "$MONITOR_SCRIPT" >> "$LOG_FILE" 2>&1 &
  local new_pid=$!
  disown "$new_pid"

  # 等待确认启动
  sleep 2
  if kill -0 "$new_pid" 2>/dev/null; then
    echo "已启动 (PID: $new_pid)"
    echo "日志: $LOG_FILE"
  else
    echo "启动失败，查看日志: $LOG_FILE"
    tail -5 "$LOG_FILE" 2>/dev/null
    exit 1
  fi
}

cmd_stop() {
  if ! pid=$(is_running); then
    echo "未在运行"
    exit 0
  fi

  echo "停止 campus-monitor (PID: $pid)..."
  kill "$pid" 2>/dev/null || true

  # 等待最多 5 秒
  for i in $(seq 1 10); do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "已停止"
      rm -f "$PID_FILE"
      return 0
    fi
    sleep 0.5
  done

  # 强制终止
  echo "强制终止..."
  kill -9 "$pid" 2>/dev/null || true
  rm -f "$PID_FILE"
  echo "已停止"
}

cmd_status() {
  if pid=$(is_running); then
    echo "状态: 运行中 (PID: $pid)"
  else
    echo "状态: 未运行"
  fi

  if [ -f "$STATUS_FILE" ]; then
    echo "---"
    cat "$STATUS_FILE"
  fi
}

cmd_logs() {
  local n="${1:-50}"
  if [ -f "$LOG_FILE" ]; then
    tail -n "$n" "$LOG_FILE"
  else
    echo "日志文件不存在: $LOG_FILE"
  fi
}

case "${1:-help}" in
  start)  cmd_start ;;
  stop)   cmd_stop ;;
  status) cmd_status ;;
  logs)   cmd_logs "${2:-50}" ;;
  *)
    echo "用法: daemon.sh {start|stop|status|logs [N]}"
    echo "  start   启动后台监控"
    echo "  stop    停止监控"
    echo "  status  查看运行状态"
    echo "  logs    查看最近日志（默认50行）"
    ;;
esac
