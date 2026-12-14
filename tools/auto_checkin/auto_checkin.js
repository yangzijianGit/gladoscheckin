#!/usr/bin/env node
/**
 * GLaDOS 本地自动签到
 *
 * 为什么需要本地运行：
 * - GLaDOS 签到接口新增 Turnstile 挑战，GitHub Actions 的无头环境无法通过。
 * - 只有正常可见的 headed Chrome 能让 Turnstile 自动通过。
 *
 * 运行流程：
 * 1. 打开本地持久化 Chrome（默认 %LOCALAPPDATA%\glados-checkin\browser-profile）；
 * 2. 检查 gld:sess 会话是否有效；
 * 3. 会话失效时，自动在登录页请求邮箱验证码，通过 IMAP 读取验证码并登录；
 * 4. 打开 /console/checkin，点击 Checkin，让前端完成 Turnstile 挑战；
 * 5. 记录结果；失败时通过 PushPlus 通知（如果配置了）。
 *
 * 用法：
 *   node auto_checkin.js                 # 正常自动签到
 *   node auto_checkin.js --force-login   # 强制重新登录（测试用）
 *   node auto_checkin.js --profile <dir> # 指定浏览器配置目录
 *   node auto_checkin.js --test-imap     # 只测试 IMAP 连接并列出最近邮件
 *   node auto_checkin.js --no-notify     # 不发送 PushPlus
 */

const { chromium } = require('playwright-core');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BASE = 'https://glados.cloud';
const LOGIN_URL = BASE + '/login';
const CHECKIN_URL = BASE + '/console/checkin';
const STATUS_URL = BASE + '/api/user/status';

const CONFIG_DIR = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  'glados-checkin'
);
const CONFIG_PATH = path.join(CONFIG_DIR, 'auto-config.json');
const PROFILE_DIR_DEFAULT = path.join(CONFIG_DIR, 'browser-profile');
const LOG_PATH = path.join(CONFIG_DIR, 'auto-checkin.log');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --------------------------------------------------------------------------- //
// 配置与日志
// --------------------------------------------------------------------------- //
function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  console.log(line);
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.appendFileSync(LOG_PATH, line + '\n', 'utf8');
  } catch (e) {
    // 日志写入失败不影响主流程
  }
}

function decryptSecret(encrypted) {
  if (!encrypted) return '';
  const script = `
$enc = [Console]::In.ReadToEnd().Trim()
$sec = ConvertTo-SecureString $enc
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
[Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
`;
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: encrypted,
    encoding: 'utf8',
  }).trim();
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`未找到配置文件 ${CONFIG_PATH}，请先运行 setup.cmd`);
  }
  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  if (!cfg.email || !cfg.imapHost || !cfg.imapAuthEnc) {
    throw new Error('auto-config.json 配置不完整，请重新运行 setup.cmd');
  }
  cfg.imapPort = Number(cfg.imapPort) || 993;
  cfg.imapAuth = decryptSecret(cfg.imapAuthEnc);
  cfg.pushplus = cfg.pushplusEnc ? decryptSecret(cfg.pushplusEnc) : '';
  return cfg;
}

function maskEmail(email) {
  if (!email || !email.includes('@')) return '未知';
  const [name, domain] = email.split('@');
  return `${name.slice(0, 1)}***@${domain}`;
}

async function notify(cfg, title, content, enabled = true) {
  if (!enabled || !cfg.pushplus) return;
  try {
    const response = await fetch('https://www.pushplus.plus/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: cfg.pushplus, title, content, template: 'txt' }),
    });
    log(`PushPlus 通知已发送：HTTP ${response.status}`);
  } catch (e) {
    log(`PushPlus 通知失败：${e.message}`);
  }
}

// --------------------------------------------------------------------------- //
// 浏览器与 GLaDOS 页面
// --------------------------------------------------------------------------- //
async function launchBrowser(profileDir) {
  return chromium.launchPersistentContext(profileDir, {
    channel: 'chrome',
    headless: false,
    viewport: { width: 1100, height: 800 },
    args: ['--window-size=1100,800', '--disable-blink-features=AutomationControlled'],
  });
}

async function getStatus(page) {
  try {
    await page.waitForLoadState('domcontentloaded', { timeout: 3000 });
  } catch (e) {
    // 页面可能在跳转
  }
  try {
    return await page.evaluate(async (url) => {
      const response = await fetch(url, { credentials: 'include' });
      const text = await response.text();
      try {
        return { http: response.status, json: JSON.parse(text) };
      } catch (e) {
        return { http: response.status, text: text.slice(0, 200) };
      }
    }, STATUS_URL);
  } catch (e) {
    return { error: e.message };
  }
}

async function dismissCookieBanner(page) {
  const button = page.getByRole('button', { name: /Got it/i }).first();
  if ((await button.count()) > 0) {
    await button.click().catch(() => {});
  }
}

// --------------------------------------------------------------------------- //
// 邮箱验证码
// --------------------------------------------------------------------------- //
function extractCode(text) {
  const patterns = [
    /(?:access\s*code|verification\s*code|login\s*code|code|验证码|校验码|登录码)[^\dA-Za-z]{0,50}([A-Z0-9]{4,10})/i,
    /\b(\d{6})\b/,
    /\b(?=[A-Z0-9]{6,8}\b)(?=[A-Z0-9]*\d)[A-Z0-9]{6,8}\b/,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match && match[1]) {
      const candidate = match[1].trim();
      if (!/^(GLADOS|ACCESS|LOGIN|EMAIL|HTTP)$/i.test(candidate)) return candidate;
    }
  }
  return null;
}

async function fetchEmailCode(cfg, sinceMs) {
  const client = new ImapFlow({
    host: cfg.imapHost,
    port: cfg.imapPort,
    secure: true,
    auth: { user: cfg.email, pass: cfg.imapAuth },
    logger: false,
  });

  await client.connect();
  try {
    const boxes = ['INBOX'];
    try {
      const list = await client.list();
      for (const box of list) {
        const name = `${box.name || ''} ${box.path || ''}`;
        if (
          box.path !== 'INBOX' &&
          !(box.flags && box.flags.has && box.flags.has('\\Noselect')) &&
          (box.specialUse === '\\Junk' || /spam|junk|垃圾/i.test(name))
        ) {
          boxes.push(box.path);
        }
      }
    } catch (e) {
      // 列邮箱失败时只搜 INBOX
    }

    for (const box of boxes) {
      let lock;
      try {
        lock = await client.getMailboxLock(box);
      } catch (e) {
        continue;
      }
      try {
        const uids = await client.search({ since: new Date(sinceMs - 60 * 1000) }, { uid: true });
        const recent = uids.slice(-10).reverse();
        for (const uid of recent) {
          const msg = await client.fetchOne(uid, { envelope: true, source: true }, { uid: true });
          if (!msg || !msg.source) continue;
          const parsed = await simpleParser(msg.source);
          const from = (parsed.from && parsed.from.text ? parsed.from.text : '').toLowerCase();
          const subject = (parsed.subject || '').toLowerCase();
          const text = `${parsed.text || ''}\n${parsed.html || ''}`;
          const looksGlados =
            from.includes('glados') ||
            subject.includes('glados') ||
            /glados/i.test(text) ||
            /登录验证码|access code/i.test(subject + text);
          if (!looksGlados) continue;

          const receivedAt = parsed.date ? parsed.date.getTime() : Date.now();
          if (receivedAt < sinceMs - 120 * 1000) continue;

          const code = extractCode(text);
          if (code) return code;

          log(`收到疑似 GLaDOS 邮件但未提取到验证码：from=${from.slice(0, 60)} subject=${subject.slice(0, 60)}`);
        }
      } finally {
        if (lock) lock.release();
      }
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return null;
}

async function waitForEmailCode(cfg, sinceMs, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  while (Date.now() < deadline) {
    try {
      const code = await fetchEmailCode(cfg, sinceMs);
      if (code) return code;
    } catch (e) {
      lastError = e.message;
      log(`IMAP 读取失败，重试：${e.message}`);
    }
    await sleep(3000);
  }
  throw new Error(`等待邮箱验证码超时${lastError ? `：${lastError}` : ''}`);
}

// --------------------------------------------------------------------------- //
// 登录
// --------------------------------------------------------------------------- //
async function login(page, cfg) {
  log('会话失效，开始自动登录...');
  await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(2500);
  await dismissCookieBanner(page);

  const emailInput = page.locator('input[type="email"], input[name="email"]').first();
  if ((await emailInput.count()) === 0) throw new Error('找不到邮箱输入框');
  await emailInput.fill(cfg.email);

  for (let attempt = 1; attempt <= 2; attempt++) {
    const requestStart = Date.now();
    const getCode = page.getByRole('button', { name: /Get Code/i }).first();
    if ((await getCode.count()) === 0) throw new Error('找不到 Get Code 按钮');
    if (await getCode.isDisabled().catch(() => false)) {
      log('Get Code 按钮处于冷却中，等待 22 秒...');
      await page.waitForTimeout(22000);
    }

    await getCode.click();
    log(`已请求邮箱验证码（第 ${attempt}/2 次），等待邮件...`);

    // 给 Turnstile 一点时间自动通过
    await page.waitForTimeout(3000);
    const bodyAfterRequest = await page.locator('body').innerText().catch(() => '');
    if (/please complete the verification|verification failed/i.test(bodyAfterRequest)) {
      log('登录 Turnstile 未自动通过，继续等待验证码邮件；如果 2 分钟无邮件请手动运行 checkin.cmd。');
    }

    const code = await waitForEmailCode(cfg, requestStart, 120000);
    log('已从邮箱读取到验证码。');

    const codeInput = page.locator('input[name="mailcode"], input[placeholder*="code" i]').first();
    if ((await codeInput.count()) === 0) throw new Error('找不到验证码输入框');
    await codeInput.fill(code);

    const loginButton = page.getByRole('button', { name: /^Login$/i }).first();
    if ((await loginButton.count()) === 0) throw new Error('找不到 Login 按钮');
    await loginButton.click();

    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const status = await getStatus(page);
      if (status.json && status.json.code === 0) {
        log('登录成功。');
        return status.json;
      }
      await page.waitForTimeout(1500);
    }

    log(`第 ${attempt}/2 次登录未成功，准备重试...`);
    await page.waitForTimeout(25000);
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(2000);
    await dismissCookieBanner(page);
  }

  throw new Error('登录失败：两次验证码尝试均未建立有效会话');
}

// --------------------------------------------------------------------------- //
// 签到
// --------------------------------------------------------------------------- //
async function performCheckin(page) {
  const responses = [];
  const onResponse = async (response) => {
    const url = response.url();
    if (url.includes('/api/user/checkin')) {
      let json = null;
      try {
        json = await response.json();
      } catch (e) {
        // 非 JSON 响应
      }
      responses.push({ url, status: response.status(), json });
    }
  };
  page.on('response', onResponse);

  try {
    await page.goto(CHECKIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3500);

    if (/\/login/.test(page.url())) {
      return { needLogin: true };
    }

    const checkinButton = page.getByRole('button', { name: /^\s*Checkin\s*$/i }).first();
    if ((await checkinButton.count()) === 0) {
      const body = await page.locator('body').innerText().catch(() => '');
      if (/already checked|今日已签到|checked in/i.test(body)) {
        return { ok: true, status: '今日已签到', points: null };
      }
      const fallback = page.locator('button', { hasText: /check\s*in/i }).first();
      if ((await fallback.count()) === 0) {
        throw new Error('签到页找不到 Checkin 按钮');
      }
      await fallback.click();
    } else {
      if (await checkinButton.isDisabled().catch(() => false)) {
        const body = await page.locator('body').innerText().catch(() => '');
        if (/already checked|今日已签到|checked in/i.test(body)) {
          return { ok: true, status: '今日已签到', points: null };
        }
      }
      await checkinButton.click();
    }

    const deadline = Date.now() + 60000;
    let checkinResponse = null;
    while (Date.now() < deadline) {
      checkinResponse = responses.find(
        (r) => r.url.includes('/api/user/checkin') && !r.url.includes('/challenge') && r.json
      );
      if (checkinResponse) break;
      await page.waitForTimeout(1000);
    }

    if (!checkinResponse) {
      const body = await page.locator('body').innerText().catch(() => '');
      if (/already checked|今日已签到|checked in/i.test(body)) {
        return { ok: true, status: '今日已签到', points: null };
      }
      throw new Error('没有捕获到签到接口响应（可能 Turnstile 仍在验证）');
    }

    const json = checkinResponse.json || {};
    if (json.code === 0) {
      return {
        ok: true,
        status: json.message || (json.repeated ? '今日已签到' : '签到成功'),
        points: json.points,
        repeated: !!json.repeated,
      };
    }
    return {
      ok: false,
      turnstileFailed: json.reason === 'turnstile',
      status: json.message || JSON.stringify(json),
      points: json.points,
    };
  } finally {
    page.off('response', onResponse);
  }
}

// --------------------------------------------------------------------------- //
// IMAP 测试模式
// --------------------------------------------------------------------------- //
async function testImap(cfg) {
  const client = new ImapFlow({
    host: cfg.imapHost,
    port: cfg.imapPort,
    secure: true,
    auth: { user: cfg.email, pass: cfg.imapAuth },
    logger: false,
  });
  await client.connect();
  try {
    const lock = await client.getMailboxLock('INBOX');
    try {
      const uids = await client.search({ since: new Date(Date.now() - 7 * 24 * 3600 * 1000) }, { uid: true });
      const recent = uids.slice(-5).reverse();
      console.log(`IMAP 连接成功，INBOX 最近 ${recent.length} 封邮件：`);
      for (const uid of recent) {
        const msg = await client.fetchOne(uid, { envelope: true }, { uid: true });
        if (!msg || !msg.envelope) continue;
        const from = msg.envelope.from && msg.envelope.from[0];
        const date = msg.envelope.date ? new Date(msg.envelope.date).toISOString() : '';
        console.log(
          `- ${date} | from=${from ? `${from.address || ''}` : ''} | subject=${(msg.envelope.subject || '').slice(0, 80)}`
        );
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
}

// --------------------------------------------------------------------------- //
// 入口
// --------------------------------------------------------------------------- //
function parseArgs(argv) {
  const opts = {
    profile: PROFILE_DIR_DEFAULT,
    forceLogin: false,
    testImap: false,
    notify: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--profile' && argv[i + 1]) opts.profile = argv[++i];
    else if (arg === '--force-login') opts.forceLogin = true;
    else if (arg === '--test-imap') opts.testImap = true;
    else if (arg === '--no-notify') opts.notify = false;
    else if (arg === '--help' || arg === '-h') {
      console.log(`用法: node auto_checkin.js [选项]
  --profile <dir>   指定浏览器配置目录
  --force-login     强制重新登录（测试用）
  --test-imap       只测试 IMAP 连接并列出最近邮件
  --no-notify       不发送 PushPlus 通知`);
      process.exit(0);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();

  if (opts.testImap) {
    await testImap(cfg);
    return 0;
  }

  log(`开始自动签到（账号 ${maskEmail(cfg.email)}，profile ${opts.profile}）`);

  const context = await launchBrowser(opts.profile);
  const page = context.pages()[0] || (await context.newPage());

  try {
    await page.goto(CHECKIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(2500);

    let status = await getStatus(page);
    if (opts.forceLogin || !(status.json && status.json.code === 0)) {
      status = await login(page, cfg);
    }

    const leftDays = status.data && status.data.leftDays !== undefined ? status.data.leftDays : '未知';
    log(`会话有效，剩余天数：${leftDays}`);

    let result = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      result = await performCheckin(page);
      if (result.needLogin) {
        log('签到页要求重新登录，重新登录后重试...');
        status = await login(page, cfg);
        continue;
      }
      if (result.ok) break;
      if (result.turnstileFailed && attempt < 2) {
        log('签到 Turnstile 未通过，5 秒后重试...');
        await page.waitForTimeout(5000);
        continue;
      }
      break;
    }

    if (!result) throw new Error('签到没有返回结果');
    if (result.ok) {
      const points = result.points === undefined || result.points === null ? '' : `，积分 ${result.points}`;
      log(`签到成功：${result.status}${points}`);
      return 0;
    }

    throw new Error(`签到失败：${result.status}`);
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    log(`签到异常：${message}`);
    await notify(cfg, 'Glados 自动签到失败', `${message}\n\n可以手动运行 checkin.cmd 查看详细过程。`, opts.notify);
    return 1;
  } finally {
    await context.close().catch(() => {});
  }
}

main()
  .then((code) => process.exit(code || 0))
  .catch((error) => {
    const message = error && error.message ? error.message : String(error);
    console.error(`自动签到启动失败：${message}`);
    process.exit(1);
  });
