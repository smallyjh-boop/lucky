# 发版清单（Release Checklist）

适用于正式版镜像（v* 标签）与 App（EAS 签名构建）。部署配置教程见 [setup-guide.md](setup-guide.md)。

当前状态：**版本 0.1.0**；尚无签名安装包记录，App 签名构建、上架与真机实测均属外部人工步骤。仓库不包含任何真实密钥，也不会在本地测试中创建 tag/Release 或推送镜像。

---

## 1. 版本号与标签

- [ ] 版本号取自 `apps/mobile/app.config.ts` 的 `version` 与 `apps/mobile/package.json` 的 `version`（当前 `0.1.0`）；发版时同步更新为 `X.Y.Z`（例如 `0.2.0`）
- [ ] 需要发版的改动已合并到 `main`，CI（`CI` 工作流：测试、typecheck、lint、构建、冒烟测试）全部通过
- [ ] 确认 GitHub 仓库 Variables 已配置（**正式上线前必须配置**；未配置时工作流不会失败，但会打印 warning 并回退：`LAN_URL` 回退为 `http://192.168.1.100:3000`，`PROD_URL` 回退为占位地址 `https://lucky.example.com`。fallback 仅影响构建期生成的站点 URL（canonical、hreflang、sitemap、robots 等）；运行时登录/跳转由 `BETTER_AUTH_URL` 等运行时配置决定，正式 compose 通过 `SITE_DOMAIN` 设置 `BETTER_AUTH_URL`，QNAP compose 通过 `NEXT_PUBLIC_SITE_URL` 自动赋值 `BETTER_AUTH_URL`，不要在 QNAP `.env` 中单独配置）：
  - `LAN_URL`：内网测试版地址，例如 `http://192.168.1.100:3000`
  - `PROD_URL`：正式版地址，例如 `https://你的域名`
  - 配置方式：仓库 **Settings** → **Secrets and variables** → **Actions** → **Variables**，或命令行 `gh variable set LAN_URL --body http://192.168.1.100:3000`、`gh variable set PROD_URL --body https://你的域名`
- [ ] 确认正式服务器 `.env` 已填写：`LUCKY_IMAGE=ghcr.io/<GITHUB_REPO_OWNER>/lucky`（`<GITHUB_REPO_OWNER>` 为仓库所有者小写，与工作流推送地址一致）、`LUCKY_TAG=prod`、`SITE_DOMAIN`、`BETTER_AUTH_SECRET`、`POSTGRES_PASSWORD`、`GOOGLE_CLIENT_ID/SECRET`、`LINE_CLIENT_ID/SECRET`
- [ ] 确认镜像标签与实际推送一致：工作流推送 `ghcr.io/<GITHUB_REPO_OWNER>/<repo>:prod`、`:vX.Y.Z`、`:prod-<sha7>`（当前仓库 `<repo>` 为 `lucky`，`<GITHUB_REPO_OWNER>` 小写）
- [ ] 创建工作流推送的版本标签（由有权限的人在合入后执行）：

  ```bash
  git checkout main && git pull
  git tag -a v0.1.0 -m "Lucky v0.1.0"
  git push origin v0.1.0
  ```

> 不要使用已存在或已推送过的标签；标签一旦推送会触发正式镜像构建与 Release 创建。

## 2. 正式镜像构建验证

- [ ] 打开 GitHub **Actions** → **构建正式版镜像**，确认由 `vX.Y.Z` 标签触发且绿色通过
- [ ] 在 Actions 日志中确认镜像地址为 `ghcr.io/<GITHUB_REPO_OWNER>/lucky`，标签包含 `prod`、`vX.Y.Z`、`prod-<sha7>`
- [ ] 在 Actions 日志中确认没有 `PROD_URL 未配置` 的 warning（若出现说明回退了占位地址 `https://lucky.example.com`，构建期 canonical/sitemap 等站点 URL 会指向占位域名，需配置 `PROD_URL` 后重新构建再上线）
- [ ] 在 GitHub Packages（或个人凭据）确认镜像已推送且包含 `linux/amd64`、`linux/arm64`
- [ ] 服务器上拉取并重启：

  ```bash
  cd /opt/lucky
  docker compose pull
  docker compose up -d
  docker compose ps
  ```

- [ ] 回滚演练（可选）：把 `.env` 的 `LUCKY_TAG` 改为上一个版本标签，执行 `docker compose pull && docker compose up -d`，确认可回到旧版本

## 3. GitHub Release 创建

推送 `v*` 标签且镜像构建成功后，`构建正式版镜像` 工作流的 `release` job 会自动创建同名 GitHub Release（已存在则跳过，Release Notes 自动生成）。

- [ ] 打开仓库 **Releases**，确认 `vX.Y.Z` Release 已创建并关联对应标签
- [ ] 在 Release 说明中补充升级要点、数据库变更说明、已知问题与回滚方法
- [ ] 如需手动补建（例如发布 job 失败后）：

  ```bash
  gh release create v0.1.0 --title v0.1.0 --generate-notes --verify-tag
  ```

- [ ] 不要把密钥、服务器 IP、`.env` 内容写进 Release 说明

## 4. EAS 签名构建（外部人工步骤）

需要 Expo 账号、Apple Developer / Google Play 开发者账号以及本机或 CI 的 EAS 登录凭据（`eas login` 或 `EXPO_TOKEN`）。仓库内已去掉示例地址/包名，构建前先配置 EAS 环境变量：

- [ ] 在 `apps/mobile` 完成动态配置（`app.config.ts`）下的 EAS 项目关联：
  - 由于项目使用动态配置 `apps/mobile/app.config.ts`，执行 `eas init`（或关联已有项目 `eas init --id <projectId>`）时 CLI 无法自动改写 `app.config.ts`，需按 CLI 输出的 `projectId` 手工完成配置（二选一）：
    - **推荐（静态配置合并）**：新建或更新 `apps/mobile/app.json`，写入 `{"expo": {"extra": {"eas": {"projectId": "<你的 EAS projectId>"}}}}`（如需指定账号/组织可同时补充 `"owner": "<你的 Expo 账号或组织名>"`）；`app.config.ts` 会自动合并保留 `config.extra.eas.projectId` 与其他静态字段
    - **直接写入动态配置**：在 `apps/mobile/app.config.ts` 的 `extra` 中显式补充 `eas: { ...existingEas, projectId: '<你的 EAS projectId>' }`（保留 `...existingExtra` 合并逻辑，不要覆盖其他静态 `extra` 字段）
  - 校验配置生效（分别检查 `lan` 与 `production` 变体，确认输出中均包含正确的 `extra.eas.projectId`，且 `eas project:info` 能识别到目标项目）：

    ```bash
    cd apps/mobile
    APP_VARIANT=lan npx expo config --type public
    APP_VARIANT=production npx expo config --type public
    eas project:info
    ```
- [ ] EAS 环境变量已配置：
  - `preview` 环境：`EXPO_PUBLIC_API_URL=http://NAS的IP:3000`（供 `lan` profile 使用）
  - `production` 环境：`EXPO_PUBLIC_API_URL=https://你的域名`
  - `development` 环境：按需配置本机/局域网调试地址
  - 可选：在 `preview` 与 `production` 环境同时设置 `APP_BUNDLE_ID`（默认正式版包名 `com.lucky.app`，内网版自动追加 `.lan`）
- [ ] 确认包名已在首次上架前定稿（上架后不可更改）
- [ ] 构建内网测试版并安装到真机：

  ```bash
  cd apps/mobile
  eas build --profile lan --platform android
  eas build --profile lan --platform ios
  ```

- [ ] 构建正式版签名包：

  ```bash
  cd apps/mobile
  eas build --profile production --platform all
  ```

- [ ] 下载签名产物（APK/AAB、IPA）并记录构建编号；当前 0.1.0 尚无签名安装包记录，首次签名构建完成后在发布记录中补充
- [ ] 提交应用商店：

  ```bash
  eas submit --profile production --platform ios
  eas submit --profile production --platform android
  ```

## 5. 上线验收清单

网站/接口：

- [ ] `https://你的域名/api/health` 返回 `{"ok":true,"env":"production",...}`
- [ ] HTTPS 证书正常，`https://www.你的域名` 跳转到主域名
- [ ] `https://你的域名/robots.txt` 允许抓取并带 sitemap；首页无测试版提示
- [ ] 登录页只有 LINE 和 Google，没有测试账号；两种登录均能完成回调并进入账号页
- [ ] 备份任务生成 `/opt/lucky/data/backups/lucky-*.sql.gz`，权限与保留天数正常
- [ ] `docker compose ps` 所有容器 running，`docker compose logs` 无持续报错
- [ ] 已知问题与回滚标签已记录在 Release

内网测试版：

- [ ] `http://192.168.1.100:3000/api/health` 返回 `env=lan`，测试账号可注册登录
- [ ] 合并 `main` 后 watchtower 自动更新到 `:staging`，NAS 重启后仍能自动更新

App：

- [ ] `lan` 测试包连内网 NAS 正常（iPhone 已允许“本地网络”），离线提示正常
- [ ] `production` 签名包连正式域名正常，无测试版提示
- [ ] 如已接入登录/支付，按对应功能验收（当前 0.1.0 尚未接入）

## 6. 仍属外部人工 / 遗留事项

- [ ] 泰语母语者终审全部泰文文案（签文、运势、数字含义等）
- [ ] 申请并配置 Google / LINE 登录密钥与回调地址（见 [login-setup.md](login-setup.md)）
- [ ] 真实 NAS 与云服务器实测（域名 DNS、防火墙、Caddy 证书、备份恢复）
- [ ] 生成并分发 App 0.1.0 签名安装包（Expo/EAS 账号、Apple/Google 开发者账号）
- [ ] 购买云服务器、域名并完成 Google Search Console 提交
- [ ] 若后续加入自动部署，再配置服务器 SSH/路径相关 GitHub Secrets（当前为人工部署）
