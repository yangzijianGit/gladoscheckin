#!/usr/bin/env node
/**
 * GLaDOS 签到 Cookie 一键刷新工具
 *
 * 背景：GLaDOS 新版会话（gld:sess）服务端有效期约 60 小时，GitHub Actions
 * 里的 Cookie 到期后会返回 "code": -2, "没有权限"。本工具用于在到期前/到期后
 * 快速重新登录、抓取新 Cookie 并更新仓库 Secret COOKIES，然后触发一次签到。
 *
 * 流程：
 * 1. 打开可见的 Chrome（复用本地浏览器配置）；
 * 2. 你在窗口里登录 https://glados.cloud（邮箱验证码 + Turnstile）；
 * 3. 脚本抓取 gld:sess / gld:sess.sig，并用 /api/user/status 验证；
 * 4. 首次运行时你在窗口里登录 GitHub，脚本自动更新 Secret COOKIES；
 * 5. 自动触发 Auto Check workflow，并等待结果。
 *
 * Cookie 只保存在内存中，不落盘、不打印。
 *
 * 用法：
 *   node refresh.js
 *   node refresh.js --profile <目录>   # 指定浏览器配置目录
 *   node refresh.js --no-trigger       # 只更新 Secret，不触发 workflow
 *   node refresh.js --no-wait          # 触发后不等待结果
 */

const { chromium } = require('playwright-core');
const { execSync } = require('child_process');
const os = require('os');
const path = require('path');

const GLADOS_BASE = 'https://glados.cloud';
const STATUS_URL = GLADOS_BASE + '/api/user/status';
const LOGIN_URL = GLADOS_BASE + '/login';
const SECRET_NAME = 'COOKIES';
const WORKFLOW_FILE = 'gladosCheck.yml';
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const RUN_WAIT_MS = 6 * 60 * 1000;

const PROFILE_DIR_DEFAULT = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  'glados-checkin',
  'browser-profile'
);

function printHelp() {
  console.log(`用法: node refresh.js [选项]

选项:
  --profile <目录>   浏览器配置目录（默认: ${PROFILE_DIR_DEFAULT}）
  --no-trigger       只更新 Secret，不触发 workflow
  --no-wait          触发 workflow 后不等待结果
  -h, --help         显示帮助`);
}

function parseArgs(argv) {
  const opts = { profile: PROFILE_DIR_DEFAULT, trigger: true, waitRun: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--profile' && argv[i + 1]) {
      opts.profile = argv[++i];
    } else if (arg === '--no-trigger') {
      opts.trigger = false;
    } else if (arg === '--no-wait') {
      opts.waitRun = false;
    } else if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    }
  }
  return opts;
}

function getRepo() {
  try {
    const url = execSync('git remote get-url origin', {
      cwd: path.resolve(__dirname, '..', '..'),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const match = url.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/i);
    if (match) return { owner: match[1], repo: match[2] };
  } catch (e) {
    // 忽略，使用默认仓库
  }
  return { owner: 'yangzijianGit', repo: 'gladoscheckin' };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function maskEmail(email) {
  if (!email || !email.includes('@')) return '未知';
  const [name, domain] = email.split('@');
  return `${name.slice(0, 1)}***@${domain}`;
}

async function getGladosStatus(page) {
  try {
    await page.waitForLoadState('domcontentloaded', { timeout: 3000 });
  } catch (e) {
    // 页面可能正在跳转，继续尝试 evaluate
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

async function captureGladosCookie(context, page) {
  console.log('请在打开的浏览器窗口里登录 GLaDOS（邮箱验证码 + Turnstile）。');
  console.log(`最长等待 ${Math.round(LOGIN_TIMEOUT_MS / 60000)} 分钟...`);

  const deadline = Date.now() + LOGIN_TIMEOUT_MS;
  let lastReason = '';

  while (Date.now() < deadline) {
    const cookies = await context.cookies(GLADOS_BASE);
    const names = new Set(cookies.map((cookie) => cookie.name));

    if (names.has('gld:sess') && names.has('gld:sess.sig')) {
      const status = await getGladosStatus(page);
      if (status.error) {
        lastReason = `页面跳转中，重试: ${status.error}`;
      } else if (status.json && status.json.code === 0) {
        const pick = (name) => cookies.find((cookie) => cookie.name === name);
        const header = `gld:sess=${pick('gld:sess').value}; gld:sess.sig=${pick('gld:sess.sig').value}`;
        return { header, status: status.json };
      } else {
        lastReason = `接口返回: ${JSON.stringify(status.json || status.text).slice(0, 160)}`;
      }
    } else {
      lastReason = `已有 Cookie: ${[...names].join(', ') || '无'}`;
    }

    await sleep(2000);
  }

  throw new Error(`等待 GLaDOS 登录超时（${lastReason}）`);
}

async function isGithubLoggedIn(context) {
  const cookies = await context.cookies('https://github.com');
  return cookies.some((cookie) => cookie.name === 'user_session' && cookie.value);
}

async function waitForGithubLogin(context, page) {
  if (await isGithubLoggedIn(context)) return;

  await page.goto('https://github.com/login', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  console.log('请在浏览器窗口里登录 GitHub（含 2FA）。首次登录后会保存在本地配置里。');

  const deadline = Date.now() + LOGIN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await isGithubLoggedIn(context)) return;
    await sleep(2000);
  }

  throw new Error('等待 GitHub 登录超时');
}

async function updateSecret(context, page, repo, cookieHeader) {
  await waitForGithubLogin(context, page);

  const base = `https://github.com/${repo.owner}/${repo.repo}`;
  const editUrl = `${base}/settings/secrets/actions/${SECRET_NAME}`;
  console.log(`打开 Secret 编辑页: ${editUrl}`);

  await page.goto(editUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(2500);

  if (/\/login/.test(page.url())) {
    await waitForGithubLogin(context, page);
    await page.goto(editUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(2500);
  }

  let valueField = page
    .locator('textarea[name="secret_value"], input[name="secret_value"], #secret_value')
    .first();
  let submitPattern = /Update secret|更新密钥/i;

  if ((await valueField.count()) === 0) {
    const newUrl = `${base}/settings/secrets/actions/new`;
    console.log(`未找到编辑表单，尝试新建 Secret: ${newUrl}`);
    await page.goto(newUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(2000);

    const nameField = page.locator('input[name="secret_name"], #secret_name').first();
    if ((await nameField.count()) > 0) await nameField.fill(SECRET_NAME);

    valueField = page
      .locator('textarea[name="secret_value"], input[name="secret_value"], #secret_value')
      .first();
    submitPattern = /Add secret|添加密钥/i;
  }

  if ((await valueField.count()) === 0) {
    throw new Error(`找不到 Secret 输入框（当前页面: ${page.url()}）`);
  }

  await valueField.fill(cookieHeader);
  console.log(`已填写新的 Cookie 值（长度 ${cookieHeader.length}，不打印内容）。`);

  const submit = page.getByRole('button', { name: submitPattern }).first();
  if ((await submit.count()) === 0) {
    throw new Error('找不到更新按钮');
  }
  await submit.click();

  const deadline = Date.now() + 3 * 60 * 1000;
  let sudoNotified = false;

  while (Date.now() < deadline) {
    const body = await page.locator('body').innerText().catch(() => '');
    if (/Secret (updated|added)\.|密钥已更新|密钥已添加/i.test(body)) {
      console.log('GitHub Secret 更新成功。');
      return;
    }

    const url = page.url();
    if (/\/settings\/secrets\/actions(\?.*)?$/.test(url) && !/\/new$/.test(url)) {
      console.log('GitHub Secret 更新成功（已返回列表页）。');
      return;
    }

    const sudo = page.locator('input[name="password"], input[name="sudo_password"]');
    if ((await sudo.count()) > 0 && !sudoNotified) {
      console.log('GitHub 要求重新验证身份，请在浏览器里完成密码/2FA 验证...');
      sudoNotified = true;
    }

    await sleep(1000);
  }

  throw new Error(`未能确认 Secret 更新结果（当前页面: ${page.url()}）`);
}

async function triggerWorkflow(page, repo, waitRun) {
  const base = `https://github.com/${repo.owner}/${repo.repo}`;
  const workflowUrl = `${base}/actions/workflows/${WORKFLOW_FILE}`;
  console.log(`打开 workflow: ${workflowUrl}`);

  await page.goto(workflowUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3500);

  const runButtons = page.getByRole('button', { name: /Run workflow/i });
  if ((await runButtons.count()) === 0) {
    throw new Error('找不到 Run workflow 按钮');
  }
  await runButtons.first().click();
  await page.waitForTimeout(2000);

  const dialogs = page.locator('[role="dialog"]');
  if ((await dialogs.count()) > 0) {
    const confirm = dialogs.last().getByRole('button', { name: /Run workflow/i }).last();
    if ((await confirm.count()) === 0) {
      throw new Error('确认框里找不到 Run workflow 按钮');
    }
    await confirm.click();
  }

  const runDeadline = Date.now() + 60 * 1000;
  while (Date.now() < runDeadline && !/\/actions\/runs\/\d+/.test(page.url())) {
    await sleep(1000);
  }

  const runUrl = page.url();
  if (!/\/actions\/runs\/\d+/.test(runUrl)) {
    throw new Error(`未能确认 workflow 已触发（当前页面: ${runUrl}）`);
  }
  console.log(`Workflow 已触发: ${runUrl}`);

  if (!waitRun) return { runUrl, status: '已触发' };

  console.log('等待 workflow 完成（最多 6 分钟）...');
  const end = Date.now() + RUN_WAIT_MS;
  let ticks = 0;

  while (Date.now() < end) {
    const body = await page.locator('body').innerText().catch(() => '');
    if (/\bSuccess\b/.test(body) && /Glados checkin/.test(body)) {
      console.log('Workflow 结果: Success');
      return { runUrl, status: 'Success' };
    }
    if (/\bFailure\b/.test(body) && /Glados checkin/.test(body)) {
      const lines = body
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => /账号|签到|Cookie|没有权限/i.test(line))
        .slice(0, 5);
      console.log('Workflow 结果: Failure');
      if (lines.length) console.log(lines.join('\n'));
      return { runUrl, status: 'Failure' };
    }

    ticks++;
    if (ticks % 3 === 0) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    }
    await sleep(10000);
  }

  console.log('等待超时，请打开 run 页面查看结果。');
  return { runUrl, status: '未知（超时）' };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const repo = getRepo();

  console.log(`仓库: ${repo.owner}/${repo.repo}`);
  console.log(`浏览器配置: ${opts.profile}`);
  console.log('启动 Chrome...');

  const context = await chromium.launchPersistentContext(opts.profile, {
    channel: 'chrome',
    headless: false,
    viewport: null,
    args: ['--start-maximized', '--disable-blink-features=AutomationControlled'],
  });

  const page = context.pages()[0] || (await context.newPage());

  try {
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });

    const { header, status } = await captureGladosCookie(context, page);
    const data = status.data || {};
    const email = maskEmail(data.email);
    const days = data.leftDays === undefined ? '未知' : String(data.leftDays).split('.')[0];
    console.log(`GLaDOS 登录有效: ${email}，剩余 ${days} 天。`);

    await updateSecret(context, page, repo, header);

    let run = null;
    if (opts.trigger) {
      run = await triggerWorkflow(page, repo, opts.waitRun);
    }

    const expires = new Date(Date.now() + 60 * 60 * 1000 * 60);
    console.log('\n========== 完成 ==========');
    console.log(`GLaDOS 账号: ${email}（剩余 ${days} 天）`);
    console.log(`仓库: ${repo.owner}/${repo.repo}`);
    console.log('COOKIES Secret: 已更新');
    if (run) console.log(`Workflow: ${run.runUrl}（${run.status}）`);
    console.log(`预计下次失效: ${expires.toLocaleString()} 前后（服务端会话约 60 小时）`);
    console.log('提示: GitHub 登录态已保存在本地配置里；GLaDOS 会话约 60 小时过期，下次运行需要重新登录 GLaDOS。');
  } finally {
    await context.close().catch(() => {});
  }
}

main().catch((error) => {
  console.error('\n刷新失败:', error && error.message ? error.message : error);
  console.error('请确认浏览器窗口没有被关闭，并在窗口里完成登录/验证后重试。');
  process.exit(1);
});
