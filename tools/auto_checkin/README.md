# GLaDOS 本地全自动签到

## 为什么必须在本地运行

2026-11 起，GLaDOS 签到接口新增了 Turnstile 挑战：

1. `GET /api/user/checkin/challenge`
2. `proof = SHA-256(nonce + ".glados-observ-v1")`
3. 等挑战存在至少 2.5 秒
4. `POST /api/user/checkin`，需要 `nonce / proof / tsState / turnstile`

实测：

- 无头 Chrome、窗口最小化、窗口移到屏幕外 → Turnstile 全部拦截；
- **正常可见的 headed Chrome → Turnstile 自动通过**。

所以 GitHub Actions 的无头环境已经无法签到，必须在本机用可见浏览器完成。

## 它做什么

Windows 计划任务每天 09:00 启动本工具：

1. 打开本地持久化 Chrome（默认 `%LOCALAPPDATA%\glados-checkin\browser-profile`）；
2. 检查 GLaDOS 会话是否有效；
3. 会话有效 → 直接打开签到页，点击 `Checkin`；
4. 会话过期 → 自动请求邮箱验证码，通过 IMAP 读取验证码并登录，再签到；
5. 失败时通过 PushPlus 通知（可选）。

整个过程不需要你点击；浏览器窗口会弹出约 10-20 秒后自动关闭。

## 首次配置

### 1. 准备邮箱 IMAP 授权码

工具需要读取 GLaDOS 登录验证码邮件。以 NetEase（yeah.net / 163 / 126）为例：

1. 打开 https://mail.yeah.net 并登录；
2. 进入 `设置` → `POP3/SMTP/IMAP`；
3. 开启 `IMAP/SMTP 服务`（按提示完成手机验证）；
4. 新增/查看 `授权密码`（授权码），复制保存。

> 授权码不是邮箱登录密码。它允许工具读取该邮箱，建议不要外泄；如泄露可在邮箱设置中删除/重置。

如果你希望更安全，建议给 GLaDOS 绑定一个专用邮箱，或设置邮件转发规则，只让工具读取专用邮箱。

### 2. 保存配置

双击 `setup.cmd`，按提示输入：

- GLaDOS 邮箱（默认 `zijian_yang@yeah.net`）
- IMAP 服务器（默认 `imap.yeah.net`）
- IMAP 端口（默认 `993`）
- 邮箱 IMAP 授权码（输入不显示）
- PushPlus Token（可选，失败通知用；不需要直接回车）

配置保存在：

```text
%LOCALAPPDATA%\glados-checkin\auto-config.json
```

授权码和 PushPlus Token 使用 Windows DPAPI 加密，只有当前 Windows 用户能解密。

### 3. 手动测试一次

双击 `checkin.cmd`。

第一次运行时，浏览器会打开：

- 如果浏览器配置里还有有效会话，直接签到；
- 如果会话失效，会自动走邮箱验证码登录。

成功时控制台/日志会显示类似：

```text
签到成功：Checkin! Got 6 Points，积分 6
```

或：

```text
签到成功：今日已签到
```

### 4. 创建计划任务

双击 `install_task.cmd`，会创建名为 `GLaDOS Auto Checkin` 的计划任务：

- 每天 09:00 运行；
- 仅当前用户已登录时运行；
- 电脑关机/未登录导致错过时会尽量在下次可用时补跑。

安装脚本最后会询问是否立即运行一次测试，建议选 `Y`。

## 日常使用

不需要操作。每天 09:00 会弹出一次 Chrome 窗口，自动签到后关闭。

日志：

```text
%LOCALAPPDATA%\glados-checkin\auto-checkin.log
```

失败时（如果配置了 PushPlus）会收到通知，可以手动双击 `checkin.cmd` 查看详细过程。

## 注意

- **Turnstile 要求窗口可见**：任务运行时请不要把窗口最小化或移到屏幕外；脚本会自动打开/关闭。
- **电脑需要开机且用户已登录**：如果 09:00 电脑关机、睡眠或未登录，任务会在下次可用时补跑；如果整天没开机，当天可能漏签。
- **Cookie 仍会过期**：约 2-3 天一次，工具会自动用邮箱验证码重新登录，不需要你操作。
- **不要删除浏览器配置目录**：`%LOCALAPPDATA%\glados-checkin\browser-profile` 保存了登录态，删除后下次需要重新登录（会自动完成，但会多花几十秒）。
- **GitHub Actions**：仓库里的 workflow 已改为检测到 Turnstile 时跳过、不报错；实际签到由本工具负责。

## 修改运行时间

方式一：打开 Windows“任务计划程序”，找到 `GLaDOS Auto Checkin`，编辑触发器。

方式二：修改 `install_task.ps1` 里的 `-At '09:00'`，重新运行 `install_task.cmd`。

## 卸载

```powershell
Unregister-ScheduledTask -TaskName "GLaDOS Auto Checkin" -Confirm:$false
```

如需彻底清理，再删除：

```text
%LOCALAPPDATA%\glados-checkin
```

## 故障排查

| 现象 | 处理 |
|------|------|
| `未找到 auto-config.json` | 先运行 `setup.cmd` |
| IMAP 测试失败 | 检查邮箱授权码、IMAP 服务器、端口；确认邮箱已开启 IMAP |
| 等待邮件验证码超时 | 确认邮箱能收到 GLaDOS 验证码；检查垃圾邮件；手动运行 `checkin.cmd` 观察 |
| Turnstile 未通过 | 确认窗口是正常可见的（不要最小化/移出屏幕）；重试或手动运行 `checkin.cmd` |
| 计划任务没有运行 | 检查“任务计划程序”中的任务状态；确认当前用户已登录、电脑未关机 |
| 想立即签到 | 双击 `checkin.cmd` |
