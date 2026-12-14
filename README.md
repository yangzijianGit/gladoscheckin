# Glados自动签到

## 食用方式：

1. 直接注册GLaDOS(注册地址在 https://github.com/glados-network/GLaDOS 实时更新)

成功后输入邀请码: M8WGU-E9AK5-ZSIL4-IN9J8 激活

2. 通过 https://glados.space/landing/M8WGU-E9AK5-ZSIL4-IN9J8 注册, 自动填写激活

3. 通过 https://m8wgu-e9ak5-zsil4-in9j8.glados.space , 自动填写激活
   
### **Fork**本仓库

![图片加载失败](imgs/1.png)

### 添加**secret**

1. 跳转至自己的仓库的`Settings`->`Secrets and variables`->`Action`

2. 添加1个`repository secret`，命名为`COOKIES`，其值对应GLaDOS账号的cookie值中的有效部分（获取方式如下）

- 在GLaDOS的签到页面按`F12`

- 切换到`Network`页面下，刷新

![图片加载失败](imgs/2.png)

- 点击第一个选项卡后在`Request Headers`下找到`Cookie`，右键复制cookie的值即可

  > 参考格式：`gld:sess=...; gld:sess.sig=...`（必须同时包含这两项）
  >
  > 注意：GLaDOS 新版的 `gld:sess` 会话服务端有效期约 60 小时，过期后 Actions 会报“没有权限”，需要重新登录获取 Cookie。

![图片加载失败](imgs/3.png)

- 多账号请在 `COOKIES` 中 添加多个 `cookies` 中间使用 `&`连接即可。（例如： `c1&c3&c3...`）

### 本地全自动签到（必选，Actions 已无法签到）

2026-12 起 GLaDOS 新增反 Bot 机制：签到前必须获取 challenge（nonce+proof），且对机房出口 IP（GitHub Actions runner）直接返回 `Bot check-in is not allowed` 并倒扣 1 分。已实测对齐官方前端的完整请求（challenge/proof/浏览器头/curl_cffi TLS 指纹）仍被 IP 级拦截，**Actions 无法再完成签到**。

因此 `checkin.py` 在 Actions 中默认运行 `CHECKIN_MODE=probe`（只做 Cookie 健康检查与提醒，不发签到请求），真实签到由本地工具完成：

- 双击 `tools/auto_checkin/setup.cmd`，按提示配置邮箱 IMAP 授权码
- 双击 `tools/auto_checkin/install_task.cmd`，创建每天 09:00 的计划任务
- 工具会用可见 Chrome 自动签到；Cookie 过期时自动用邮箱验证码登录
- 详细说明见 [tools/auto_checkin/README.md](tools/auto_checkin/README.md)

### Cookie 定期刷新

GLaDOS 新版的登录会话约 60 小时过期，无法只靠 GitHub Actions 自维持。仓库提供了本地一键刷新工具：

- 双击 `tools/refresh_cookie/refresh.cmd`
- 首次运行需要登录 GLaDOS 和 GitHub；之后每 2-3 天运行一次即可
- 详细说明见 [tools/refresh_cookie/README.md](tools/refresh_cookie/README.md)

3. plus 微信推送（非必须）

- 添加1个`repository secret`，命名为`PUSHPLUS`，其值对应pushplus秘钥: [获取地址](http://www.pushplus.plus)。

### **star**自己的仓库

![图片加载失败](imgs/4.png)

## 文件结构

```shell
│  checkin.py	# 签到脚本
│
├─.github
│  └─workflows
│          gladosCheck.yml	# Actions 配置文件
```

## 声明

本项目不保证稳定运行与更新, 因GitHub相关规定可能会删库, 请注意备份
