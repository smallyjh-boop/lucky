# 订阅与支付配置（Stripe）

Lucky 的 Pro 订阅（月付 / 年付）由 Stripe 提供支付与账单管理，网站和 App 共用同一个账号与同一份订阅权益。后端不依赖 Web 会话判断权益，而是以 `subscriptions` 表（由 Stripe Webhook 写入）为唯一真实来源。

## 1. 功能概览

- 计划：`free`（默认）与 `pro`（月付 `month` / 年付 `year`，价格 ID 由环境变量配置）。
- 权益规则：订阅状态为 `active` 或 `trialing`，且 `current_period_end` 晚于当前时间，才判定为 Pro；过期、取消到期、欠费（`past_due`）、`canceled`、`incomplete` 等一律回落 Free。
- 数据表（`AUTO_MIGRATE=true` 启动时自动幂等创建，受 PostgreSQL advisory lock 保护）：
  - `billing_customers`：`user_id` → `stripe_customer_id`，保证同一账号只创建一个 Stripe Customer。
  - `subscriptions`：`user_id`、`stripe_customer_id`、`stripe_subscription_id`（唯一）、`price_id`、`plan`、`interval`、`status`、`current_period_end`、`cancel_at_period_end`、最近事件水位 `last_event_created` / `last_event_id`、时间戳。
  - `stripe_webhook_events`：以 Stripe `event.id` 为主键做 Webhook 幂等。
- API（网站 `apps/web/app/api/billing/*`，均同时支持 Web Cookie 会话与 App `Authorization: Bearer <mobile token>`）：
  - `GET /api/billing/status`：返回当前计划、状态、到期时间、是否到期取消、Stripe 是否已配置（`configured`）、未配置原因（`configurationError`: `missing_secret_key` / `missing_webhook_secret` / `missing_price`）与可用方案（`availableIntervals`）；未登录 401。
  - `POST /api/billing/checkout`：校验 `{ interval: 'month' | 'year', priceId?, locale? }`，复用/创建 Stripe Customer，创建订阅 Checkout Session 并返回 `{ url }`。Web Cookie 请求要求同源；未配置完整可收单配置返回 `503 { error: 'billing_not_configured' }`；用户已有生效 Pro 订阅时返回 `409 { error: 'already_subscribed' }`（引导到 Portal 变更方案，避免重复扣费）；按登录用户限流（10 次 / 60 秒），超限 `429 { error: 'rate_limited' }` 并带 `Retry-After`。
  - `POST /api/billing/portal`：创建 Billing Portal Session 返回 `{ url }`；没有客户记录时返回 `400 { error: 'no_billing_account' }`；配置要求与限流（20 次 / 60 秒，超限 429 + `Retry-After`）同 Checkout。
  - `POST /api/billing/webhook`：公开端点，读取原始请求体校验 `Stripe-Signature`；签名失败 400，未配置 `STRIPE_WEBHOOK_SECRET` 返回 503。处理事件：
    - `checkout.session.completed`：仅在本地 `billing_customers` 已登记该 Customer 且归属与 `metadata.userId` / `client_reference_id` 一致、且 `metadata.priceId` 命中服务端白名单时，创建 `incomplete` 占位记录；不新建 Customer 绑定、不直接授予 Pro，已有订阅记录时不回退状态也不推进水位。
    - `customer.subscription.created` / `.updated` / `.deleted`：校验 Customer 本地归属与用户声明一致、Price ID 命中服务端白名单后，在事务内加锁并按水位 upsert 状态、价格、周期结束时间、`cancel_at_period_end`；`deleted` 标记 `canceled`，权益回落 Free。
    - `invoice.payment_failed`：仅当本地订阅当前为 `active` / `trialing`、Customer 归属匹配，且发票 `period_end` 不早于当前周期结束时间时，才把订阅标记为 `past_due`；已取消或已恢复的订阅不会被迟到的失败事件覆盖。
    - 其它事件只记录幂等，不修改订阅；非白名单价格、非本地 Customer 或归属不一致的事件会被忽略（仍记为已处理），不新建绑定也不赋权。
- Stripe API 版本与 Webhook 事件处理假设：
  - 调用 Stripe REST API 固定发送 `Stripe-Version: 2024-06-20`；若切换该版本需同步复核 `current_period_end`、`invoice.period_end` / `lines.data[].period.end` 与订阅 `status` 字段结构。
  - 每条订阅维护最近事件水位 `(event.created, event.id)`（按 Unix 秒递增、同秒以 event ID 字典序打破平局）；事务内先按 `stripe_subscription_id` 取 PostgreSQL advisory lock 再 `SELECT ... FOR UPDATE`，比水位更旧的乱序/重复事件直接忽略，数据库 upsert/状态更新也带水位条件兜底，保证并发投递不会用旧状态覆盖新状态。
  - 不依赖事件到达顺序更新权益：权益始终取该用户有效订阅（`active` / `trialing` 且未过期）中到期时间最晚的一条；没有有效订阅时才回退展示最近更新的无效记录，避免新写入的无效记录掩盖仍有效的订阅。
  - Webhook 只做状态同步，不信任事件里的用户/客户映射：所有事件必须对应本地 Checkout 已登记的 `billing_customers` 归属，订阅事件只接受服务端配置的白名单 Price ID；事件本身不创建 Customer 绑定、不绕过白名单赋权。
- Web：`/[locale]/subscription` 四语定价/订阅页（当前计划、到期时间、月付/年付升级按钮、管理订阅按钮），`/[locale]/me` 显示订阅状态与入口。
- App：`/(tabs)/me` 进入 `/subscription` 订阅页；使用移动会话 Bearer 调接口，通过 `WebBrowser.openBrowserAsync`（正确 await）打开 Checkout / Portal，并监听 `AppState` 回到 active 与页面重新聚焦时重新请求 `/api/billing/status` 刷新状态，失败时显示错误与重试。
- 未配置 Stripe 时：`/api/billing/status` 正常返回 `configured: false` 与 `configurationError`，页面显示“支付功能尚未开通”，不会崩溃；其他登录、排盘、存盘功能不受影响。订阅页与账号页区分加载中 / 未登录 / 读取失败（错误 + 重试）/ Free，读取失败不会误显示为免费用户。

> 实现使用 `fetch` 调用 Stripe REST API（固定 `Stripe-Version: 2024-06-20`），没有新增 `stripe` npm 依赖。

## 2. Stripe 后台准备

以下操作在 Stripe Dashboard 中完成（先使用**测试模式**，正式上线再切到 Live 模式重复一次）：

1. **创建商品与价格**
   - Product：例如 `Lucky Pro`，类型选 Service。
   - Price 1：周期 **Monthly**（按月 recurring），记录 `price_...` → 填到 `STRIPE_PRICE_PRO_MONTHLY`。
   - Price 2：周期 **Yearly**（按年 recurring），记录 `price_...` → 填到 `STRIPE_PRICE_PRO_YEARLY`。
   - 货币按目标市场选择（如 THB），价格自定；不需要在代码里写金额。
   - 只配置一个价格时，只开放对应方案，另一个方案前端显示“该方案暂未开放”。
2. **开启 Customer Portal**
   - Settings → Billing → Customer portal（或 Billing → Customer portal）。
   - 开启“允许客户取消订阅”“更新支付方式”“查看账单历史”；取消方式建议选“到期时取消（cancel at period end）”。
   - 保存并确保 Portal 处于启用状态，否则 `/api/billing/portal` 会返回错误。
3. **配置 Webhook 端点**
   - Developers → Webhooks → Add endpoint。
   - Endpoint URL：`https://你的域名/api/billing/webhook`（本地测试用 Stripe CLI，见第 4 节）。
   - 订阅以下事件：
     - `checkout.session.completed`
     - `customer.subscription.created`
     - `customer.subscription.updated`
     - `customer.subscription.deleted`
     - `invoice.payment_failed`
   - 创建后复制 **Signing secret**（`whsec_...`）→ 填到 `STRIPE_WEBHOOK_SECRET`。
4. **获取 API Secret Key**
   - Developers → API keys → Secret key（`sk_test_...` / `sk_live_...`）→ 填到 `STRIPE_SECRET_KEY`。
   - 不要提交到 Git，也不要写进 App 的 `EXPO_PUBLIC_*` 变量。

## 3. 环境变量

写入 `apps/web/.env.local`（本地）或部署目录 `.env`（NAS / 服务器，`docker-compose.yml` 已通过 `env_file: .env` 注入）。全部为**可选**：不配时订阅功能优雅降级为不可用。

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `STRIPE_SECRET_KEY` | 启用支付时必填 | Stripe Secret key：`sk_test_...` / `sk_live_...` |
| `STRIPE_WEBHOOK_SECRET` | 启用支付时必填 | Webhook 签名密钥 `whsec_...`；本地 `stripe listen` 会输出临时值。缺少时视为未配置可收单，避免“可付款但无法履约” |
| `STRIPE_PRICE_PRO_MONTHLY` | 开放月付时必填 | 月付 Pro 的 Price ID（`price_...`） |
| `STRIPE_PRICE_PRO_YEARLY` | 开放年付时必填 | 年付 Pro 的 Price ID（`price_...`） |
| `NEXT_PUBLIC_SITE_URL` | 部署已有 | Checkout / Portal 的 `success_url` / `cancel_url` / `return_url` 基址，同时用于站点 SEO；推荐配置 |
| `APP_URL` | 可选 | `NEXT_PUBLIC_SITE_URL` 的兼容别名；两者都未配置时回退到 `http://localhost:3000` |

说明：
- `configured` 为 true 的条件：`STRIPE_SECRET_KEY` 与 `STRIPE_WEBHOOK_SECRET` 均已配置，且至少配置了一个 Price ID；checkout 还要求所请求 interval 对应的 Price ID 已配置（否则 503 `price_not_configured`）。缺任一项时 `/api/billing/status` 返回 `configured: false`，并通过 `configurationError` 给出原因（`missing_secret_key` / `missing_webhook_secret` / `missing_price`），Checkout / Portal 返回 503。避免出现可创建 Checkout 收款但 Webhook 无法验签履约的情况。
- `SITE_URL` 会被规范化为 origin + 路径前缀（去掉末尾 `/`），必须是 `http(s)` 地址；本地默认 `http://localhost:3000`。
- 网站与 App 的回调地址通过 `source` 区分：Web 回到 `/{locale}/subscription?checkout=success|cancelled`，App 追加 `&source=mobile` 提示关闭浏览器返回 App。
- 移动端不需要也不能配置 Stripe 密钥；App 只调用网站 `/api/billing/*` 并拿到一次性跳转 URL。

## 4. 本地测试

### 4.1 启动网站与 Stripe CLI

```bash
# 1) 启动本地数据库与网站（示例）
pnpm --filter web dev

# 2) 另开终端登录 Stripe CLI 并转发 Webhook 到本地
stripe login
stripe listen --forward-to localhost:3000/api/billing/webhook
# 记录输出中的 whsec_... 写入 apps/web/.env.local 的 STRIPE_WEBHOOK_SECRET，并重启 dev
```

也可以在第二个终端触发指定事件（使用 Stripe CLI 构造签名）：

```bash
stripe trigger checkout.session.completed
stripe trigger customer.subscription.created
stripe trigger customer.subscription.updated
stripe trigger customer.subscription.deleted
stripe trigger invoice.payment_failed
```

注意：`stripe trigger` 生成的是 Stripe 构造的测试对象，`metadata.userId` / `priceId` 与本地 `billing_customers` 归属通常对不上，按第 4 项安全策略会被忽略（不会新建绑定或赋权），这是预期行为；要验证完整链路，请在网站/App 走真实 Checkout 流程（测试卡见下），并先在本地完成一次 Checkout 建立 Customer 归属。Webhook 端点返回 200 即表示验签和幂等处理通过；重复投递同一事件不会重复写入，乱序旧事件会被水位忽略。

### 4.2 Stripe 测试卡与支付方式（订阅不支持 PromptPay）

- 成功支付：卡号 `4242 4242 4242 4242`，有效期任意未来日期，CVC 任意 3 位，邮编任意。
- 需要 3DS 验证：`4000 0025 0000 3155`。
- 被拒绝：`4000 0000 0000 9995`。
- **PromptPay 限制**：Stripe Checkout 在订阅模式（`mode=subscription`）下不支持 PromptPay，仅一次性支付（`mode=payment`）支持。Lucky Pro 订阅使用 `mode=subscription`，因此请使用卡等订阅模式支持的方式完成支付测试与正式收款；如需 PromptPay 需改用其他收款方案（不在当前实现范围内）。
- 支付方式（卡等订阅模式支持的方式）可在 Stripe Dashboard → Settings → Payment methods 中开启或关闭，Checkout 会自动展示可用方式。

### 4.3 端到端测试步骤

1. 用测试账号登录网站，打开 `/th/subscription`（或 `en` / `zh-hans` / `zh-hant`）。
2. 确认页面显示当前计划“免费版”、状态“未订阅”；未登录时按钮跳转登录页。
3. 点击“升级月付 Pro”，跳转到 Stripe Checkout；用测试卡支付；Stripe 自动带 `metadata.userId` 与 `subscription_data.metadata.userId`。
4. 页面跳回 `/{locale}/subscription?checkout=success`，Webhook 处理后显示“Pro 会员”“生效中”和下次续费日期；`/me` 也同步显示 Pro。
5. 在 App 用同一账号登录 → “我的” → “订阅与账单” → 订阅页应显示同一份 Pro 权益（三端共用账号权益）。
6. 点击“管理订阅”打开 Customer Portal，取消订阅（Cancel at period end）；Webhook 更新 `cancel_at_period_end=true`，到期前仍为 Pro，到期后回落 Free。
7. 检查 `GET /api/billing/status`：未登录 401；登录后返回 plan/status/currentPeriodEnd/cancelAtPeriodEnd/configured/configurationError/availableIntervals。
8. 清空 `STRIPE_*` 环境变量并重启：订阅页和接口返回 `configured: false` 与 `configurationError: 'missing_secret_key'`，UI 显示暂不可用，不出现 500 或崩溃。
9. 仅保留 `STRIPE_SECRET_KEY` 与 Price ID、去掉 `STRIPE_WEBHOOK_SECRET`：`status` 返回 `configured: false`、`configurationError: 'missing_webhook_secret'`，`POST /api/billing/checkout` 返回 503 `billing_not_configured`，不会创建可付款但无法履约的 Checkout。
10. 已生效 Pro 用户再次调用 `POST /api/billing/checkout`：返回 409 `already_subscribed`，UI 提示通过“管理订阅”变更方案。
11. 连续高频调用 `checkout` / `portal` 超过限额：返回 429 `rate_limited` 且响应头带 `Retry-After`。

### 4.4 安全检查

- Web Cookie 会话的 `POST /api/billing/checkout` / `portal` 必须带同源 `Origin`/`Referer`（或 `Sec-Fetch-Site: same-origin`），否则 403 `forbidden_origin`。
- App 使用移动会话 `Authorization: Bearer ...`，不走 Cookie CSRF 校验；移动会话失效返回 401 并清除本地登录态。
- Webhook 只读取原始请求体验签，不依赖 Cookie 会话；签名错误 400 `invalid_signature`，不泄露内部错误。
- Webhook 必须同时通过本地 Customer 归属校验（`billing_customers` 中已有记录且与事件 metadata / `client_reference_id` 一致）与服务端 Price ID 白名单校验；同 Stripe 账号其它来源的事件无法改绑定或授予 Pro，事件不会新建 Customer 绑定。
- 订阅更新在事务内按订阅加锁并按事件水位顺序应用；旧事件、迟到失败事件与并发事件不会覆盖较新状态。权益读取优先选择有效订阅，不受无效历史记录更新时间影响。
- 请求体限制：Checkout / Portal 4KB（超限 413），Webhook 512KB（超限 413）。
- 限流：Checkout 10 次 / 60 秒 / 用户、Portal 20 次 / 60 秒 / 用户，超限 429 `rate_limited` + `Retry-After`。
- 价格白名单在服务端校验，客户端传入未知或与 interval 不匹配的 `priceId` 返回 400 `invalid_price`。

## 5. 上线检查

- [ ] Stripe 切到 Live 模式，创建正式 Product 与月付/年付 Price，更新 `STRIPE_PRICE_PRO_MONTHLY` / `STRIPE_PRICE_PRO_YEARLY`。
- [ ] 使用 Live 模式的 `sk_live_...` 与正式 Webhook 端点的 `whsec_...`。
- [ ] 正式 Webhook 端点 URL 为 `https://你的域名/api/billing/webhook`，已订阅全部 5 个事件并处于 enabled。
- [ ] 生产 `.env` 的 `NEXT_PUBLIC_SITE_URL` / `BETTER_AUTH_URL` 为正式 `https` 域名（不要是 `lucky.example.com` 占位地址），确保 Checkout / Portal 回跳地址正确。
- [ ] Customer Portal 在 Live 模式也完成配置并保存。
- [ ] 用真实测试账号走一遍：月付支付成功 → Web 与 App 均显示 Pro → Customer Portal 取消 → 到期回落 Free。
- [ ] `GET /api/billing/status` 在未登录时 401；未配置密钥的环境页面显示暂不可用。
- [ ] 不在仓库、日志或聊天中暴露 `STRIPE_SECRET_KEY`、`STRIPE_WEBHOOK_SECRET`；`apps/mobile` 不配置任何 Stripe 密钥。
- [ ] 确认数据库迁移已创建 `billing_customers`、`subscriptions`、`stripe_webhook_events`（`AUTO_MIGRATE=true` 启动日志无报错，可重复重启验证幂等）。
- [ ] 上线后可用 Stripe CLI 或 Dashboard Webhook 日志确认事件返回 2xx，重复投递不会重复变更权益。

## 6. 常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| 订阅页显示“支付功能尚未开通”/ 接口返回 503 `billing_not_configured` | 未配置 `STRIPE_SECRET_KEY`、`STRIPE_WEBHOOK_SECRET`，或未配置任何 `STRIPE_PRICE_PRO_*`；查看 `/api/billing/status` 的 `configurationError` 并按第 3 节补齐后重启 |
| 点击升级返回 503 `price_not_configured` | 该 interval 对应的 `STRIPE_PRICE_PRO_MONTHLY` / `STRIPE_PRICE_PRO_YEARLY` 未配置 |
| 点击升级返回 409 `already_subscribed` | 当前账号已有生效中的 Pro 订阅；请使用“管理订阅”（Customer Portal）变更方案，避免重复扣费 |
| 请求返回 429 `rate_limited` | 短时间内请求过多，按响应头 `Retry-After` 秒数后重试 |
| Checkout 返回 400 `invalid_price` | 客户端传入的 `priceId` 不在服务端白名单或与 interval 不匹配（正常 UI 不应出现） |
| Webhook 返回 400 `invalid_signature` | `STRIPE_WEBHOOK_SECRET` 与 Stripe 端点 / `stripe listen` 输出不一致，或请求体被中间件改写 |
| Webhook 返回 503 `webhook_not_configured` | 未配置 `STRIPE_WEBHOOK_SECRET`（同时 Checkout 也会返回 503 `billing_not_configured`） |
| Webhook 返回 200 但状态未变化 | 事件被安全策略忽略：Customer 不在本地 `billing_customers`、归属与 metadata / `client_reference_id` 不一致、Price ID 不在白名单，或事件比该订阅已应用水位更旧；查看服务端日志/Stripe Dashboard 事件内容 |
| 支付成功但状态仍为 Free | 检查 Webhook 是否送达并返回 200；`checkout.session.completed` 只创建 `incomplete` 占位记录，需等 `customer.subscription.created/updated` 写入 `active` 与周期结束时间；确认 Price ID 已在服务端配置且本地 Customer 归属由 Checkout 建立 |
| 管理订阅返回 400 `no_billing_account` | 当前账号还没有 Stripe Customer（从未创建过 Checkout）；先订阅一次或联系支持 |
| 管理订阅打不开 | 检查 Stripe Dashboard 的 Customer Portal 是否已启用 |
| App 支付后页面没刷新 | 关闭系统浏览器回到 App 时 `AppState` 回到 active 或订阅页重新聚焦会自动重新请求 `/api/billing/status`；失败时显示错误与重试按钮 |
