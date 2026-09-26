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
"""

import json
import os
import re
import sys
import time

import requests

# --------------------------------------------------------------------------- #
# 配置
# --------------------------------------------------------------------------- #
CHECKIN_URL = "https://glados.cloud/api/user/checkin"
STATUS_URL = "https://glados.cloud/api/user/status"
REFERER = "https://glados.cloud/console/checkin"
ORIGIN = "https://glados.cloud/"

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)
# GLaDOS 2026 起签到 token 必须与当前主域名一致（glados.one 已失效 -> glados.cloud）
CHECKIN_PAYLOAD = {"token": "glados.cloud"}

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
            return requests.request(method, url, timeout=TIMEOUT, **kwargs), None
        except requests.exceptions.RequestException as exc:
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


# --------------------------------------------------------------------------- #
# 单个账号签到
# --------------------------------------------------------------------------- #
def checkin_account(cookie):
    """签到单个账号。返回 dict：ok / status / days / email / alert / need_action。"""
    info = {"ok": False, "status": "", "days": "未知", "email": "未知", "alert": False}
    headers = {
        "cookie": cookie,
        "referer": REFERER,
        "origin": ORIGIN,
        "user-agent": USER_AGENT,
        "content-type": "application/json;charset=UTF-8",
    }

    response, error = request("POST", CHECKIN_URL, headers=headers, data=json.dumps(CHECKIN_PAYLOAD))
    if response is None:
        info["status"] = f"签到请求失败（网络异常：{error}）"
        info["alert"] = True
        return info

    body = as_json(response)
    if not isinstance(body, dict):
        info["status"] = f"签到接口返回异常（HTTP {response.status_code}，非 JSON，可能被拦截）"
        info["alert"] = True
        return info

    code = body.get("code")
    message = str(body.get("message") or "").strip()
    # 注意：这里必须用 response 里的业务码判断，不能只看 HTTP 200
    auth_failed = is_auth_error(code, message)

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
        hint = ""
        if "gld:sess" not in cookie:
            # GLaDOS 2026 起把会话 Cookie 从 koa:sess 改名为 gld:sess，旧格式一律返回「没有权限」
            hint = "（注意：当前 Cookie 不是 gld:sess 格式，GLaDOS 已停用 koa:sess）"
        info["status"] = (
            "Cookie 已失效或无权限：请重新登录 https://glados.cloud 复制 Cookie"
            "（应为 gld:sess=...; gld:sess.sig=...），更新仓库 Secret COOKIES"
            + hint + "；接口返回：" + (message or f"code={code}")
        )
        info["alert"] = True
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
    token = (os.environ.get("PUSHPLUS") or "").strip()

    raw_cookies = os.environ.get("COOKIES") or ""
    cookies = [item.strip() for item in raw_cookies.replace("\n", "&").split("&") if item.strip()]
    if not cookies:
        reason = "未获取到 COOKIE 变量：请检查仓库 Settings -> Secrets and variables -> Actions 里的 COOKIES"
        log(reason)
        notify(token, "Glados: 配置缺失", reason)
        log(f"::error::{reason}")
        return 1

    success = repeats = fail = 0
    alerts = []
    blocks = []
    for index, cookie in enumerate(cookies, 1):
        log(f"开始处理第 {index}/{len(cookies)} 个账号")
        info = checkin_account(cookie)
        if info["ok"]:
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

    title = f"Glados: 成功{success},失败{fail}"
    if repeats:
        title = f"Glados: 成功{success},已签到{repeats},失败{fail}"
    if alerts:
        title += "（需处理）"
    notify(token, title, content)

    if alerts:
        for alert in alerts:
            log(f"::error::{alert}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
