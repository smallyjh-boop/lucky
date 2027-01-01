# 威联通 NAS 内网测试版

只在局域网内访问（`http://NAS的IP:3000`），不对外开放，**不需要 Cloudflare 或任何穿透**。

- 登录方式：测试账号（邮箱 + 密码）。Google 和 LINE 要求 https 域名作回调，内网无法使用，留给正式版
- 全站 `noindex`，页面顶部有测试版提示
- 代码合并到 `main` 后，GitHub 自动构建 `ghcr.io/<owner>/lucky:staging` 镜像（`<owner>` 即仓库所有者，小写），NAS 上的 watchtower 约 10 分钟内自动更新（若此前按旧镜像名部署，请先按下方「已有部署切换新镜像」步骤更新 compose 与 `.env`）

> 完整的分步教程与 Variables/Secrets 清单见 [docs/setup-guide.md](../../docs/setup-guide.md) 第一部分。

## 步骤摘要

1. 路由器里给 NAS 固定 IP，例如 `192.168.1.100`
2. GitHub 仓库 → Settings → Secrets and variables → Actions → Variables：添加 `LAN_URL` = `http://192.168.1.100:3000`，然后手动运行一次“构建测试版镜像”
3. 在 GitHub 生成只读拉镜像令牌（classic PAT，仅 `read:packages`）；NAS 会用它在 `docker login ghcr.io`
4. NAS 安装 Container Station 3.x，开启 SSH
5. 建目录 `/share/Container/lucky-staging`，放入本目录的 `docker-compose.yml` 和 `.env.example`，复制为 `.env` 并填写
   - `LUCKY_IMAGE=ghcr.io/<你的 GitHub 用户名>/lucky`（小写，必须与工作流推送地址一致）
   - `LUCKY_TAG=staging`
   - `NEXT_PUBLIC_SITE_URL` 与仓库变量 `LAN_URL` 相同
6. 登录镜像仓库：`export DOCKER_CONFIG=/share/Container/lucky-staging/.docker && docker login ghcr.io -u <GitHub 用户名>`（密码是 `read:packages` 令牌）
7. 启动：`docker compose pull && docker compose up -d`

## 已有部署切换新镜像

如果 NAS 上此前已按旧配置部署（例如旧版 `docker-compose.yml` 指向旧镜像 `lucky-web`，或 `.env` 未设置 `LUCKY_IMAGE` / `LUCKY_TAG`），watchtower 只会继续跟踪容器当前运行的旧镜像，需按以下步骤完成切换：

1. **更新编排文件**：用仓库最新的 `deploy/qnap/docker-compose.yml` 覆盖 `/share/Container/lucky-staging/docker-compose.yml`，防止旧 compose 继续拉取旧镜像。
2. **更新 `.env`**：补充或修改以下两项，确保与 GitHub Actions 实际推送地址和标签一致：
   - `LUCKY_IMAGE=ghcr.io/<你的 GitHub 用户名>/lucky`（小写）
   - `LUCKY_TAG=staging`
3. **确认 `ghcr.io` 登录与拉取权限**：确认所用 GitHub classic PAT 具备 `read:packages` 权限且对新镜像包可读；在持久凭据目录下检查或重新登录：
   ```bash
   cd /share/Container/lucky-staging
   export DOCKER_CONFIG=/share/Container/lucky-staging/.docker
   docker login ghcr.io -u <GitHub 用户名>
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
   确认 `web` 容器已切换为 `ghcr.io/<你的 GitHub 用户名>/lucky:staging` 且镜像 ID 已更新、服务均为 `running`，并访问 `http://NAS的IP:3000/api/health` 确认服务正常（此后 watchtower 也会自动跟踪新镜像）。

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
