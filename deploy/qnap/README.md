# 威联通 NAS 内网测试版

只在局域网内访问（`http://NAS的IP:3000`），不对外开放，**不需要 Cloudflare 或任何穿透**。

- 登录方式：测试账号（邮箱 + 密码）。Google 和 LINE 要求 https 域名作回调，内网无法使用，留给正式版
- 全站 `noindex`，页面顶部有测试版提示
- 代码合并到 `main` 后，GitHub 自动构建 `ghcr.io/<GITHUB_REPO_OWNER>/lucky:staging` 镜像（`<GITHUB_REPO_OWNER>` 即仓库所有者个人或组织名，小写，以工作流实际推送地址为准），NAS 上的 watchtower 约 10 分钟内自动更新（若此前按旧镜像名部署，请先按下方「已有部署切换新镜像」步骤更新 compose 与 `.env`）

> 完整的分步教程与 Variables/Secrets 清单见 [docs/setup-guide.md](../../docs/setup-guide.md) 第一部分。

## 步骤摘要

1. 路由器里给 NAS 固定 IP，例如 `192.168.1.100`
2. GitHub 仓库 → Settings → Secrets and variables → Actions → Variables：添加 `LAN_URL` = `http://192.168.1.100:3000`（或 `gh variable set LAN_URL --body http://192.168.1.100:3000`），然后手动运行一次“构建测试版镜像”。未配置时工作流不会失败，会打印 warning 并回退使用该示例默认值，仅影响构建期站点 URL（canonical/sitemap 等）；运行时登录/跳转由 `deploy/qnap/docker-compose.yml` 通过 `.env` 中的 `NEXT_PUBLIC_SITE_URL` 自动赋值给 `BETTER_AUTH_URL`（不要在 QNAP `.env` 中单独配置 `BETTER_AUTH_URL`，否则会被 compose 的 `environment` 覆盖失效）。NAS 实际 IP 不同时仍建议配置
3. 在 GitHub 生成只读拉镜像令牌（classic PAT，仅 `read:packages`）；NAS 会用它在 `docker login ghcr.io`
4. NAS 安装 Container Station 3.x，开启 SSH
5. 建目录 `/share/Container/lucky-staging`，放入本目录的 `docker-compose.yml` 和 `.env.example`，复制为 `.env` 并填写
   - `LUCKY_IMAGE=ghcr.io/<GITHUB_REPO_OWNER>/lucky`（小写，填仓库所有者个人或组织名，必须与工作流实际推送地址一致，不要误填成个人登录用户名）
   - `LUCKY_TAG=staging`
   - `NEXT_PUBLIC_SITE_URL` 与仓库变量 `LAN_URL` 相同
   - `DOCKER_CONFIG_JSON`（默认 `/share/Container/lucky-staging/.docker/config.json`，供 watchtower 挂载）
6. 登录镜像仓库：`export DOCKER_CONFIG=/share/Container/lucky-staging/.docker && docker login ghcr.io -u <GITHUB_USERNAME>`（`<GITHUB_USERNAME>` 为持有 `read:packages` 令牌的操作者 GitHub 用户名，与镜像命名空间 `<GITHUB_REPO_OWNER>` 区分；密码是 `read:packages` 令牌，且登录目录需与 `.env` 中的 `DOCKER_CONFIG_JSON` 所在目录一致）
7. 启动：`docker compose pull && docker compose up -d`

## 已有部署切换新镜像

如果 NAS 上此前已按旧配置部署（例如旧版 `docker-compose.yml` 指向旧镜像 `lucky-web`，或 `.env` 未设置 `LUCKY_IMAGE` / `LUCKY_TAG`），watchtower 只会继续跟踪容器当前运行的旧镜像，需按以下步骤完成切换：

1. **更新编排文件**：用仓库最新的 `deploy/qnap/docker-compose.yml` 覆盖 `/share/Container/lucky-staging/docker-compose.yml`，防止旧 compose 继续拉取旧镜像。
2. **更新 `.env`**：补充或修改以下配置，确保与 GitHub Actions 实际推送地址和标签一致：
   - `LUCKY_IMAGE=ghcr.io/<GITHUB_REPO_OWNER>/lucky`（小写，填仓库所有者个人或组织名，或直接填工作流实际推送地址；当仓库归属组织或他人时不要写成操作者用户名）
   - `LUCKY_TAG=staging`
   - 检查 `DOCKER_CONFIG_JSON` 路径（未设置时 compose 默认挂载 `/share/Container/lucky-staging/.docker/config.json`）
3. **确认 `ghcr.io` 登录与拉取权限，并保证凭据路径与 watchtower 挂载一致**：确认所用 GitHub classic PAT 具备 `read:packages` 权限且对目标镜像包可读；先通过 `docker compose config` 确认 `watchtower` 实际挂载到 `/config.json` 的宿主机路径（默认 `/share/Container/lucky-staging/.docker/config.json`），将 `DOCKER_CONFIG` 设为该宿主机文件所在目录后再登录，确保生成的 `config.json` 与 watchtower 挂载的是同一路径（若解析出的宿主机文件名不是 `config.json`，登录完成后请将生成的 `config.json` 复制到该目标文件，或将 `DOCKER_CONFIG_JSON` 指向新生成的 `config.json`）：
   ```bash
   cd /share/Container/lucky-staging
   docker compose config   # 以解析出的 watchtower 挂载到 /config.json 的宿主机实际路径为准
   export DOCKER_CONFIG=/share/Container/lucky-staging/.docker   # 替换为上面解析出的宿主机凭据文件所在目录
   mkdir -p "$DOCKER_CONFIG"
   docker login ghcr.io -u <GITHUB_USERNAME>   # 填持有 PAT 的登录用户名，与镜像命名空间 <GITHUB_REPO_OWNER> 区分
   ```
4. **拉取新镜像并重建容器**：
   ```bash
   docker compose pull && docker compose up -d
   ```
5. **验证容器镜像版本生效**：
   ```bash
   docker compose images web
   docker inspect --format '{{.Config.Image}} -> {{.Image}}' "$(docker compose ps -q web)"
   docker compose ps
   ```
   确认 `web` 容器已切换为 `ghcr.io/<GITHUB_REPO_OWNER>/lucky:staging`（工作流实际推送地址）且镜像 ID 已更新、服务均为 `running`，并访问 `http://NAS的IP:3000/api/health` 确认服务正常（此后 watchtower 也会使用一致的 `DOCKER_CONFIG_JSON` 凭据自动跟踪新镜像）。

## 检查

- `http://NAS的IP:3000/api/health` 返回 `{"ok":true,"env":"lan",...}`
- 登录页显示“测试账号”表单，可以注册并登录

## 安全

- 不要在路由器上转发 3000 端口，关闭 UPnP 和 myQNAPcloud 远程访问
- 只用假数据测试

## 常用命令

```bash
export DOCKER_CONFIG=/share/Container/lucky-staging/.docker
docker compose ps                 # 查看状态
docker compose logs -f web        # 看网站日志
docker compose pull && docker compose up -d   # 手动更新
```
