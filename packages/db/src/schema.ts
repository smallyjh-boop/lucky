/**
 * 业务数据表，对应规划文档第 8 节。
 * user_id 引用 Better Auth 的 "user" 表（文本主键）。
 * 出生信息以应用层加密后的密文存储，字段以 _enc 结尾。
 */
import { boolean, doublePrecision, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

const id = () => text('id').primaryKey().$defaultFn(() => crypto.randomUUID());
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

/** 用户保存的命主：自己、家人、伴侣 */
export const birthProfiles = pgTable(
  'birth_profiles',
  {
    id: id(),
    userId: text('user_id').notNull(),
    nameEnc: text('name_enc').notNull(),
    /** 加密的 { year, month, day, hour, minute }；hour 为空表示不知道出生时间 */
    birthEnc: text('birth_enc').notNull(),
    timeZone: text('time_zone').notNull(),
    cityId: text('city_id'),
    longitude: doublePrecision('longitude').notNull(),
    gender: text('gender').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('birth_profiles_user_idx').on(t.userId)],
);

/** 计算结果缓存：记录引擎版本和流派选项，保证可复现 */
export const charts = pgTable(
  'charts',
  {
    id: id(),
    profileId: text('profile_id')
      .notNull()
      .references(() => birthProfiles.id, { onDelete: 'cascade' }),
    type: text('type').notNull(), // bazi / thai-birthday / taksa ...
    options: jsonb('options').notNull(),
    engineVersion: text('engine_version').notNull(),
    result: jsonb('result').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('charts_profile_type_idx').on(t.profileId, t.type)],
);

/** 权益：由 RevenueCat / Stripe Webhook 写入，后端是唯一真实来源 */
export const entitlements = pgTable(
  'entitlements',
  {
    id: id(),
    userId: text('user_id').notNull(),
    key: text('key').notNull(), // premium
    source: text('source').notNull(), // ios / android / stripe / promptpay
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('entitlements_user_key_source_uq').on(t.userId, t.key, t.source)],
);

/** 订单流水，用于对账和退款；金额用最小货币单位（萨当 / 分） */
export const purchases = pgTable(
  'purchases',
  {
    id: id(),
    userId: text('user_id').notNull(),
    product: text('product').notNull(),
    channel: text('channel').notNull(),
    externalId: text('external_id').notNull().unique(),
    amount: integer('amount').notNull(),
    currency: text('currency').notNull(),
    status: text('status').notNull(), // pending / paid / refunded / failed
    createdAt: createdAt(),
  },
  (t) => [index('purchases_user_idx').on(t.userId)],
);

/** 单次购买的报告额度 */
export const credits = pgTable(
  'credits',
  {
    id: id(),
    userId: text('user_id').notNull(),
    kind: text('kind').notNull(), // report / compatibility
    balance: integer('balance').notNull().default(0),
  },
  (t) => [uniqueIndex('credits_user_kind_uq').on(t.userId, t.kind)],
);

/** 付费报告：生成一次后缓存 */
export const reports = pgTable(
  'reports',
  {
    id: id(),
    chartId: text('chart_id')
      .notNull()
      .references(() => charts.id, { onDelete: 'cascade' }),
    locale: text('locale').notNull(),
    content: text('content').notNull(),
    aiUsed: boolean('ai_used').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('reports_chart_locale_uq').on(t.chartId, t.locale)],
);

/** 全球城市库，来源 GeoNames */
export const cities = pgTable(
  'cities',
  {
    id: text('id').primaryKey(),
    nameTh: text('name_th').notNull(),
    nameZhs: text('name_zhs').notNull(),
    nameZht: text('name_zht').notNull(),
    nameEn: text('name_en').notNull(),
    lat: doublePrecision('lat').notNull(),
    lng: doublePrecision('lng').notNull(),
    timeZone: text('time_zone').notNull(),
    country: text('country').notNull(),
  },
  (t) => [index('cities_country_idx').on(t.country)],
);

/** 运势与知识文章 */
export const contentPages = pgTable(
  'content_pages',
  {
    id: id(),
    slug: text('slug').notNull(),
    locale: text('locale').notNull(),
    type: text('type').notNull(), // horoscope / article / lucky-color
    title: text('title').notNull(),
    body: text('body').notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('content_pages_slug_locale_uq').on(t.slug, t.locale)],
);

const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

/**
 * 仅用于外键引用 Better Auth 管理的 "user" 表（文本主键）。
 * 账号表本身由 Better Auth 创建，不通过此 schema 读写。
 */
const authUser = pgTable('user', {
  id: text('id').primaryKey(),
});

/** 用户保存的排盘记录（存盘）：三端共用同一个账号，可在网站和 App 之间同步 */
export const savedReadings = pgTable(
  'saved_readings',
  {
    id: id(),
    userId: text('user_id')
      .notNull()
      .references(() => authUser.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(), // bazi / thai-birthday / tarot / siamsi / phone / compatibility
    title: text('title').notNull(),
    payload: jsonb('payload').notNull(),
    locale: text('locale').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('saved_readings_user_created_idx').on(t.userId, t.createdAt)],
);

/** App 端 Web 登录的待完成请求：state 哈希 + 浏览器绑定哈希 + PKCE challenge + 允许的深链回调地址 */
export const mobileAuthRequests = pgTable(
  'mobile_auth_requests',
  {
    id: id(),
    stateHash: text('state_hash').notNull(),
    browserBindingHash: text('browser_binding_hash').notNull(),
    redirectUri: text('redirect_uri').notNull(),
    codeChallenge: text('code_challenge').notNull(),
    locale: text('locale').notNull(),
    deviceInfo: text('device_info').notNull().default(''),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    approvedByUserId: text('approved_by_user_id').references(() => authUser.id, { onDelete: 'cascade' }),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('mobile_auth_requests_state_uq').on(t.stateHash), index('mobile_auth_requests_expires_idx').on(t.expiresAt)],
);

/** App 端一次性短时授权码：只在用户明确批准后签发，换取独立移动会话后立即作废 */
export const mobileAuthCodes = pgTable(
  'mobile_auth_codes',
  {
    id: id(),
    codeHash: text('code_hash').notNull(),
    stateHash: text('state_hash').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => authUser.id, { onDelete: 'cascade' }),
    deviceInfo: text('device_info').notNull().default(''),
    approvedAt: timestamp('approved_at', { withTimezone: true }).notNull(),
    redirectUri: text('redirect_uri').notNull(),
    codeChallenge: text('code_challenge').notNull(),
    locale: text('locale').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('mobile_auth_codes_code_uq').on(t.codeHash),
    index('mobile_auth_codes_expires_idx').on(t.expiresAt),
    index('mobile_auth_codes_state_idx').on(t.stateHash),
  ],
);

/** App 独立移动会话：只保存 token 哈希，绑定用户、设备、过期与撤销时间；与 Web 会话互不影响 */
export const mobileSessions = pgTable(
  'mobile_sessions',
  {
    id: id(),
    tokenHash: text('token_hash').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => authUser.id, { onDelete: 'cascade' }),
    deviceInfo: text('device_info').notNull().default(''),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('mobile_sessions_token_uq').on(t.tokenHash),
    index('mobile_sessions_user_idx').on(t.userId),
    index('mobile_sessions_expires_idx').on(t.expiresAt),
  ],
);

/**
 * 用户与 Stripe Customer 的映射：三端共用同一个账号，
 * 首次订阅时创建 Customer，之后复用，避免重复客户导致订阅无法合并。
 */
export const billingCustomers = pgTable('billing_customers', {
  userId: text('user_id')
    .primaryKey()
    .references(() => authUser.id, { onDelete: 'cascade' }),
  stripeCustomerId: text('stripe_customer_id').notNull().unique(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/**
 * 共享订阅（Pro 月付 / 年付）：由 Stripe Webhook 写入，后端是唯一真实来源。
 * stripeSubscriptionId 唯一；同一用户可能保留多条历史订阅记录，权益按最新一条判定。
 */
export const subscriptions = pgTable(
  'subscriptions',
  {
    id: id(),
    userId: text('user_id')
      .notNull()
      .references(() => authUser.id, { onDelete: 'cascade' }),
    stripeCustomerId: text('stripe_customer_id'),
    stripeSubscriptionId: text('stripe_subscription_id').notNull(),
    priceId: text('price_id'),
    plan: text('plan').notNull().default('pro'), // free / pro（订阅记录只存 pro）
    interval: text('interval'), // month / year
    status: text('status').notNull(), // active / trialing / past_due / canceled / incomplete ...
    currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }),
    cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
    /** 最近一次已应用 Webhook 事件的水位，用于忽略乱序旧事件 */
    lastEventCreated: timestamp('last_event_created', { withTimezone: true }),
    lastEventId: text('last_event_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('subscriptions_stripe_subscription_uq').on(t.stripeSubscriptionId),
    index('subscriptions_user_idx').on(t.userId),
    index('subscriptions_customer_idx').on(t.stripeCustomerId),
  ],
);

/** Stripe Webhook 事件幂等表：以 event.id 为主键，重复投递只处理一次 */
export const stripeWebhookEvents = pgTable('stripe_webhook_events', {
  eventId: text('event_id').primaryKey(),
  type: text('type').notNull(),
  processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
});
