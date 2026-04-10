#!/usr/bin/env node
// campus-monitor — 校园信息门户通知监控守护进程
// 零依赖，Node.js 22+，通过 web-access CDP 代理操作 Chrome

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CM_HOME = process.env.CM_HOME || path.join(os.homedir(), '.campus-monitor');
const CONFIG_PATH = path.join(CM_HOME, 'config.json');
const STATE_PATH = path.join(CM_HOME, 'state.json');
const STATUS_PATH = path.join(CM_HOME, 'runtime', 'status.json');
const PID_PATH = path.join(CM_HOME, 'runtime', 'monitor.pid');

// ─── 配置加载 ───

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    console.error(`配置文件不存在: ${CONFIG_PATH}`);
    console.error('请先运行 /campus-monitor config 或复制 config.example.json');
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
}

// ─── 状态管理 ───

function loadState() {
  try {
    if (fs.existsSync(STATE_PATH)) {
      return JSON.parse(fs.readFileSync(STATE_PATH, 'utf-8'));
    }
  } catch (e) {
    log('warn', `状态文件损坏，重建: ${e.message}`);
  }
  return { version: 1, seen: {}, lastCheck: null, lastCheckStatus: null };
}

function saveState(state) {
  const tmp = STATE_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_PATH);
}

function pruneOldEntries(state, days = 90) {
  const cutoff = Date.now() - days * 86400000;
  let pruned = 0;
  for (const [hash, entry] of Object.entries(state.seen)) {
    if (new Date(entry.firstSeen).getTime() < cutoff) {
      delete state.seen[hash];
      pruned++;
    }
  }
  if (pruned > 0) log('info', `清理了 ${pruned} 条过期记录`);
}

function computeHash(title, href) {
  return crypto.createHash('sha256').update(title + href).digest('hex').slice(0, 16);
}

// ─── 日志 ───

function log(level, msg) {
  const ts = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  console.log(`[${ts}] [${level}] ${msg}`);
}

// ─── 运行状态文件 ───

function writeStatus(obj) {
  try {
    const data = { ...obj, updatedAt: new Date().toISOString(), pid: process.pid };
    fs.writeFileSync(STATUS_PATH, JSON.stringify(data, null, 2));
  } catch { /* 非致命 */ }
}

// ─── CDP 代理客户端 ───

function httpGet(url, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch { resolve(data); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('HTTP 超时')); });
  });
}

function httpPost(url, body, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: 'POST',
      timeout: timeoutMs,
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch { resolve(data); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('HTTP 超时')); });
    req.write(body);
    req.end();
  });
}

async function ensureProxy(config) {
  const base = config.cdpProxy.baseUrl;
  try {
    const health = await httpGet(`${base}/health`, 3000);
    if (health?.status === 'ok') return true;
  } catch { /* 代理未运行 */ }

  // 尝试启动
  log('info', '正在启动 CDP 代理...');
  const checkDeps = config.cdpProxy.webAccessCheckDeps;
  const port = config.cdpProxy.proxyPort || 3457;
  const result = spawnSync(process.execPath, [checkDeps], {
    env: { ...process.env, CDP_PROXY_PORT: String(port) },
    timeout: 30000,
    stdio: 'pipe',
  });
  if (result.stdout) log('info', result.stdout.toString().trim());
  if (result.stderr) log('warn', result.stderr.toString().trim());

  // 再次检查
  for (let i = 0; i < 5; i++) {
    await sleep(1000);
    try {
      const health = await httpGet(`${base}/health`, 3000);
      if (health?.status === 'ok') return true;
    } catch { /* 继续等 */ }
  }

  log('error', 'CDP 代理启动失败');
  return false;
}

async function openTab(config, url) {
  const base = config.cdpProxy.baseUrl;
  const encoded = encodeURIComponent(url);
  const resp = await httpGet(`${base}/new?url=${encoded}`);
  if (resp?.targetId) return resp.targetId;
  throw new Error('创建标签页失败: ' + JSON.stringify(resp));
}

async function refreshPage(config, targetId, url) {
  const base = config.cdpProxy.baseUrl;
  const encoded = encodeURIComponent(url);
  await httpGet(`${base}/navigate?target=${targetId}&url=${encoded}`);
}

async function evalJS(config, targetId, expr) {
  const base = config.cdpProxy.baseUrl;
  return httpPost(`${base}/eval?target=${targetId}`, expr);
}

async function getPageInfo(config, targetId) {
  const base = config.cdpProxy.baseUrl;
  return httpGet(`${base}/info?target=${targetId}`);
}

async function screenshot(config, targetId, filePath, clip) {
  const base = config.cdpProxy.baseUrl;
  let url = `${base}/screenshot?target=${targetId}&file=${encodeURIComponent(filePath)}&format=jpeg`;
  if (clip) url += `&x=${clip.x}&y=${clip.y}&w=${clip.w}&h=${clip.h}`;
  return httpGet(url);
}

async function closeTab(config, targetId) {
  const base = config.cdpProxy.baseUrl;
  try { await httpGet(`${base}/close?target=${targetId}`, 5000); } catch { /* 可能已关闭 */ }
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// ─── 飞书推送 ───

// ─── 时间格式化 ───

function formatTime(date) {
  // yyyyMMddHHmm
  const d = date instanceof Date ? date : new Date(date);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function formatTimeReadable(date) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ─── 飞书推送 ───

function getFeishuTarget(config) {
  if (config.notify.feishuChatId) return ['--chat-id', config.notify.feishuChatId];
  if (config.notify.feishuUserId) return ['--user-id', config.notify.feishuUserId];
  throw new Error('配置缺少 feishuChatId 或 feishuUserId');
}

function sendFeishuRaw(config, args) {
  const bin = config.notify.larkCliBin;
  const target = getFeishuTarget(config);
  const result = spawnSync(bin, ['im', '+messages-send', ...target, ...args, '--as', 'bot'], {
    timeout: 30000,
    stdio: 'pipe',
    env: { ...process.env, LARK_CLI_NO_PROXY: '1', PATH: path.dirname(bin) + ':' + process.env.PATH },
  });
  if (result.status !== 0) {
    const err = result.stderr?.toString() || result.error?.message || '未知错误';
    log('error', `飞书推送失败: ${err}`);
    return false;
  }
  return true;
}

function sendFeishuCard(config, header, headerColor, markdownBody, footerText) {
  const card = JSON.stringify({
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: header },
      template: headerColor,
    },
    elements: [
      { tag: 'markdown', content: markdownBody },
      { tag: 'hr' },
      { tag: 'note', elements: [{ tag: 'plain_text', content: footerText }] },
    ],
  });
  log('info', `飞书卡片: ${header}`);
  return sendFeishuRaw(config, ['--msg-type', 'interactive', '--content', card]);
}

function sendFeishuImage(config, imagePath) {
  log('info', `飞书图片: ${imagePath}`);
  const absPath = path.resolve(imagePath);
  const dir = path.dirname(absPath);
  const file = path.basename(absPath);
  // lark-cli 要求相对路径，通过 cwd 切换到图片所在目录
  const bin = config.notify.larkCliBin;
  const target = getFeishuTarget(config);
  const result = spawnSync(bin, ['im', '+messages-send', ...target, '--image', file, '--as', 'bot'], {
    timeout: 30000,
    stdio: 'pipe',
    cwd: dir,
    env: { ...process.env, LARK_CLI_NO_PROXY: '1', PATH: path.dirname(bin) + ':' + process.env.PATH },
  });
  if (result.status !== 0) {
    const err = result.stderr?.toString() || result.error?.message || '未知错误';
    log('error', `飞书图片推送失败: ${err}`);
    return false;
  }
  return true;
}

// ─── 飞书群命令监听 ───

let lastMsgTimestamp = null; // ISO 字符串，记录上次处理过的最新消息时间

function fetchChatMessages(config, since) {
  const bin = config.notify.larkCliBin;
  const chatId = config.notify.feishuChatId;
  if (!chatId) return [];
  const args = ['im', '+chat-messages-list', '--chat-id', chatId, '--as', 'bot', '--page-size', '5', '--sort', 'desc'];
  if (since) args.push('--start', since);
  const result = spawnSync(bin, args, {
    timeout: 15000, stdio: 'pipe',
    env: { ...process.env, LARK_CLI_NO_PROXY: '1', PATH: path.dirname(bin) + ':' + process.env.PATH },
  });
  if (result.status !== 0) return [];
  try {
    const data = JSON.parse(result.stdout.toString());
    return data.data?.messages || data.messages || data.items || [];
  } catch { return []; }
}

function handleStatusCommand(config) {
  const status = readStatus();
  const now = new Date();
  const state = loadState();
  const seenCount = Object.keys(state.seen || {}).length;

  const stateMap = { running: '正常运行中', session_expired: 'VPN 会话过期', error: '异常', stopped: '已停止' };
  const stateText = stateMap[status.state] || status.state || '未知';
  const lastCheck = status.lastCheck ? formatTimeReadable(new Date(status.lastCheck)) : '无';
  const uptime = status.pid ? `PID ${status.pid}` : '未知';

  // 取最近5条通知（按 firstSeen 降序）
  const seen = state.seen || {};
  const recent = Object.values(seen)
    .sort((a, b) => (b.firstSeen || '').localeCompare(a.firstSeen || ''))
    .slice(0, 5);
  const recentLines = recent.map((item, i) =>
    `${i + 1}. ${item.title}\n    ${item.author || ''} · ${item.date || ''}`
  );

  const lines = [
    `**状态**: ${stateText}`,
    `**进程**: ${uptime}`,
    `**上次检查**: ${lastCheck}`,
    `**上次结果**: ${status.lastResult || '-'}`,
  ];
  if (status.error) lines.push(`**最近错误**: ${status.error}`);
  if (recentLines.length) lines.push('', '**最近通知**:', ...recentLines);

  sendFeishuCard(config, '📊 监控状态', 'blue', lines.join('\n'), `campus-monitor · ${formatTimeReadable(now)}`);
}

async function handleReloginCommand(config, state) {
  const now = new Date();
  if (reloginInProgress) {
    sendFeishuCard(config, '🔄 重新登录', 'blue',
      '**正在重新登录中，请稍候...**\n\n当前已有登录流程在执行，无需重复触发。',
      `campus-monitor · ${formatTimeReadable(now)}`);
    return;
  }

  log('info', '收到重新登录指令，先检查会话状态...');

  // 先检查当前会话是否有效
  try {
    if (targetId) {
      const result = await fetchAndExtract(config, targetId);
      if (!result.expired && !result.error && result.items && result.items.length > 0) {
        log('info', '会话仍然有效，无需重新登录');
        sendFeishuCard(config, '✅ 会话正常', 'green',
          '**当前会话有效，无需重新登录**\n\n刚刚成功获取到通知数据，VPN 连接正常。',
          `campus-monitor · ${formatTimeReadable(now)}`);
        return;
      }
    }
  } catch { /* 检查失败，继续走重新登录 */ }

  log('info', '开始手动重新登录流程...');
  sendFeishuCard(config, '🔄 重新登录', 'blue',
    '**收到重新登录指令**\n\n正在打开登录页面，稍后将发送二维码截图...',
    `campus-monitor · ${formatTimeReadable(now)}`);

  const oldTargetId = targetId;
  targetId = null;

  try {
    const newId = await waitForSessionRestore(config, oldTargetId);
    targetId = newId;
    // 恢复后立即执行一次检查
    await runCheck(config, state);
  } catch (e) {
    log('error', `手动重新登录失败: ${e.message}`);
    reloginInProgress = false;
    sendFeishuCard(config, '❌ 重新登录失败', 'red',
      `**重新登录过程出错**\n\n${e.message}`,
      `campus-monitor · ${formatTimeReadable(new Date())}`);
  }
}

function readStatus() {
  const p = path.join(CM_HOME, 'runtime', 'status.json');
  try { return JSON.parse(fs.readFileSync(p, 'utf-8')); } catch { return {}; }
}

let processedMsgIds = new Set();

async function pollCommands(config, state) {
  try {
    const msgs = fetchChatMessages(config, lastMsgTimestamp);
    if (!msgs.length) return;

    for (const msg of msgs) {
      // 跳过已处理的和 bot 自己发的消息
      if (processedMsgIds.has(msg.message_id)) continue;
      if (msg.sender?.sender_type === 'app') continue;

      processedMsgIds.add(msg.message_id);

      // 更新时间戳
      if (msg.create_time && (!lastMsgTimestamp || msg.create_time > lastMsgTimestamp)) {
        lastMsgTimestamp = msg.create_time;
      }

      // 只处理文本消息
      if (msg.msg_type !== 'text') continue;
      const content = msg.content || '';
      let text = '';
      try {
        const parsed = JSON.parse(content);
        text = (parsed.text || '').trim();
      } catch {
        text = content.trim();
      }

      if (text === '/status') {
        log('info', '收到 /status 命令');
        handleStatusCommand(config);
      } else if (text === '/relogin' || text === '/login' || text === '重新登录') {
        log('info', '收到 /relogin 命令');
        handleReloginCommand(config, state);
      }
    }

    // 防止 Set 无限增长
    if (processedMsgIds.size > 200) {
      const arr = [...processedMsgIds];
      processedMsgIds = new Set(arr.slice(-50));
    }
  } catch (e) {
    log('warn', `命令轮询失败: ${e.message}`);
  }
}

function notifyNewItems(config, items, now) {
  const ts = formatTime(now);
  const tsReadable = formatTimeReadable(now);
  const urlPrefix = config.portal.urlPrefix || '';
  const lines = items.map((item, i) => {
    const fullUrl = item.href.startsWith('http') ? item.href : urlPrefix + item.href;
    return `${i + 1}. [${item.title}](${fullUrl})\n    ${item.author} · ${item.date}`;
  });
  sendFeishuCard(
    config,
    `📢 校园通知更新 (${items.length} 条新通知)`,
    'blue',
    lines.join('\n'),
    `campus-monitor · ${tsReadable}`,
  );
}

function notifySessionExpired(config, now) {
  const ts = formatTime(now);
  const tsReadable = formatTimeReadable(now);
  sendFeishuCard(
    config,
    '⚠️ WebVPN 会话已过期',
    'orange',
    '请打开**企业微信**扫描下方二维码重新登录。\n\n扫码完成后监控将**自动恢复**。',
    `campus-monitor · ${tsReadable}`,
  );
}

function notifySessionRecovered(config, now) {
  const ts = formatTime(now);
  const tsReadable = formatTimeReadable(now);
  sendFeishuCard(
    config,
    '✅ WebVPN 会话已恢复',
    'green',
    '监控已自动恢复运行。',
    `campus-monitor · ${tsReadable}`,
  );
}

function notifyError(config, message, now) {
  const ts = formatTime(now);
  const tsReadable = formatTimeReadable(now);
  sendFeishuCard(
    config,
    '🔴 监控异常',
    'red',
    message,
    `campus-monitor · ${tsReadable}`,
  );
}

// ─── 通知提取（fetch + DOMParser，不触发页面导航） ───

function buildFetchExtractionJS(config) {
  const p = config.portal;
  const url = JSON.stringify(p.url);
  const listSel = JSON.stringify(p.listSelector);
  const titleSel = JSON.stringify(p.titleSelector);
  const urlSel = JSON.stringify(p.urlSelector);
  const dateSel = JSON.stringify(p.dateSelector);
  const authorSel = JSON.stringify(p.authorSelector);
  const titleAttr = JSON.stringify(p.titleAttr);
  const urlAttr = JSON.stringify(p.urlAttr);
  const maxItems = p.maxItems || 20;

  return `(async () => {
    try {
      const resp = await fetch(${url});
      if (resp.redirected && resp.url.includes("/login")) {
        return JSON.stringify({ expired: true });
      }
      const html = await resp.text();
      if (html.length < 500 && html.includes("/login")) {
        return JSON.stringify({ expired: true });
      }
      const doc = new DOMParser().parseFromString(html, "text/html");
      const items = doc.querySelectorAll(${listSel});
      if (!items.length) {
        return JSON.stringify({ expired: false, items: [], raw: html.substring(0, 200) });
      }
      return JSON.stringify({ expired: false, items: Array.from(items).slice(0, ${maxItems}).map(li => {
        const titleEl = li.querySelector(${titleSel});
        const urlEl = li.querySelector(${urlSel});
        const dateEl = li.querySelector(${dateSel});
        const authorEl = li.querySelector(${authorSel});
        return {
          title: (titleEl?.getAttribute(${titleAttr}) || titleEl?.textContent || "").trim(),
          href: (urlEl?.getAttribute(${urlAttr}) || "").trim(),
          date: (dateEl?.textContent || "").trim(),
          author: (authorEl?.textContent || "").trim()
        };
      })});
    } catch (e) {
      return JSON.stringify({ error: e.message });
    }
  })()`;
}

async function fetchAndExtract(config, targetId) {
  const js = buildFetchExtractionJS(config);
  const resp = await evalJS(config, targetId, js);
  if (resp?.error) throw new Error('eval 失败: ' + resp.error);
  const raw = resp?.value;
  if (!raw) throw new Error('提取结果为空');
  return JSON.parse(raw);
}

// ─── VPN 会话过期处理 ───

async function sendQRScreenshot(config, targetId) {
  if (!config.notify.sendQrcodeOnExpire) return;
  try {
    const qrPath = '/tmp/vpn-qrcode.jpg';
    // 全页截图，不裁剪（WebVPN 和 CAS 登录页布局不同）
    await screenshot(config, targetId, qrPath);
    sendFeishuImage(config, qrPath);
  } catch (e) {
    log('warn', `截取二维码失败: ${e.message}`);
  }
}

function isLoginPage(page) {
  if (!page || !page.url) return false;
  return page.url.includes('/login') || (page.title || '').includes('统一身份认证');
}

async function waitForSessionRestore(config, oldTargetId) {
  reloginInProgress = true;
  const now = new Date();
  log('warn', 'VPN 会话已过期，通知用户...');
  writeStatus({ state: 'session_expired' });

  // 关闭旧标签页（可能 CDP 已卡死），新开一个
  await closeTab(config, oldTargetId);
  const targetUrl = config.portal.url;
  let targetId;
  try {
    targetId = await openTab(config, targetUrl);
    log('info', `新开标签页: ${targetId}`);
    await sleep(5000);
  } catch (e) {
    log('warn', `新开标签页失败: ${e.message}`);
    return;
  }

  // 截图当前停留的登录页（无论是 WebVPN 还是 CAS）
  const page = await getPageInfo(config, targetId);
  const loginType = (page.title || '').includes('统一身份认证') ? 'CAS 统一身份认证' : 'WebVPN';
  log('info', `停在 ${loginType} 登录页，发送截图...`);
  await sendQRScreenshot(config, targetId);
  notifySessionExpired(config, now);

  // 轮询：等用户扫码后页面离开登录页（最多等 30 分钟）
  const maxWaitMs = 30 * 60 * 1000;
  const waitStart = Date.now();
  let lastLoginType = loginType;
  while (Date.now() - waitStart < maxWaitMs) {
    await sleep(15000);
    const cur = await getPageInfo(config, targetId);
    if (!isLoginPage(cur)) {
      // 可能第一层过了，但跳到了第二层；也可能两层都过了
      // 用 fetch 确认能不能真正拿到数据
      await sleep(2000);
      try {
        const result = await fetchAndExtract(config, targetId);
        if (!result.expired && !result.error) {
          log('info', '会话已完全恢复');
          break;
        }
      } catch { /* 继续等 */ }

      // fetch 还是失败，可能需要第二层认证，重新导航到目标页
      log('info', '第一层通过，但数据仍无法获取，尝试触发第二层认证...');
      try {
        await refreshPage(config, targetId, targetUrl);
        await sleep(5000);
      } catch { /* ignore */ }

      const next = await getPageInfo(config, targetId);
      if (isLoginPage(next)) {
        const nextType = (next.title || '').includes('统一身份认证') ? 'CAS 统一身份认证' : 'WebVPN';
        if (nextType !== lastLoginType) {
          log('info', `需要 ${nextType} 登录，发送截图...`);
          await sendQRScreenshot(config, targetId);
          sendFeishuCard(config, `🔐 ${nextType} 认证`, 'orange',
            `**还需要完成 ${nextType} 登录**\n\n请扫描上方二维码`,
            `campus-monitor · ${formatTimeReadable(new Date())}`);
          lastLoginType = nextType;
        }
      }
    }
  }

  // 超时退出
  if (Date.now() - waitStart >= maxWaitMs) {
    log('warn', '等待扫码超时 (30分钟)，放弃本次恢复，下轮检查将重试');
    reloginInProgress = false;
    return targetId;
  }

  // 回到首页作为 fetch cookie 载体
  const homeUrl = config.portal.homeUrl || 'https://webvpn.bupt.edu.cn/';
  await refreshPage(config, targetId, homeUrl).catch(() => {});
  await sleep(2000);

  log('info', 'VPN 会话已恢复');
  notifySessionRecovered(config, new Date());
  writeStatus({ state: 'running' });
  reloginInProgress = false;
  return targetId; // 返回新标签页 ID
}

// ─── 主检查循环 ───

let targetId = null;
let consecutiveFails = 0;
let reloginInProgress = false;

async function runCheck(config, state) {
  const now = new Date();
  log('info', '开始检查...');

  try {
    // 确保标签页存在（停在 WebVPN 首页，不导航到目标页）
    if (!targetId) {
      const homeUrl = config.portal.homeUrl || 'https://webvpn.bupt.edu.cn/';
      targetId = await openTab(config, homeUrl);
      await sleep(2000); // 首次打开等页面就绪
      log('info', `创建标签页: ${targetId}`);
    }

    // 通过页内 fetch 提取通知（同时检测会话过期，不触发页面导航）
    const result = await fetchAndExtract(config, targetId);

    if (result.error) {
      throw new Error('页内 fetch 失败: ' + result.error);
    }

    if (result.expired) {
      targetId = await waitForSessionRestore(config, targetId);
      // 恢复后再执行一次提取
      const retry = await fetchAndExtract(config, targetId);
      if (retry.expired || retry.error) {
        log('warn', '会话恢复后仍无法提取，跳过本轮');
        return;
      }
      result.items = retry.items;
    }

    const notices = result.items;
    if (!notices || notices.length === 0) {
      consecutiveFails++;
      log('warn', `提取到 0 条通知 (连续 ${consecutiveFails} 次)`);
      if (consecutiveFails >= (config.check.consecutiveFailAlert || 5)) {
        notifyError(config, `连续 **${consecutiveFails}** 次提取到 0 条通知，可能页面改版或 VPN 异常，请检查。`, now);
        consecutiveFails = 0;
      }
      state.lastCheck = now.toISOString();
      state.lastCheckStatus = 'empty';
      saveState(state);
      writeStatus({ state: 'running', lastCheck: now.toISOString(), lastResult: 'empty' });
      return;
    }

    consecutiveFails = 0;

    // 首次运行：标记所有为已见
    const isFirstRun = Object.keys(state.seen).length === 0;
    const newItems = [];

    for (const item of notices) {
      const hash = computeHash(item.title, item.href);
      if (!state.seen[hash]) {
        state.seen[hash] = {
          title: item.title,
          href: item.href,
          author: item.author,
          date: item.date,
          firstSeen: now.toISOString(),
        };
        if (!isFirstRun) {
          newItems.push(item);
        }
      }
    }

    if (isFirstRun) {
      log('info', `首次运行，标记 ${notices.length} 条已有通知为已见`);
    }

    // 推送新通知
    if (newItems.length > 0) {
      notifyNewItems(config, newItems, now);
      log('info', `推送了 ${newItems.length} 条新通知`);
    } else {
      log('info', `无新通知 (已知 ${Object.keys(state.seen).length} 条)`);
    }

    // 清理旧条目并保存
    pruneOldEntries(state);
    state.lastCheck = now.toISOString();
    state.lastCheckStatus = 'ok';
    saveState(state);
    writeStatus({
      state: 'running',
      lastCheck: now.toISOString(),
      lastResult: newItems.length > 0 ? `${newItems.length} new` : 'no_change',
      totalSeen: Object.keys(state.seen).length,
    });

  } catch (e) {
    log('error', `检查失败: ${e.message}`);

    // 标签页可能丢失，下次重建
    if (e.message.includes('未连接') || e.message.includes('timeout') || e.message.includes('ECONNREFUSED') || e.message.includes('No target') || e.message.includes('attach')) {
      targetId = null;
    }

    state.lastCheck = now.toISOString();
    state.lastCheckStatus = 'error: ' + e.message;
    saveState(state);
    writeStatus({ state: 'error', lastCheck: now.toISOString(), error: e.message });
  }
}

// ─── 入口 ───

async function main() {
  // 确保运行时目录
  for (const dir of [CM_HOME, path.join(CM_HOME, 'logs'), path.join(CM_HOME, 'runtime')]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const config = loadConfig();
  const state = loadState();
  const once = process.argv.includes('--once');

  log('info', `campus-monitor 启动 (间隔=${config.check.intervalSeconds}s, 模式=${once ? '单次' : '守护'})`);

  // 启动守卫：检测是否已有进程在运行
  try {
    const oldPid = parseInt(fs.readFileSync(PID_PATH, 'utf-8').trim(), 10);
    if (oldPid && oldPid !== process.pid) {
      try {
        process.kill(oldPid, 0); // 仅检测进程是否存在
        log('error', `已有 monitor 进程运行中 (PID=${oldPid})，拒绝启动。如需强制启动请先停止旧进程。`);
        process.exit(1);
      } catch {
        // 旧进程已死，清理 PID 文件继续启动
        log('info', `旧进程 (PID=${oldPid}) 已不存在，清理残留 PID 文件`);
      }
    }
  } catch {
    // PID 文件不存在，正常启动
  }

  // 写 PID
  fs.writeFileSync(PID_PATH, String(process.pid));

  // 确保 CDP 代理
  const proxyOk = await ensureProxy(config);
  if (!proxyOk) {
    log('error', 'CDP 代理不可用，退出');
    process.exit(1);
  }

  writeStatus({ state: 'running' });

  if (once) {
    await runCheck(config, state);
    cleanup(config);
    process.exit(0);
  }

  // 首次立即检查
  await runCheck(config, state);

  // 定时循环（用 setTimeout 链保证上一次跑完再排下一次，避免并发重入）
  const intervalMs = (config.check.intervalSeconds || 60) * 1000;
  let timerStopped = false;
  async function scheduleNext() {
    if (timerStopped) return;
    await sleep(intervalMs);
    if (timerStopped) return;
    await runCheck(config, state);
    scheduleNext();
  }
  scheduleNext();

  // 初始化命令轮询：设置时间戳为当前，避免处理历史消息
  lastMsgTimestamp = new Date().toISOString();
  const cmdTimer = setInterval(() => pollCommands(config, state), 10000);

  // 优雅退出
  function shutdown(sig) {
    log('info', `收到 ${sig}，正在退出...`);
    timerStopped = true;
    clearInterval(cmdTimer);
    cleanup(config);
    process.exit(0);
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

function cleanup(config) {
  // 关闭标签页
  if (targetId) {
    closeTab(config, targetId);
    targetId = null;
  }
  // 清理 PID 文件
  try { fs.unlinkSync(PID_PATH); } catch { /* 可能已删除 */ }
  writeStatus({ state: 'stopped' });
}

// 防崩溃
process.on('uncaughtException', (e) => {
  log('error', `未捕获异常: ${e.message}`);
});
process.on('unhandledRejection', (e) => {
  log('error', `未处理拒绝: ${e?.message || e}`);
});

main();
