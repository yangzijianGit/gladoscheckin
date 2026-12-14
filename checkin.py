# -*- coding: utf-8 -*-
"""GLaDOS 自动签到（GitHub Actions 版）。

加固说明（2026-09）
--------------------------------------------------------------------------
GLaDOS 在鉴权失败时返回的是 **HTTP 200 + {"code": -2, "message": "没有权限"}**，
旧脚本只判断了 HTTP status_code，接着直接取 ``result['data']['leftDays']``，
于是抛 ``KeyError: 'data'`` 让整个 Action 挂掉（并给仓库所有者发失败邮件）。
现在所有响应都会先校验业务码与数据结构，并把真正的原因报到日志和推送里。

行为约定：
- 签到成功 / 今日已签到        -> 退出码 0，不再发失败邮件
- Cookie 失效、网络异常、接口异常 -> 打印 ``::error::``（GitHub 会在失败邮件里显示原因）并退出码 1

反 Bot 挑战说明（2026-12-12 前后起强制执行）
--------------------------------------------------------------------------
GLaDOS 签到接口新增 challenge：先 ``GET /api/user/checkin/challenge`` 取
nonce，等待至少 ~2.5 秒，再提交 ``nonce + proof``
（proof = sha256(nonce + ".glados-observe-v1")，盐值必须与官方前端逐字一致）。
实测 2026-12-14：即使 challenge/proof/headers 全部对齐官方前端、并用
curl_cffi 仿 Chrome TLS 指纹，从 GitHub Actions runner（机房 IP）提交
仍被判 "Bot check-in is not allowed"——判定叠加了 IP 信誉维度，Actions
无法绕过，继续试每天倒扣 1 分。
因此 Actions 侧默认运行 ``CHECKIN_MODE=probe``（只做 Cookie 健康检查，
不发签到请求）；真实签到由 ``tools/auto_checkin`` 的本地计划任务
（每天 09:00，headed Chrome + IMAP 自动重登）完成。若 GLaDOS 日后放开，
把 Secret/变量里的 CHECKIN_MODE 改回 ``checkin`` 即可恢复 Actions 签到。
"""

import hashlib
import json
import os
import re
import sys
import time

import requests

# 优先用 curl_cffi 仿真实 Chrome 的 TLS(JA3) + HTTP2 指纹。
# 2026-12-12 起 GLaDOS 按「指纹+出口IP」组合判定 Bot check-in；
# 纯 python-requests 的指纹从数据中心出口基本必被判 Bot（已实测对齐
# challenge/proof/headers 仍被拒）。curl_cffi 缺失时自动回退 requests。
try:
    from curl_cffi import requests as cffi_requests
    from curl_cffi import exceptions as cffi_exceptions
except ImportError:
    cffi_requests = None
    cffi_exceptions = None

_SESSION = cffi_requests.Session(impersonate="chrome") if cffi_requests is not None else None
HTTP_BACKEND = "curl_cffi(chrome)" if _SESSION is not None else "requests"

# curl_cffi 与 requests 的异常体系相互独立，重试需要同时兜住两者
_NETWORK_ERRORS = (requests.exceptions.RequestException,)
if cffi_exceptions is not None:
    _NETWORK_ERRORS += (cffi_exceptions.RequestException,)

# --------------------------------------------------------------------------- #
# 配置
# --------------------------------------------------------------------------- #
CHECKIN_URL = "https://glados.cloud/api/user/checkin"
CHALLENGE_URL = "https://glados.cloud/api/user/checkin/challenge"
STATUS_URL = "https://glados.cloud/api/user/status"
REFERER = "https://glados.cloud/console/checkin"
ORIGIN = "https://glados.cloud/"

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)
# GLaDOS 2026 起签到 token 必须与当前主域名一致（glados.one 已失效 -> glados.cloud）
CHECKIN_PAYLOAD = {"token": "glados.cloud"}

# challenge 的 proof 盐值：与官方前端逐字一致（含开头的小数点），拼错即 proof 无效。
CHALLENGE_PROOF_SALT = ".glados-observe-v1"
CHALLENGE_MIN_AGE = 2.7  # 挑战至少要存在 2.5 秒再提交，太快会被判 Bot

TIMEOUT = 20  # 单次请求超时（秒）
RETRIES = 3  # 网络类错误重试次数
RETRY_DELAY = 5  # 重试间隔（秒）

PUSHPLUS_URL = "https://www.pushplus.plus/send"

# 鉴权失败的业务码 / 文案
AUTH_ERROR_CODES = (-2, -1, 401, 403)
AUTH_ERROR_KEYWORDS = ("没有权限", "无权限", "permission denied", "unauthorized", "not login")

# 视为「没有出问题」的签到结果
REPEAT_PATTERNS = ("checkin repeats", "today's observation logged")
POINTS_PATTERN = re.compile(r"Checkin!\s*Got\s*(\d+)\s*Points", re.IGNORECASE)


def log(message):
    """带 flush 的日志，保证 Actions 日志实时可见。"""
    print(message, flush=True)


# --------------------------------------------------------------------------- #
# HTTP 工具
# --------------------------------------------------------------------------- #
def request(method, url, **kwargs):
    """带重试的请求。返回 (response, error)：网络异常在这里收敛，不再向上抛。"""
    last_error = None
    for attempt in range(1, RETRIES + 1):
        try:
            if _SESSION is not None:
                return _SESSION.request(method, url, timeout=TIMEOUT, **kwargs), None
            return requests.request(method, url, timeout=TIMEOUT, **kwargs), None
        except _NETWORK_ERRORS as exc:
            last_error = f"{type(exc).__name__}: {exc}"
            log(f"请求失败（第 {attempt}/{RETRIES} 次）{method} {url} -> {last_error}")
            if attempt < RETRIES:
                time.sleep(RETRY_DELAY)
    return None, last_error


def as_json(response):
    """安全解析 JSON：不是 JSON（例如被 WAF 拦截返回 HTML）时返回 None。"""
    try:
        return response.json()
    except ValueError:
        body = (response.text or "").strip().replace("\n", " ")[:200]
        log(f"接口返回不是合法 JSON（HTTP {response.status_code}）：{body}")
        return None


def mask_email(email):
    """脱敏：仓库是公开的，Actions 日志也是公开的。"""
    if not isinstance(email, str) or "@" not in email:
        return "未知"
    name, domain = email.split("@", 1)
    head = name[:1] if name else "*"
    return f"{head}***@{domain}"


def is_auth_error(code, message):
    if code in AUTH_ERROR_CODES:
        return True
    lowered = (message or "").lower()
    return any(keyword in lowered for keyword in AUTH_ERROR_KEYWORDS)


def dead_cookie_message(cookie, detail):
    hint = ""
    if "gld:sess" not in cookie:
        # GLaDOS 2026 起把会话 Cookie 从 koa:sess 改名为 gld:sess，旧格式一律被拒
        hint = "（注意：当前 Cookie 不是 gld:sess 格式，GLaDOS 已停用 koa:sess）"
    return (
        "Cookie 已失效或无权限：请重新登录 https://glados.cloud 复制 Cookie"
        "（应为 gld:sess=...; gld:sess.sig=...），更新仓库 Secret COOKIES"
        + hint + "；接口返回：" + (detail or "没有权限")
    )


# --------------------------------------------------------------------------- #
# 单个账号签到
# --------------------------------------------------------------------------- #
def fetch_checkin_challenge(headers):
    """获取签到挑战。返回 (challenge, error)；error 为 "AUTH_FAILED" 表示 Cookie 失效。"""
    response, error = request("GET", CHALLENGE_URL, headers=headers)
    if response is None:
        return None, f"获取签到挑战失败（网络异常：{error}）"

    body = as_json(response)
    if not isinstance(body, dict):
        return None, f"签到挑战返回异常（HTTP {response.status_code}，非 JSON）"

    code = body.get("code")
    message = str(body.get("message") or "").strip()
    if is_auth_error(code, message):
        return None, "AUTH_FAILED"
    nonce = body.get("nonce")
    if code != 0 or not isinstance(nonce, str) or not 0 < len(nonce) <= 4096:
        return None, f"签到挑战返回异常（接口可能又变了）：{message or body}"
    return body, None


def build_headers(cookie):
    return {
        "cookie": cookie,
        "referer": REFERER,
        "origin": ORIGIN,
        "user-agent": USER_AGENT,
        "content-type": "application/json;charset=UTF-8",
        # 对齐官方前端的浏览器头（缺少 Sec-Fetch-*/Accept-Language 会被判为脚本）
        "accept": "application/json, text/plain, */*",
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        "sec-fetch-dest": "empty",
        "sec-fetch-mode": "cors",
        "sec-fetch-site": "same-origin",
    }


def probe_account(cookie):
    """健康检查模式：只查 Cookie 有效性与账号状态，不提交签到。
    2026-12 起 GLaDOS 对机房 IP 的签到必判 Bot（且可能扣分），Actions 改用本模式；
    签到主责由本地 tools/auto_checkin 计划任务承担。
    Cookie 失效只提醒不置错，避免已退居二线的 Secret 天天发失败邮件。"""
    info = {"ok": False, "skipped": True, "status": "", "days": "未知", "email": "未知", "alert": False}
    response, error = request("GET", STATUS_URL, headers=build_headers(cookie))
    if response is None:
        info["status"] = f"健康检查失败（网络异常：{error}）"
        info["alert"] = True
        return info
    body = as_json(response)
    if not isinstance(body, dict):
        info["status"] = f"健康检查异常（HTTP {response.status_code}，非 JSON）"
        info["alert"] = True
        return info
    data = body.get("data")
    if isinstance(data, dict):
        raw_days = data.get("leftDays")
        if raw_days is not None:
            info["days"] = str(raw_days).split(".")[0]
        info["email"] = mask_email(data.get("email"))
    message = str(body.get("message") or "").strip()
    if is_auth_error(body.get("code"), message):
        info["status"] = (
            "Actions 里的 COOKIES Secret 已过期（不影响本地任务签到）；"
            "如需恢复 Actions 侧监控，运行 tools/refresh_cookie/refresh.cmd 刷新"
        )
        return info
    info["ok"] = True
    info["skipped"] = False
    info["status"] = f"Cookie 有效，剩余 {info['days']} 天（签到由本地计划任务执行）"
    return info


def checkin_account(cookie):
    """签到单个账号。返回 dict：ok / skipped / status / days / email / alert。"""
    info = {"ok": False, "skipped": False, "status": "", "days": "未知", "email": "未知", "alert": False}
    headers = build_headers(cookie)

    # 第一步：取反 Bot 挑战（Cookie 是否有效也在这里最早暴露）
    challenge, challenge_error = fetch_checkin_challenge(headers)
    if challenge is None:
        info["status"] = (
            dead_cookie_message(cookie, "没有权限")
            if challenge_error == "AUTH_FAILED"
            else challenge_error
        )
        info["alert"] = True
        return info

    body = {}
    skipped = False
    if challenge.get("turnstile"):
        # Actions 是无头环境，无法完成 Turnstile；交给本地 headed 任务。
        skipped = True
    else:
        nonce = str(challenge.get("nonce"))
        ttl = challenge.get("ttl")
        if isinstance(ttl, (int, float)) and ttl <= CHALLENGE_MIN_AGE * 1000:
            info["status"] = f"签到挑战有效期过短（ttl={ttl}ms），无法在过期前完成等待提交"
            info["alert"] = True
            return info

        proof = hashlib.sha256((nonce + CHALLENGE_PROOF_SALT).encode("utf-8")).hexdigest()
        # 前端会等挑战至少存在 2.5 秒再提交，太快即被判 Bot
        time.sleep(CHALLENGE_MIN_AGE)

        # 提交体与官方前端逐项一致：token + nonce + proof。
        # 不要加 tsState 等额外字段——实测会被服务端判为脚本。
        payload = dict(CHECKIN_PAYLOAD)
        payload.update({"nonce": nonce, "proof": proof})

        response, error = request("POST", CHECKIN_URL, headers=headers, data=json.dumps(payload))
        if response is None:
            info["status"] = f"签到请求失败（网络异常：{error}）"
            info["alert"] = True
            return info

        parsed = as_json(response)
        if not isinstance(parsed, dict):
            info["status"] = f"签到接口返回异常（HTTP {response.status_code}，非 JSON，可能被拦截）"
            info["alert"] = True
            return info
        body = parsed

    code = body.get("code")
    message = str(body.get("message") or "").strip()
    # 注意：这里必须用 response 里的业务码判断，不能只看 HTTP 200
    auth_failed = is_auth_error(code, message) if body else False

    # 账号状态（剩余天数 / 邮箱）：字段缺失不能让脚本崩
    status_body = None
    status_response, status_error = request("GET", STATUS_URL, headers=headers)
    if status_response is not None:
        parsed = as_json(status_response)
        if isinstance(parsed, dict):
            status_body = parsed
            if is_auth_error(parsed.get("code"), str(parsed.get("message") or "")):
                auth_failed = True
    else:
        log(f"获取账号状态失败：{status_error}")

    data = status_body.get("data") if isinstance(status_body, dict) else None
    if isinstance(data, dict):
        raw_days = data.get("leftDays")
        if raw_days is not None:
            info["days"] = str(raw_days).split(".")[0]
        info["email"] = mask_email(data.get("email"))
    else:
        # 兼容旧返回结构：签到接口自己带 data
        payload_data = body.get("data")
        if isinstance(payload_data, dict):
            raw_days = payload_data.get("leftDays")
            if raw_days is not None:
                info["days"] = str(raw_days).split(".")[0]
            info["email"] = mask_email(payload_data.get("email"))

    if auth_failed:
        info["status"] = dead_cookie_message(cookie, message or f"code={code}")
        info["alert"] = True
        return info

    # Turnstile 挑战只能由本地 headed 浏览器完成；Actions 这里标记跳过，
    # 不计入失败，也不发失败邮件。
    if skipped or body.get("reason") == "turnstile":
        info["skipped"] = True
        info["status"] = "本次 Actions 跳过：签到需要 Turnstile，请由本地计划任务完成"
        return info

    points_match = POINTS_PATTERN.search(message)
    lowered = message.lower()
    if points_match:
        info["ok"] = True
        info["status"] = f"签到成功，获得 {points_match.group(1)} 积分"
    elif any(pattern in lowered for pattern in REPEAT_PATTERNS):
        info["ok"] = True
        info["status"] = "今日已签到"
    elif "please checkin via" in lowered:
        info["status"] = f"签到被拒绝，接口要求更换域名/Token：{message}"
        info["alert"] = True
    elif "bot check-in" in lowered or "automated check-in" in lowered:
        info["status"] = (
            "GLaDOS 仍判定为机器人签到（已提交 challenge/proof 仍被拒，"
            "接口反 Bot 规则可能又升级了）：" + message
        )
        info["alert"] = True
    elif code == 0:
        info["ok"] = True
        info["status"] = f"签到成功（{message or 'code=0'}）"
    else:
        info["status"] = f"签到失败：{message or body}"
        info["alert"] = True
    return info


# --------------------------------------------------------------------------- #
# 通知
# --------------------------------------------------------------------------- #
def notify(token, title, content):
    if not token:
        log("未配置 PUSHPLUS，跳过推送")
        return
    payload = {"token": token, "title": title, "content": content, "template": "txt"}
    try:
        response = requests.post(PUSHPLUS_URL, json=payload, timeout=TIMEOUT)
        log(f"pushplus 推送结果：HTTP {response.status_code} {response.text[:200]}")
    except requests.exceptions.RequestException as exc:
        # 推送失败不应该影响签到本身的成败判断
        log(f"pushplus 推送异常：{type(exc).__name__}: {exc}")


# --------------------------------------------------------------------------- #
# 入口
# --------------------------------------------------------------------------- #
def main():
    log(f"HTTP 后端: {HTTP_BACKEND}")
    token = (os.environ.get("PUSHPLUS") or "").strip()

    mode = (os.environ.get("CHECKIN_MODE") or "checkin").strip().lower()
    if mode not in ("checkin", "probe"):
        log(f"未知的 CHECKIN_MODE={mode!r}，按 checkin 处理")
        mode = "checkin"
    log(f"运行模式: {mode}")
    ok_word = "有效" if mode == "probe" else "成功"

    raw_cookies = os.environ.get("COOKIES") or ""
    cookies = [item.strip() for item in raw_cookies.replace("\n", "&").split("&") if item.strip()]
    if not cookies:
        reason = "未获取到 COOKIE 变量：请检查仓库 Settings -> Secrets and variables -> Actions 里的 COOKIES"
        log(reason)
        notify(token, "Glados: 配置缺失", reason)
        log(f"::error::{reason}")
        return 1

    success = repeats = fail = skipped = 0
    alerts = []
    blocks = []
    for index, cookie in enumerate(cookies, 1):
        log(f"开始处理第 {index}/{len(cookies)} 个账号")
        info = probe_account(cookie) if mode == "probe" else checkin_account(cookie)
        if info.get("skipped"):
            skipped += 1
        elif info["ok"]:
            if "今日已签到" in info["status"]:
                repeats += 1
            else:
                success += 1
        else:
            fail += 1
        if info["alert"]:
            alerts.append(f"账号{index}: {info['status']}")

        log(f"账号{index}: {info['status']}")
        blocks.append(
            f"{'-' * 30}\n"
            f"账号: {info['email']}\n"
            f"签到情况: {info['status']}\n"
            f"剩余天数: {info['days']} 天\n"
        )

    content = "".join(blocks) + "-" * 30
    log("sendContent:\n" + content)

    title = f"Glados: {ok_word}{success},失败{fail}"
    if repeats:
        title = f"Glados: {ok_word}{success},已签到{repeats},失败{fail}"
    if skipped:
        title = f"Glados: 跳过{skipped}(需本地签到),{ok_word}{success},失败{fail}"
        if repeats:
            title = f"Glados: 跳过{skipped}(需本地签到),{ok_word}{success},已签到{repeats},失败{fail}"
    if alerts:
        title += "（需处理）"

    # 纯“跳过”不推送，避免每天两条噪音；实际签到由本地任务负责。
    if alerts or success or repeats or fail:
        notify(token, title, content)
    else:
        log("本次 Actions 全部跳过（Turnstile 需本地完成），不发送推送。")

    if alerts:
        for alert in alerts:
            log(f"::error::{alert}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
