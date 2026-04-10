---
name: campus-monitor
description: |
  校园信息门户通知监控：定时检查北邮校内通知公告，新内容通过飞书推送。
  触发场景：用户说 "campus-monitor"、"校园监控"、"开始监控通知"、
  "停止监控"、"监控状态"、"查看监控日志" 等。
argument-hint: "start | stop | status | logs [N] | config | check-now"
---

# campus-monitor — 校园通知监控

通过 CDP 操控用户 Chrome 浏览器，定时访问校园信息门户（经 WebVPN），检测新通知并通过飞书推送。

## 子命令

用户输入会匹配为以下子命令之一：

| 用户说 | 子命令 | 操作 |
|--------|--------|------|
| start / 开始监控 | start | 启动后台守护进程 |
| stop / 停止监控 | stop | 停止守护进程 |
| status / 监控状态 | status | 显示运行状态 |
| logs / 查看日志 | logs | 查看最近日志 |
| config / 配置 | config | 交互式配置向导 |
| check-now / 检查一次 | check-now | 前台运行一次检查 |

## 执行方式

### start / stop / status / logs

直接调用 daemon.sh：

```bash
CDP_PROXY_PORT=3457 bash "${CLAUDE_SKILL_DIR}/scripts/daemon.sh" start
CDP_PROXY_PORT=3457 bash "${CLAUDE_SKILL_DIR}/scripts/daemon.sh" stop
bash "${CLAUDE_SKILL_DIR}/scripts/daemon.sh" status
bash "${CLAUDE_SKILL_DIR}/scripts/daemon.sh" logs 100
```

### check-now

前台单次检查，方便调试和验证：

```bash
CDP_PROXY_PORT=3457 node "${CLAUDE_SKILL_DIR}/scripts/monitor.mjs" --once
```

### config

如果 `~/.campus-monitor/config.json` 不存在，从模板复制：

```bash
mkdir -p ~/.campus-monitor
cp "${CLAUDE_SKILL_DIR}/config.example.json" ~/.campus-monitor/config.json
```

然后用 AskUserQuestion 引导用户确认或修改配置项：
- 目标页面 URL（默认已填北邮校内通知）
- 飞书接收人 ID
- 检查间隔（默认 60 秒）
- 是否开启 VPN 过期时发送二维码（默认开启）

## 前置条件

1. Chrome 已开启远程调试（chrome://inspect/#remote-debugging）
2. web-access 的 CDP 代理可用（端口 3457）
3. lark-cli 已配置并登录
4. 用户已在 Chrome 中登录 WebVPN

如果 CDP 代理未运行，monitor.mjs 会自动尝试启动。

## 配置文件位置

- 配置：`~/.campus-monitor/config.json`
- 状态：`~/.campus-monitor/state.json`
- 日志：`~/.campus-monitor/logs/monitor.log`
- PID：`~/.campus-monitor/runtime/monitor.pid`

## 关键行为

- **首次运行**：将当前所有通知标记为"已见"，不推送历史
- **VPN 过期**：自动检测，通过飞书发送二维码截图 + 文字提醒，恢复后自动继续
- **标签页常驻**：不反复开关，只刷新同一个标签页
- **连续失败告警**：连续 5 次提取为空时飞书推送警告
