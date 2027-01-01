# 配置教程：内网测试版、正式版、App

Lucky 分两套环境，都**不需要 Cloudflare 隧道或任何内网穿透**：

| | 内网测试版 | 正式版 |
| --- | --- | --- |
| 跑在哪里 | 威联通 NAS | 云服务器（推荐新加坡机房） |
| 谁能访问 | 只有同一局域网（Wi-Fi）里的设备 | 所有人 |
| 网址 | `http://NAS的IP:3000` | `https://你的域名` |
| 登录方式 | 测试账号（邮箱 + 密码） | LINE、Google |
| 搜索引擎 | 禁止收录 | 允许收录 |
| 更新方式 | 合并到 `main` 后自动更新 | 你手动决定何时上线 |
| 镜像标签 | `:staging` | `:prod` 和版本号（如 `v1.0.0`） |
| App | “Lucky 测试”，连 NAS | “Lucky”，连正式网站 |

为什么内网版不能用 LINE/Google 登录：这两家要求回调地址是公网可访问的 https 域名（本机 `localhost` 除外），局域网 IP 不被接受。所以内网版改用测试账号，正式版会强制关闭测试账号（即使误开也不生效，CI 每次都会检查）。

全文用 `192.168.1.100` 代表 NAS 的 IP，`你的域名` 代表正式域名，请替换成你自己的。

---

## 准备：GitHub 拉镜像的令牌

两套环境都从 GitHub 镜像仓库拉镜像，仓库是私有的，需要一个只读令牌：

1. GitHub 右上角头像 → **Settings** → **Developer settings** → **Personal access tokens** → **Tokens (classic)** → **Generate new token (classic)**
2. Note：`lucky-pull`；Expiration 按需要选（例如 1 年）；只勾选 **read:packages**
3. 生成后复制保存，只显示一次。NAS 和服务器都可以用这一个

---

## 准备：GitHub 仓库变量、Secrets 与部署位置

镜像工作流统一推送到 `ghcr.io/<GITHUB_REPO_OWNER>/<repo>`（当前仓库即 `ghcr.io/<GITHUB_REPO_OWNER>/lucky`，`<GITHUB_REPO_OWNER>` 为仓库所有者个人或组织名、全小写），compose 里的 `LUCKY_IMAGE` 必须与它一致。

| 类型 | 名称 | 在哪里配置 | 用途 |
| --- | --- | --- | --- |
| GitHub Actions Variable | `LAN_URL` | 仓库 Settings → Secrets and variables → Actions → Variables | 内网测试版构建参数 `NEXT_PUBLIC_SITE_URL`，例如 `http://192.168.1.100:3000`。建议配置；未配置时工作流不会失败，会打印 warning 并回退使用该示例默认地址，仅影响构建期站点 URL（canonical、sitemap 等） |
| GitHub Actions Variable | `PROD_URL` | 同上 | 正式版构建参数 `NEXT_PUBLIC_SITE_URL`，例如 `https://你的域名`。**正式上线前必须配置**；未配置时工作流不会失败，会打印 warning 并回退使用占位地址 `https://lucky.example.com`，构建期站点 URL（canonical、sitemap 等）会使用该占位地址，运行时登录/跳转由 `BETTER_AUTH_URL` 等运行时配置决定 |
| GitHub Actions Secret | `GITHUB_TOKEN`（自动提供） | 无需手动创建 | 工作流登录 ghcr.io 并推送镜像；仓库 Settings → Actions → General 需允许 workflow 写入 packages（默认已允许） |
| GHCR 拉取凭据 | Personal access token（classic），仅勾选 `read:packages` | 在 NAS/服务器上手动 `docker login ghcr.io` | 拉取私有镜像，不是 GitHub Actions Secret |

当前没有自动部署服务器的工作流，因此不需要配置服务器 SSH 主机/密钥；部署位置与服务器侧 `.env` 由人工维护：

| 环境 | 主机与路径 | 服务器侧 `.env` 关键变量 |
| --- | --- | --- |
| 内网测试版 | NAS `/share/Container/lucky-staging` | `LUCKY_IMAGE=ghcr.io/<GITHUB_REPO_OWNER>/lucky`、`LUCKY_TAG=staging`、`NEXT_PUBLIC_SITE_URL`、`DOCKER_CONFIG_JSON` |
| 正式版 | 云服务器 `/opt/lucky` | `LUCKY_IMAGE=ghcr.io/<GITHUB_REPO_OWNER>/lucky`、`LUCKY_TAG=prod` 或版本标签、`SITE_DOMAIN`、`BETTER_AUTH_SECRET`、Google/LINE 密钥；可选订阅支付 `STRIPE_*`（见 [billing-setup.md](billing-setup.md)） |

> 如果以后新增 SSH 自动部署，再按需增加 `DEPLOY_HOST`、`DEPLOY_USER`、`DEPLOY_PATH`、`SSH_PRIVATE_KEY` 等 Variables/Secrets；当前手工部署不需要。

---

# 第一部分：内网测试版（威联通 NAS）

## 1.1 固定 NAS 的 IP

在路由器后台的 DHCP 设置里，把 NAS 绑定到固定 IP，例如 `192.168.1.100`。网址在构建镜像时写进去，IP 变了就要重新构建。

## 1.2 GitHub 设置内网网址并构建镜像

1. 当前 GitHub 仓库 → **Settings** → **Secrets and variables** → **Actions** → **Variables** → **New repository variable**
   - Name：`LAN_URL`
   - Value：`http://192.168.1.100:3000`（不要以 `/` 结尾）
   - 以前设过 `STAGING_URL` 的可以删掉
   - 也可以用命令行设置：`gh variable set LAN_URL --body http://192.168.1.100:3000`
   - 未配置 `LAN_URL` 时“构建测试版镜像”不会失败，而是在日志中打印 warning，并回退使用示例默认值 `http://192.168.1.100:3000`；该值仅用于构建期站点 URL（canonical、hreflang、sitemap、robots 等），运行时登录/跳转由 `deploy/qnap/docker-compose.yml` 通过 `.env` 中的 `NEXT_PUBLIC_SITE_URL` 自动赋值给 `BETTER_AUTH_URL`（不要在 QNAP `.env` 中单独配置 `BETTER_AUTH_URL`，否则会被 compose 的 `environment` 覆盖失效）。NAS 实际 IP 不是这个时仍建议配置，避免构建期站点 URL 指向示例地址
2. **Actions** → 左侧 **构建测试版镜像** → **Run workflow**，等绿色对勾（约 3 分钟）。工作流会推送 `ghcr.io/<GITHUB_REPO_OWNER>/lucky:staging` 和 `:<commit-sha>` 标签

## 1.3 NAS 准备

1. **App Center** 安装 **Container Station**（3.x）
2. **控制台** → **网络和文件服务** → **Telnet/SSH** → 勾选“允许 SSH 连接”
3. 电脑终端：`ssh admin@192.168.1.100`

## 1.4 放置文件并填写 .env

```bash
mkdir -p /share/Container/lucky-staging
cd /share/Container/lucky-staging
```

用 File Station 把仓库 `deploy/qnap/` 里的 `docker-compose.yml` 和 `.env.example` 上传到这个文件夹，然后：

```bash
cp .env.example .env
vi .env
```

| 变量 | 填什么 |
| --- | --- |
| `LUCKY_IMAGE` | `ghcr.io/<GITHUB_REPO_OWNER>/lucky`（仓库所有者小写，与工作流推送地址一致；当仓库归属组织或他人时不要写成个人登录用户名） |
| `LUCKY_TAG` | `staging`（保持默认） |
| `POSTGRES_PASSWORD` | 执行 `openssl rand -hex 24` 生成 |
| `NEXT_PUBLIC_SITE_URL` | `http://192.168.1.100:3000`，与 `LAN_URL` 相同 |
| `BETTER_AUTH_SECRET` | 执行 `openssl rand -base64 32` 生成 |
| `STRIPE_*`（可选） | 订阅支付完整配置：`STRIPE_SECRET_KEY`、`STRIPE_WEBHOOK_SECRET`（Webhook 签名密钥）与价格 ID `STRIPE_PRICE_PRO_MONTHLY` / `STRIPE_PRICE_PRO_YEARLY`；内网版可留空，订阅页会提示暂不可用。配置步骤见 [billing-setup.md](billing-setup.md) |
| 其他 | 保持默认 |

内网版**不用填** Google、LINE 密钥。

> 以前按旧教程部署过（带 Cloudflare 隧道）的：用新的 `docker-compose.yml` 覆盖旧文件，`.env` 里删掉 `CLOUDFLARE_TUNNEL_TOKEN` 和 Google/LINE 密钥，把 `NEXT_PUBLIC_SITE_URL` 改成内网地址，然后执行 `docker compose up -d --remove-orphans`，旧的 cloudflared 容器会被删掉。Cloudflare 后台的隧道和 Access 应用也可以删掉。

## 1.5 登录镜像仓库并启动

威联通 admin 的家目录重启后会清空，所以登录凭据存在持久文件夹里：

```bash
cd /share/Container/lucky-staging
export DOCKER_CONFIG=/share/Container/lucky-staging/.docker
docker login ghcr.io -u <GITHUB_USERNAME>     # 填持有 PAT 的登录用户名（与镜像命名空间 <GITHUB_REPO_OWNER> 区分），Password 填准备阶段的令牌
docker compose pull
docker compose up -d
docker compose ps
```

四个容器（web、postgres、backup、watchtower）都应该是 running。

## 1.6 验证

| 检查项 | 方法 | 预期 |
| --- | --- | --- |
| 网站运行 | 同一 Wi-Fi 下浏览器打开 `http://192.168.1.100:3000/api/health` | `{"ok":true,"env":"lan",...}` |
| 首页 | 打开 `http://192.168.1.100:3000` | 泰文首页，顶部有测试版提示 |
| 测试账号 | 右上角“เข้าสู่ระบบ” → “ยังไม่มีบัญชีทดสอบ? สมัครที่นี่” → 填邮箱和密码 | 注册后进入“บัญชีของฉัน” |
| 自动更新 | 合并代码到 `main` 后等 10–15 分钟 | 网站自动变成新版本 |

测试账号的邮箱不需要真实存在（例如 `test1@lucky.test`），不会发验证邮件。注意要用 IP 地址访问，用 `nas.local` 之类的名字访问时，登录会因为地址不一致而失败。

---

# 第二部分：正式版（云服务器）

## 2.1 买服务器、配域名

1. 云服务器：2 核 4 GB 起，系统 **Ubuntu 24.04**，机房选 **新加坡**（泰国访问延迟低）。阿里云国际、腾讯云国际、AWS Lightsail、DigitalOcean、Vultr 都可以
2. 安全组/防火墙只放行 **22、80、443** 端口
3. 域名 DNS 添加两条 A 记录，都指向服务器公网 IP：
   - `@` → 服务器 IP
   - `www` → 服务器 IP
   - 域名托管在 Cloudflare 的话，先把这两条记录的“代理状态”设成**仅 DNS**（灰色云朵），等证书申请成功后再考虑开启

## 2.2 GitHub 设置正式网址并构建镜像

1. **Settings** → **Secrets and variables** → **Actions** → **Variables** → 新建 `PROD_URL` = `https://你的域名`（或执行 `gh variable set PROD_URL --body https://你的域名`）。正式上线前必须配置：未配置时工作流不会失败，会打印 warning 并回退使用占位地址 `https://lucky.example.com`，构建期生成的站点 URL（canonical、hreflang、sitemap、robots 等）会使用该占位地址；运行时登录与页面跳转地址由部署环境的运行时配置决定（正式 compose 通过 `SITE_DOMAIN` 设置 `BETTER_AUTH_URL=https://${SITE_DOMAIN}`，不依赖该构建参数）。上线前请配置 `PROD_URL` 后重新构建并部署
2. 构建正式版镜像，两种方式任选：
   - **Actions** → **构建正式版镜像** → **Run workflow**（产出 `:prod` 和 `:prod-<sha7>`）
   - 推送版本标签：`git tag v1.0.0 && git push origin v1.0.0`（产出 `:prod`、`:v1.0.0`、`:prod-<sha7>`，镜像构建成功后自动创建同名 GitHub Release）
   - 完整发版流程与验收清单见 [release-checklist.md](release-checklist.md)

## 2.3 申请 LINE 登录

1. 打开 [LINE Developers Console](https://developers.line.biz/console/)，用 LINE 账号登录
2. **Create a new provider**：填品牌名，例如 `Lucky`
3. 在这个 Provider 里 **Create a new channel** → 选 **LINE Login**
   - Region to provide the service：**Thailand**
   - Channel name：用户在授权页看到的名字，例如 `Lucky ดูดวง`
   - App types：勾选 **Web app**
   - 填联系邮箱，同意条款后创建
4. 渠道 → **LINE Login** 标签页 → **Callback URL**：
   ```
   https://你的域名/api/auth/callback/line
   ```
5. **Basic settings** 标签页：复制 **Channel ID** → `LINE_CLIENT_ID`，**Channel secret** → `LINE_CLIENT_SECRET`
6. **申请邮箱权限**（建议）：同一页 **OpenID Connect** → **Email address permission** → **Apply**，上传一张网站说明“会获取邮箱及用途”的截图（隐私政策页或登录页下方的说明）。不申请也能登录，但同一个人先后用 Google 和 LINE 登录会被当成两个账号
7. 渠道默认是 **Developing**，只有你自己和 **Roles** 里的测试人员能登录。正式开放前切换为 **Published**

## 2.4 申请 Google 登录

1. 打开 [Google Cloud Console](https://console.cloud.google.com/) → 新建项目 `lucky`（不需要开通结算）
2. 搜索 **Google Auth Platform** → **开始**：应用名称 `Lucky`，支持邮箱选你自己，受众选 **外部**，填联系邮箱，创建
3. **品牌塑造**：“已获授权的网域”添加 `你的域名`，填首页和隐私政策链接
4. **受众**：测试阶段添加测试用的 Google 账号
5. **客户端** → **创建客户端** → 应用类型 **Web 应用**，名称 `Lucky Web`，已获授权的重定向 URI：
   ```
   https://你的域名/api/auth/callback/google
   ```
6. 复制 **客户端 ID** → `GOOGLE_CLIENT_ID`，**客户端密钥** → `GOOGLE_CLIENT_SECRET`。密钥只完整显示一次，可以“下载 JSON”保存
7. 正式开放前：**受众** → **发布应用**。只用 openid、email、profile 基本权限，不需要 Google 审核

## 2.5 服务器部署

```bash
ssh root@服务器IP
curl -fsSL https://get.docker.com | sh          # 安装 Docker
mkdir -p /opt/lucky && cd /opt/lucky
```

把仓库 `deploy/production/` 里的 `docker-compose.yml`、`Caddyfile`、`.env.example` 传到 `/opt/lucky`（例如在电脑上用 `scp deploy/production/* deploy/production/.env.example root@服务器IP:/opt/lucky/`），然后：

```bash
cp .env.example .env
nano .env
```

| 变量 | 填什么 |
| --- | --- |
| `SITE_DOMAIN` | `你的域名`（不带 https 和 www） |
| `LUCKY_IMAGE` | `ghcr.io/<GITHUB_REPO_OWNER>/lucky`（仓库所有者小写，与工作流推送地址一致；当仓库归属组织或他人时不要写成个人登录用户名） |
| `LUCKY_TAG` | `prod`，回滚时改成版本号 |
| `POSTGRES_PASSWORD` | `openssl rand -hex 24` 生成 |
| `BETTER_AUTH_SECRET` | `openssl rand -base64 32` 生成，**不要和内网版相同，上线后不要再改**（改了所有人会被登出） |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | 第 2.4 步 |
| `LINE_CLIENT_ID` / `LINE_CLIENT_SECRET` | 第 2.3 步 |
| `STRIPE_SECRET_KEY`、`STRIPE_WEBHOOK_SECRET`、`STRIPE_PRICE_PRO_MONTHLY`、`STRIPE_PRICE_PRO_YEARLY`（可选） | 订阅支付（Pro 月付/年付），配置与上线检查见 [billing-setup.md](billing-setup.md)；不填则订阅功能暂不可用，不影响其他功能 |

启动：

```bash
docker login ghcr.io -u <GITHUB_USERNAME>     # 填持有 PAT 的登录用户名（与镜像命名空间 <GITHUB_REPO_OWNER> 区分），Password 填准备阶段的令牌
docker compose pull
docker compose up -d
docker compose logs -f caddy                     # 看到 certificate obtained successfully 即证书申请成功，Ctrl+C 退出
```

## 2.6 验证

| 检查项 | 方法 | 预期 |
| --- | --- | --- |
| HTTPS | 打开 `https://你的域名` | 有小锁，泰文首页，没有测试版提示 |
| 健康检查 | `https://你的域名/api/health` | `{"ok":true,"env":"production",...}` |
| www 跳转 | `https://www.你的域名` | 跳到 `https://你的域名` |
| 允许收录 | `https://你的域名/robots.txt` | 允许抓取，带 Sitemap |
| LINE 登录 | 登录页 → LINE | 跳到 LINE 授权页，同意后回到“บัญชีของฉัน” |
| Google 登录 | 登录页 → Google | 测试用户账号能登录 |
| 没有测试账号 | 登录页 | 只有 LINE 和 Google 两个按钮 |

最后到 [Google Search Console](https://search.google.com/search-console) 添加网站并提交 `https://你的域名/sitemap.xml`。

## 2.7 更新和回滚

正式版不会自动更新，先在内网版测好，再上线：

```bash
# 1. 电脑上打标签，GitHub 自动构建
git tag v1.0.1 && git push origin v1.0.1
# 2. 构建完成后，服务器上
cd /opt/lucky && docker compose pull && docker compose up -d
```

出问题回滚：把 `.env` 的 `LUCKY_TAG` 改成上一个版本号（例如 `v1.0.0`），再执行 `docker compose pull && docker compose up -d`。

数据库每晚自动导出到 `/opt/lucky/data/backups`，保留 30 天。建议另外定期下载到 NAS 或电脑。正式发版的完整步骤（版本号、标签、Release、App 签名构建与验收）见 [release-checklist.md](release-checklist.md)。

---

# 第三部分：App（苹果和安卓）

App 分两个版本，可以同时装在一部手机上：

| | 内网测试版 | 正式版 |
| --- | --- | --- |
| 名字 | Lucky 测试 | Lucky |
| 连接 | `http://192.168.1.100:3000` | `https://你的域名` |
| 安装方式 | 安卓直接装 APK；苹果装到已登记的测试设备 | App Store / Google Play |
| 构建命令 | `eas build --profile lan` | `eas build --profile production` |

内网测试版 App 只在手机连着同一个 Wi-Fi 时能连上服务器。它允许局域网 http；正式版只允许 https。

## 3.1 一次性准备

1. 注册 [Expo](https://expo.dev) 账号（免费）
2. 电脑安装 Node.js 22.18+ 和 pnpm，然后 `npm install -g eas-cli`，`eas login`
3. 在 `apps/mobile` 目录执行 `eas init`（或 `eas init --id <projectId>`），把项目关联到你的 Expo 账号；由于项目使用动态配置 `apps/mobile/app.config.ts`，CLI 无法自动写回 `projectId`，请按 [release-checklist.md](release-checklist.md#4-eas-签名构建外部人工步骤) 中的说明手工写入 `extra.eas.projectId`（推荐写入静态 `apps/mobile/app.json`，由 `app.config.ts` 自动合并保留）并用 `npx expo config --type public` 与 `eas project:info` 验证生效
4. 配置 EAS 环境变量：`eas.json` 的三个 profile 分别对应 `development`、`preview`（内网测试版 `lan` 使用）、`production` 环境，API 地址不写死在仓库里。可在 expo.dev → 项目 → **Environment variables** 页面添加，或用命令行：

   ```bash
   cd apps/mobile
   # lan profile 使用 preview 环境：填 NAS 内网地址
   eas env:create --environment preview --name EXPO_PUBLIC_API_URL --value http://192.168.1.100:3000 --visibility plaintext
   # production profile 使用 production 环境：填正式 https 地址
   eas env:create --environment production --name EXPO_PUBLIC_API_URL --value https://你的域名 --visibility plaintext
   # development profile 使用 development 环境（按需）
   eas env:create --environment development --name EXPO_PUBLIC_API_URL --value http://192.168.1.100:3000 --visibility plaintext
   ```

   已有同名变量时用 `eas env:update` 或网页修改。本地 `expo start` 不读 EAS 环境变量，请复制 `apps/mobile/.env.example` 为 `apps/mobile/.env`，设置 `EXPO_PUBLIC_API_URL`（真机调试填电脑局域网 IP）。
5. 包名：默认正式版 `com.lucky.app`、内网测试版 `com.lucky.app.lan`（自动追加 `.lan`，两个版本可同时安装）。首次上架前如需改成自己的反向域名包名，在 EAS 的 `preview` 和 `production` 环境同时设置 `APP_BUNDLE_ID`（例如 `com.你的品牌.lucky`），内网版会自动变成 `com.你的品牌.lucky.lan`。**上架后不能再改**
6. 正式上架需要：苹果开发者账号（每年 99 美元）、Google Play 开发者账号（一次性 25 美元）。EAS 签名构建需要 Expo 账号与本地/CI 的 EAS 凭据，属于外部人工步骤，见 [release-checklist.md](release-checklist.md)

## 3.2 构建内网测试版

```bash
cd apps/mobile
eas build --profile lan --platform android     # 产出 APK，下载链接发到手机直接安装
eas build --profile lan --platform ios         # 需要先 eas device:create 登记测试 iPhone
```

iPhone 第一次打开时会询问“允许查找本地网络上的设备”，要选**允许**，否则连不上 NAS。构建前确认 EAS `preview` 环境的 `EXPO_PUBLIC_API_URL` 是当前 NAS 的 IP。

## 3.3 构建并上架正式版

```bash
cd apps/mobile
eas build --profile production --platform all
eas submit --profile production --platform ios       # 提交到 App Store Connect
eas submit --profile production --platform android   # 提交到 Google Play
```

App 内的 LINE/Google 登录沿用网站的同一套账号授权；订阅支付（Pro 月付/年付）已接入 Stripe，与网站共用同一账号权益，配置见 [billing-setup.md](billing-setup.md)。当前版本 0.1.0 尚无签名安装包记录，正式签名构建与上架属于外部人工步骤，完整清单见 [release-checklist.md](release-checklist.md)。

---

## 常见问题

| 现象 | 原因和解决 |
| --- | --- |
| 内网打不开网站 | 电脑/手机要连同一个局域网；`docker compose ps` 看 web 是否 running |
| 内网版页面里的链接、canonical 或 sitemap 是 `localhost` 或旧 IP | `LAN_URL` 没设（此时工作流日志有 warning 并回退到 `http://192.168.1.100:3000`，影响构建期站点 URL）或 IP 变了：配置/修改仓库变量 `LAN_URL` 后重新运行“构建测试版镜像”；运行时登录/跳转地址由 `deploy/qnap/docker-compose.yml` 读取 NAS `.env` 的 `NEXT_PUBLIC_SITE_URL` 自动赋值给 `BETTER_AUTH_URL`（不要在 QNAP `.env` 中单独配置 `BETTER_AUTH_URL`，否则会被 compose `environment` 覆盖失效） |
| 内网版测试账号登录后又回到登录页 | 访问地址和 NAS `.env` 的 `NEXT_PUBLIC_SITE_URL` 不一致（例如用了主机名）；`deploy/qnap/docker-compose.yml` 会通过 `NEXT_PUBLIC_SITE_URL` 自动覆盖 `BETTER_AUTH_URL`，请改用 IP 访问并确保 `.env` 中 `NEXT_PUBLIC_SITE_URL` 与访问地址一致（不要单独配置 `BETTER_AUTH_URL`） |
| 测试账号注册失败 | 密码少于 8 位，或这个邮箱已经注册过 |
| `docker compose pull` 报 `unauthorized` | NAS 上没先 `export DOCKER_CONFIG=...` 再登录；或令牌没有 `read:packages` 权限 |
| 重启 NAS 后不自动更新 | 检查 `/share/Container/lucky-staging/.docker/config.json` 是否存在，不存在就重新登录 |
| 正式版证书申请失败 | DNS 还没生效（`ping 你的域名` 看是否是服务器 IP）；80/443 端口没放行；Cloudflare 代理没关 |
| 构建日志提示 `PROD_URL` 未配置，或正式版 canonical/sitemap/robots 中出现 `https://lucky.example.com` | 未配置仓库变量 `PROD_URL`，工作流回退使用了占位地址，仅影响构建期生成的站点 URL（运行时登录/跳转由 `BETTER_AUTH_URL` 等运行时配置决定）；按 2.2 配置 `PROD_URL`（`gh variable set PROD_URL --body https://你的域名` 或 Settings → Variables）后重新构建并部署 |
| Google 报 `redirect_uri_mismatch` | 重定向 URI 要和 `https://你的域名/api/auth/callback/google` 逐字一致，没有末尾 `/` |
| LINE 报 `Invalid redirect_uri` | LINE Login 标签页的 Callback URL 没填对 |
| 只有自己能用 LINE 登录 | 渠道还是 Developing：在 Roles 加测试人员，或切换为 Published |
| Google 显示无法登录 | 账号没加到“受众 → 测试用户”，或应用还没发布 |
| 内网版 App 显示 offline | 手机没连同一个 Wi-Fi；iPhone 没允许“本地网络”；EAS `preview` 环境的 `EXPO_PUBLIC_API_URL`（或本地 `.env`）没填当前 NAS 的 IP |
| 订阅页显示支付暂不可用，或 `/api/billing/status` 返回 `configured=false` | 未配置完整 Stripe 可收单配置：`STRIPE_SECRET_KEY`、`STRIPE_WEBHOOK_SECRET` 与至少一个价格 ID（`STRIPE_PRICE_PRO_MONTHLY` / `STRIPE_PRICE_PRO_YEARLY`）；查看 status 的 `configurationError` 并按 [billing-setup.md](billing-setup.md) 补齐后重启；未配置时不影响登录、排盘与存盘 |
| Stripe Webhook 返回 400 `invalid_signature` | `STRIPE_WEBHOOK_SECRET` 与 Stripe 后台端点（或本地 `stripe listen` 输出）不一致；重新复制后重启 Web |
| 构建镜像报错镜像名无效 | 检查 `LUCKY_IMAGE` 是否为 `ghcr.io/<GITHUB_REPO_OWNER>/lucky`（仓库所有者小写），与工作流推送地址一致 |

## 安全要点

- NAS：不要在路由器上转发 3000 端口；关闭 UPnP、myQNAPcloud 远程访问；不要把 QTS 管理后台暴露到公网
- 服务器：只开放 22、80、443；建议改用 SSH 密钥登录并禁用密码登录
- `.env`、Google/LINE 密钥、GitHub 令牌不要提交到仓库，也不要发在聊天里
- 内网版和正式版用不同的 `BETTER_AUTH_SECRET` 和数据库密码
- 内网版只用假数据
