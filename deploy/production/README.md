# 正式版部署（云服务器）

网站和 App 都连这台服务器。Caddy 负责 HTTPS 证书，**不需要 Cloudflare 隧道或任何穿透**。

> 完整的分步教程与 Variables/Secrets 清单见 [docs/setup-guide.md](../../docs/setup-guide.md) 第二部分；发版与验收流程见 [docs/release-checklist.md](../../docs/release-checklist.md)。

## 步骤摘要

1. 买一台云服务器：2 核 4 GB 起，Ubuntu 24.04，推荐新加坡机房
2. 域名 DNS：`@` 和 `www` 的 A 记录指向服务器 IP
3. 服务器安全组/防火墙只开 22、80、443
4. 安装 Docker：`curl -fsSL https://get.docker.com | sh`
5. GitHub 仓库变量 `PROD_URL` = `https://你的域名`（Settings → Variables 或 `gh variable set PROD_URL --body https://你的域名`；正式上线前必须配置，未配置时工作流不会失败但会打印 warning 并回退使用占位地址 `https://lucky.example.com`，仅影响构建期站点 URL（canonical/sitemap 等），运行时登录/跳转由 `BETTER_AUTH_URL` 等运行时配置决定），运行“构建正式版镜像”（或推送 `v1.0.0` 这样的标签）；工作流会推送 `ghcr.io/<GITHUB_REPO_OWNER>/lucky:prod`、`v*` 标签与 `prod-<sha7>`（`<GITHUB_REPO_OWNER>` 即仓库所有者个人或组织名，小写），并在 `v*` 标签构建成功后自动创建同名 GitHub Release
6. 服务器上建 `/opt/lucky`，放入本目录的 `docker-compose.yml`、`Caddyfile`、`.env.example`，复制为 `.env` 并填写
   - `LUCKY_IMAGE=ghcr.io/<GITHUB_REPO_OWNER>/lucky`（小写，填仓库所有者个人或组织名，必须与工作流实际推送地址一致，不要误填成操作者登录用户名）
   - `LUCKY_TAG=prod`（回滚时改成版本号）
   - `SITE_DOMAIN`、`BETTER_AUTH_SECRET`、Google/LINE 密钥
7. 在 GitHub 生成只读拉镜像令牌（classic PAT，仅 `read:packages`），服务器上执行 `docker login ghcr.io -u <GITHUB_USERNAME>`（`<GITHUB_USERNAME>` 为持有 PAT 的登录用户名，与镜像命名空间 `<GITHUB_REPO_OWNER>` 区分），然后 `docker compose pull && docker compose up -d`

## 更新和回滚

正式版**不自动更新**，由你决定什么时候上线：

```bash
cd /opt/lucky
docker compose pull && docker compose up -d     # 更新到最新 :prod
# 回滚：把 .env 里的 LUCKY_TAG 改成上一个版本号（例如 v1.0.0），再执行上面一行
```

## 已有部署切换新镜像

如果服务器此前已按旧配置部署（例如旧版 `docker-compose.yml` 指向旧镜像 `lucky-web`，或 `.env` 未配置 `LUCKY_IMAGE` / `LUCKY_TAG`），直接执行 `docker compose pull` 仍会继续拉取旧镜像，需先按以下步骤切换：

1. **更新编排文件**：用仓库最新的 `deploy/production/docker-compose.yml` 覆盖 `/opt/lucky/docker-compose.yml`，防止旧 compose 继续引用旧镜像地址。
2. **更新 `.env`**：补充或修改以下两项，确保与工作流实际推送地址一致：
   - `LUCKY_IMAGE=ghcr.io/<GITHUB_REPO_OWNER>/lucky`（小写，填仓库所有者个人或组织名，或直接填工作流实际推送地址；当仓库归属组织或他人时不要写成操作者登录用户名）
   - `LUCKY_TAG=prod`（如需锁定版本则填写具体标签，例如 `v1.0.0`）
3. **确认 `ghcr.io` 登录与拉取权限**：确认所用 GitHub classic PAT 包含 `read:packages` 权限且对目标镜像包有拉取权限；如切换了仓库/账号或凭据失效，先重新登录（`-u` 填持有 PAT 的登录用户名，与镜像命名空间 `<GITHUB_REPO_OWNER>` 区分）：
   ```bash
   docker login ghcr.io -u <GITHUB_USERNAME>
   ```
4. **拉取新镜像并重建容器**：
   ```bash
   cd /opt/lucky
   docker compose pull && docker compose up -d
   ```
5. **验证容器镜像版本生效**：
   ```bash
   docker compose images web
   docker inspect --format '{{.Config.Image}} -> {{.Image}}' "$(docker compose ps -q web)"
   docker compose ps
   ```
   确认 `web` 容器运行的是 `ghcr.io/<GITHUB_REPO_OWNER>/lucky:prod`（工作流实际推送地址及目标 `LUCKY_TAG`）且镜像 ID 已更新、服务均为 `running`，并检查 `https://你的域名/api/health` 返回 `{"ok":true,"env":"production",...}`。

## 检查

- `https://你的域名/api/health` 返回 `{"ok":true,"env":"production",...}`
- 登录页只有 LINE 和 Google，没有测试账号
- `https://你的域名/robots.txt` 允许抓取，并带 sitemap
