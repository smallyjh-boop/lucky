# Google 和 LINE 登录配置

> 完整的分步教程见 [setup-guide.md](setup-guide.md) 第二部分，本页是登录部分的摘要。
>
> LINE、Google 登录只在**正式版**（https 域名）和本地开发（localhost）可用。内网测试版用测试账号登录，见下文。

网站使用 Better Auth，回调地址固定为：

| 登录方式 | 回调地址 |
| --- | --- |
| Google | `https://你的域名/api/auth/callback/google` |
| LINE | `https://你的域名/api/auth/callback/line` |

本地开发把域名换成 `http://localhost:3000`。每个环境的地址都要在后台登记，必须完全一致。局域网 IP（如 `http://192.168.1.100:3000`）不被 LINE 和 Google 接受。

只有填了密钥的登录方式才会显示在登录页上，所以可以先只开通其中一种。

## LINE 登录（泰国用户优先）

1. 打开 [LINE Developers Console](https://developers.line.biz/console/)，用 LINE 账号登录
2. 创建 Provider（填公司或品牌名），再在其中创建 **LINE Login** 渠道
   - Region：Thailand
   - App types：勾选 Web app
3. 在渠道的 **LINE Login** 标签页填 Callback URL（可以一行一个，填多个环境）
4. 在 **Basic settings** 标签页复制 Channel ID 和 Channel secret，分别填到 `LINE_CLIENT_ID` 和 `LINE_CLIENT_SECRET`
5. **申请邮箱权限**：Basic settings → OpenID Connect → Email address permission → Apply
   - 需要上传一张截图，说明网站会向用户告知获取邮箱的用途（隐私政策或同意页面）
   - 没有邮箱权限也可以登录，系统会给账号分配一个不可投递的占位地址；但同一个人用 Google 和 LINE 登录时，就无法自动合并成同一个账号
6. 渠道默认是 **Developing** 状态，只有渠道管理员和测试人员能登录。测试完成后点 **Publish** 公开

## Google 登录

1. 打开 [Google Cloud Console](https://console.cloud.google.com/)，新建项目
2. **OAuth 同意屏幕**：用户类型选“外部”，填应用名称、支持邮箱、隐私政策链接；范围保留默认的 email、profile、openid
3. **凭据 → 创建凭据 → OAuth 客户端 ID**，应用类型选 **Web 应用**
   - 已获授权的 JavaScript 来源：`https://你的域名`
   - 已获授权的重定向 URI：上表中的 Google 回调地址
4. 把客户端 ID 和密钥分别填到 `GOOGLE_CLIENT_ID` 和 `GOOGLE_CLIENT_SECRET`
5. 测试阶段把测试账号加到“测试用户”里；正式上线前提交发布

## 其他必填项

- `BETTER_AUTH_SECRET`：随机字符串，用 `openssl rand -base64 32` 生成；正式版和内网版要用不同的值
- `BETTER_AUTH_URL`：网站的完整地址，和回调地址的域名一致
- `DATABASE_URL`：PostgreSQL 连接串；`AUTO_MIGRATE=true` 时，启动时会自动创建账号表

## 内网测试版：测试账号

- NAS 上的 `docker-compose.yml` 已设置 `ENABLE_TEST_LOGIN=true`，登录页会出现“测试账号”表单（邮箱 + 密码，密码至少 8 位）
- 邮箱不需要真实存在，不发验证邮件
- 只要 `APP_ENV=production`，测试账号就强制关闭，即使误设了 `ENABLE_TEST_LOGIN=true`。CI 的冒烟测试每次都会检查这一点

## App 登录（系统浏览器 + 深链 + 一次性授权码）

App 复用同一套 Web 登录页和账号（Google / LINE，内网测试版用测试账号），不新增 Google / LINE 的回调地址。流程：

1. App 生成 PKCE `verifier` 和 `challenge = BASE64URL(SHA-256(verifier))`，调用 `POST /api/mobile/auth/start`，提交 `{ redirectUri, codeChallenge, locale }`，得到 `state` 和登录页地址 `${BETTER_AUTH_URL}/{locale}/login?mobile=<state>`。
2. App 用系统浏览器 / `expo-web-browser` 的 `openAuthSessionAsync` 打开登录页；用户在网页上正常用 LINE 或 Google 登录（登录页会提示完成后自动返回 App）。
3. 登录成功后 Web 跳转到 `GET /api/mobile/auth/complete?state=...`：服务端校验 Web 会话，消费 `state`（10 分钟有效、只能用一次），生成 2 分钟有效的一次性授权码，然后 `302` 到 App 深链 `lucky://auth/callback?code=...&state=...`（内网测试版为 `lucky-lan://auth/callback?...`）。深链里只有短时授权码，**没有**长期会话 token。
4. App 收到深链后调用 `POST /api/mobile/auth/exchange`，提交 `{ code, state, verifier }`；服务端原子消费授权码并校验 PKCE 与 `state`，返回 `{ token, expiresAt, user }`。授权码只能成功换取一次，换取失败（如 PKCE 不匹配）也会作废。
5. App 把 token 和用户信息存入 `expo-secure-store`，调用 API 时带 `Authorization: Bearer <token>`（Web 端 Better Auth 开启 bearer 插件，与 Cookie 会话共用同一账号）。
6. `GET /api/mobile/auth/session` 用于启动时校验会话；返回 401 时 App 清除本地安全存储并回到未登录状态。`POST /api/mobile/auth/sign-out` 删除服务端会话，App 同时清除本地存储。

### 需要的环境变量与配置

- `BETTER_AUTH_URL`（或 `NEXT_PUBLIC_SITE_URL`）：Web 完整地址；App 的 `EXPO_PUBLIC_API_URL` 必须指向同一个服务地址（本地开发用 `http://localhost:3000` 或电脑局域网 IP，正式版用 `https://你的域名`）。
- `BETTER_AUTH_SECRET`、`DATABASE_URL`：与网页登录相同。
- `AUTO_MIGRATE=true`：启动时除账号表外，还会自动创建 `saved_readings`（存盘）、`mobile_auth_requests`、`mobile_auth_codes` 三张表（幂等，可重复执行）。
- `MOBILE_AUTH_REDIRECT_URIS`（可选）：允许的深链回调地址白名单，逗号分隔。默认 `lucky://auth/callback,lucky-lan://auth/callback`，与 `apps/mobile/app.config.ts` 的 `scheme`（正式版 `lucky`，内网测试版 `lucky-lan`）一致。修改 scheme 或使用其它客户端时必须同步更新。
- App 端深链由 `app.config.ts` 的 `scheme` 自动注册，无需在 Google / LINE 后台额外登记；Expo Go 使用 `exp://` scheme，无法匹配默认白名单，请用内网测试版 / 正式版构建或在 `MOBILE_AUTH_REDIRECT_URIS` 中加入对应回调地址。
- 内网测试版没有 LINE / Google 密钥时，登录页的测试账号表单同样走上述流程（提交后跳到 `/api/mobile/auth/complete`）。

### 存盘接口（需登录）

- `GET /api/readings`：列出当前账号的排盘记录（按时间倒序）。
- `POST /api/readings`：保存排盘记录，请求体 `{ kind, title, payload, locale }`；服务端校验类型、标题长度、语言和 JSON payload 大小。
- `GET /api/readings/:id`：读取单条记录；只返回属于当前账号的记录，别人的记录返回 404。
- `DELETE /api/readings/:id`：删除单条记录；同样校验归属权。
- 网页用 Cookie 会话，App 用 `Authorization: Bearer <token>`，两种方式共用同一套接口与账号数据。未登录时 App 仍可离线排盘，仅保存/读取存盘需要登录。
