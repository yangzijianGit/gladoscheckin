# GLaDOS Cookie 一键刷新工具

## 为什么需要它

GLaDOS 新版登录会话 `gld:sess` 的服务端有效期实测约 **60 小时**（与期间是否有请求无关）。  
Cookie 过期后，Actions 会收到 `HTTP 200 + {"code":-2,"message":"没有权限"}`，签到失败。

GitHub Actions 自己无法完成重新登录，因为 GLaDOS 登录需要：

- 邮箱验证码；
- Cloudflare Turnstile 人机验证。

所以这个工具把“重新登录 → 抓 Cookie → 更新仓库 Secret → 触发签到”做成了一次双击操作。

## 前置条件

- Windows；
- 已安装 **Node.js 18+**（`node -v` 能输出版本）；
- 已安装 **Google Chrome**（脚本使用系统 Chrome，不额外下载浏览器）。

## 首次使用

双击 `refresh.cmd`。

首次运行会自动执行 `npm install`，然后打开一个 Chrome 窗口：

1. 在窗口里登录 https://glados.cloud （邮箱验证码 + Turnstile）；
2. 脚本自动抓取 `gld:sess` / `gld:sess.sig` 并验证；
3. 在同一个窗口里登录 GitHub（含 2FA）；
4. 脚本自动更新仓库的 `COOKIES` Secret；
5. 脚本自动触发 `Auto Check` workflow，并等待签到结果。

GitHub 登录态会保存在本地浏览器配置里，**以后不需要重复登录 GitHub**。  
GLaDOS 会话约 60 小时过期，所以每次刷新仍然需要重新登录一次 GLaDOS。

## 日常使用

建议每 **2-3 天**运行一次，或者在收到签到失败提醒后运行。

双击 `refresh.cmd` 即可。成功后会输出类似：

```text
GLaDOS 登录有效: z***@yeah.net，剩余 976 天。
GitHub Secret 更新成功。
Workflow 已触发: https://github.com/.../actions/runs/...
Workflow 结果: Success
========== 完成 ==========
```

## 可选参数

```bat
node refresh.js --no-trigger   :: 只更新 Secret，不触发 workflow
node refresh.js --no-wait      :: 触发后不等待结果
node refresh.js --profile D:\path\to\profile
```

`--profile` 用于指定浏览器配置目录，默认是：

```text
%LOCALAPPDATA%\glados-checkin\browser-profile
```

## 安全说明

- Cookie **只保存在内存中**，不会写入文件，也不会打印到终端。
- 浏览器配置目录里会保存 GLaDOS / GitHub 的登录态，属于敏感数据；不要把这个目录发给别人。
- 工具不保存邮箱密码、邮箱授权码或 GitHub Token。
- 工具通过 GitHub 网页完成 Secret 更新，因此需要你在窗口里登录 GitHub。

## 常见问题

**提示“等待 GLaDOS 登录超时”**  
确认浏览器窗口里已经完成登录并进入控制台；Turnstile 需要人工完成。

**提示“找不到 Secret 输入框”**  
通常是 GitHub 登录态失效或被重定向到登录页。重新运行，按提示登录 GitHub 即可。

**提示“GitHub 要求重新验证身份”**  
在浏览器窗口里完成密码/2FA 验证，脚本会自动继续。

**Workflow 结果 Failure**  
打开脚本输出的 run 链接查看日志；如果仍是“Cookie 已失效或无权限”，重新运行本工具刷新 Cookie。

## 文件说明

| 文件 | 作用 |
|------|------|
| `refresh.js` | 主脚本 |
| `refresh.cmd` | Windows 双击入口，首次运行自动安装依赖 |
| `package.json` | 依赖声明（playwright-core） |
