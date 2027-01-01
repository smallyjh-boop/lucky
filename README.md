# Lucky · 多语言在线命理平台

泰文、简体中文、繁体中文、英文四语命理网站，加 iOS / Android App，三端共用一个账号和订阅。规划文档见 Claude Docs 中的《多语言在线命理平台 · 规划方案》。

> 当前状态：**阶段 0 框架**。计算核心已可用并有测试；网站和 App 是可运行的骨架；登录、支付、规则库在后续阶段接入。

## 目录结构

```
apps/
  web/        Next.js 网站（四语路由、SEO、测试版 noindex、Docker）
  mobile/     Expo App（iOS / Android，离线排盘）
packages/
  core/       计算核心：泰式命理（ทักษา、泰国阴历、เลขศาสตร์、ราศี）、八字、节气、农历
  content/    四语界面文案、语言协商
  api/        三端共享的接口类型
  db/         业务数据表（Drizzle ORM + PostgreSQL）；账号表由 Better Auth 管理
deploy/
  qnap/       威联通 NAS 内网测试版（只在局域网访问，测试账号登录）
  production/ 正式版：云服务器 + Caddy 自动 HTTPS、备份
.github/
  workflows/  CI 测试构建；main 分支自动构建内网测试版镜像；v* 标签构建正式版镜像
```

## 本地开发

需要 Node.js 22.18 以上和 pnpm 10。

```bash
corepack enable
pnpm install
pnpm test                 # 运行计算核心与文案测试
pnpm dev:web              # http://localhost:3000 → 自动跳转到 /th 等语言路径
pnpm dev:mobile           # 启动 Expo，用 Expo Go 扫码
```

首次安装 App 依赖后，执行一次 `cd apps/mobile && npx expo install --fix`，把 Expo 相关包对齐到当前 SDK 的版本。安装完成后请提交生成的 `pnpm-lock.yaml`。

本地登录调试：复制 `apps/web/.env.example` 为 `apps/web/.env.local` 并填写。

**配置教程**（内网测试版、正式服务器、LINE/Google 登录、App 构建，一步一步）：[docs/setup-guide.md](docs/setup-guide.md)

App 有内网测试版和正式版两种构建，服务器地址在 `apps/mobile/eas.json` 里设置；本地调试可在 `apps/mobile/.env` 写入 `EXPO_PUBLIC_API_URL=http://电脑或NAS的IP:3000`。

## 计算核心说明

| 功能 | 规则 | 状态 |
| --- | --- | --- |
| 年柱 | 以立春精确时刻为界 | 已完成 |
| 月柱 | 以“节”的时刻为界，五虎遁 | 已完成 |
| 日柱 | 真太阳时定日，23:00 换日或早晚子时（可选） | 已完成 |
| 时柱 | 真太阳时定时辰，五鼠遁 | 已完成 |
| 十神、藏干、纳音、五行计数 | 标准表 | 已完成 |
| 大运 | 阳男阴女顺排，三天折一年 | 已完成 |
| 历史时区与夏令时 | IANA 时区库（例如中国 1986–1991 年夏令时） | 已完成 |
| 节气时刻 | astronomy-engine（VSOP87，含光行差与章动）；模块初始化时指定为默认 provider，可用 `setSunLongitudeProvider()` 替换 | 已完成（586 例独立金标准、1916–2051 年，实测最大偏差 44.51 秒、平均 13.50 秒，样本均 ≤1 分钟；金标准来自 JPL DE440s + Skyfield） |
| 泰式生日星期 | 8 类，周三分昼夜，日出前算前一天（可选） | 已完成 |
| ทักษา | 标准八宫排法、字母组、กาลกิณี；每日幸运色、按生日星期的每日运势 | 已完成 |
| 泰国阴历 | สุริยยาตร์ 传统算法；已用官方公布的 2025、2026 年全部วันพระ验证 | 已完成 |
| วันธงชัย/อธิบดี/อุบาทว์/โลกาวินาศ | 每年由 จ.ศ. 推算（กาลโยค），与 2565–2569 年公开历书一致 | 已完成 |
| 泰式ราศี / ลัคนา | Lahiri 恒星黄道；与泰国官方 2567 年 มหาสงกรานต์ 时刻相差约 20 分钟 | 已完成 |
| เลขศาสตร์ | 字母数值表采用三个泰国来源一致的版本；名字、车牌总和按通用 1–100 含义表 | 已完成（通行说法） |
| 手机号分析 | 后 7 位 6 个数字对、总和；含义取 31 个泰国来源的多数说法，记录各条认同票数 | 已完成（通行说法） |
| 配对 | 生肖六合/三合/冲/害 + ทักษา 落宫 | 已完成 |

**阶段 0 验收门槛**：已达成。模块初始化时将 astronomy-engine（MIT）指定为默认太阳黄经 provider（可通过 `setSunLongitudeProvider()` 替换），`packages/core/test/astro.test.ts` 容差已收紧到 1 分钟：保留原有 14 条公布时刻参考，并新增 586 例独立金标准测试（1916–2051 年，覆盖全部 24 节气、闰年及近午夜边界，实测最大偏差 44.51 秒，586 个样本均 ≤1 分钟）。夹具为 `packages/core/test/fixtures/solar-terms-golden.json`，由 `scripts/generate-solar-terms-golden.py` 基于 JPL DE440s 星历 + Skyfield 在开发期离线生成；Python 与星历数据仅用于开发期生成夹具，CI 不运行该脚本，只通过 `pnpm --filter "./packages/**" test`（见 `.github/workflows/ci.yml`）离线运行夹具测试验证。

## 部署

| 环境 | 位置 | 说明 |
| --- | --- | --- |
| 内网测试版 | 威联通 NAS | [deploy/qnap/README.md](deploy/qnap/README.md)，仓库变量 `LAN_URL` |
| 正式版 | 云服务器 | [deploy/production/README.md](deploy/production/README.md)，仓库变量 `PROD_URL` |

两者都不需要内网穿透。

## 待办（需要外部配合）

- [ ] 泰语母语者终审全部泰文（签文、运势、数字含义等，已初审）
- [ ] Google / LINE 登录密钥（见 docs/login-setup.md）
- [ ] NAS 内网测试版上线（见 deploy/qnap/README.md）
- [ ] 购买云服务器和域名，部署正式版（见 deploy/production/README.md）
- [ ] 导入 GeoNames 城市库；LINE 官方账号每日推送
