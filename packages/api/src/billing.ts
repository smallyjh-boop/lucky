/**
 * 三端共享的订阅与支付逻辑（Stripe）：
 * - 配置读取与价格白名单（月付 / 年付 Pro）
 * - 权益判断：只有 active / trialing 且未过期的订阅返回 pro，其余回落 free
 * - Checkout / Billing Portal 请求校验与编排（不含任何会话读取，方便复用与单测）
 * - Webhook 签名验证（HMAC-SHA256，时间容差）与事件状态迁移 / 幂等
 * - 极简 Stripe REST 客户端（fetch，不依赖 stripe SDK，便于 mock 网络）
 *
 * 本模块在服务端和测试使用；App 端只导入类型（import type）。
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { isSupportedLocale, type SupportedLocale } from './readings.ts';

export const BILLING_PLANS = ['free', 'pro'] as const;
export type BillingPlan = (typeof BILLING_PLANS)[number];

export const BILLING_INTERVALS = ['month', 'year'] as const;
export type BillingInterval = (typeof BILLING_INTERVALS)[number];

export type BillingSource = 'web' | 'mobile';

/** 固定 Stripe API 版本，保证 current_period_end 等字段结构稳定 */
export const STRIPE_API_VERSION = '2024-06-20';
export const STRIPE_SIGNATURE_TOLERANCE_SECONDS = 300;

export interface BillingConfig {
  secretKey: string | null;
  webhookSecret: string | null;
  prices: Record<BillingInterval, string | null>;
  siteUrl: string;
}

type EnvLike = Record<string, string | undefined>;

function cleanEnv(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** 规范化站点地址：去掉末尾斜杠；无效时回退到本地地址 */
export function normalizeSiteUrl(value: string | null | undefined, fallback = 'http://localhost:3000'): string {
  const candidate = cleanEnv(value ?? undefined) ?? fallback;
  try {
    const url = new URL(candidate);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return fallback;
    return url.toString().replace(/\/$/, '');
  } catch {
    try {
      return new URL(fallback).toString().replace(/\/$/, '');
    } catch {
      return fallback.replace(/\/$/, '');
    }
  }
}

export function readBillingConfig(env: EnvLike = process.env): BillingConfig {
  return {
    secretKey: cleanEnv(env.STRIPE_SECRET_KEY),
    webhookSecret: cleanEnv(env.STRIPE_WEBHOOK_SECRET),
    prices: {
      month: cleanEnv(env.STRIPE_PRICE_PRO_MONTHLY),
      year: cleanEnv(env.STRIPE_PRICE_PRO_YEARLY),
    },
    siteUrl: normalizeSiteUrl(env.NEXT_PUBLIC_SITE_URL ?? env.APP_URL ?? env.BETTER_AUTH_URL),
  };
}

export function getAvailableIntervals(config: Pick<BillingConfig, 'prices'>): BillingInterval[] {
  return BILLING_INTERVALS.filter((interval) => Boolean(config.prices[interval]));
}

export type BillingConfigurationError = 'missing_secret_key' | 'missing_webhook_secret' | 'missing_price';

export function getBillingConfigurationError(
  config: Pick<BillingConfig, 'secretKey' | 'webhookSecret' | 'prices'>,
): BillingConfigurationError | null {
  if (!config.secretKey) return 'missing_secret_key';
  if (!config.webhookSecret) return 'missing_webhook_secret';
  if (getAvailableIntervals(config).length === 0) return 'missing_price';
  return null;
}

/** 可收单要求完整配置：API Secret Key、Webhook 签名密钥与至少一个 Price ID */
export function isStripeConfigured(config: BillingConfig): boolean {
  return getBillingConfigurationError(config) === null;
}

export function findIntervalForPrice(
  config: Pick<BillingConfig, 'prices'>,
  priceId: string | null | undefined,
): BillingInterval | null {
  if (!priceId) return null;
  for (const interval of BILLING_INTERVALS) {
    if (config.prices[interval] === priceId) return interval;
  }
  return null;
}

export function isBillingInterval(value: unknown): value is BillingInterval {
  return typeof value === 'string' && (BILLING_INTERVALS as readonly string[]).includes(value);
}

/* ------------------------------------------------------------------ */
/* 权益判断                                                            */
/* ------------------------------------------------------------------ */

export type SubscriptionStatus =
  | 'active'
  | 'trialing'
  | 'past_due'
  | 'canceled'
  | 'incomplete'
  | 'incomplete_expired'
  | 'unpaid'
  | 'paused'
  | (string & {});

/** 数据库 / 存储层返回的订阅记录 */
export interface SubscriptionRecord {
  id: string;
  userId: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string;
  priceId: string | null;
  plan: BillingPlan;
  interval: BillingInterval | null;
  status: SubscriptionStatus;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  /** 已应用到该订阅的最新 Webhook 事件水位（用于拒绝乱序旧事件） */
  lastEventCreated: Date | null;
  lastEventId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Webhook 写入订阅记录时的输入（按 stripeSubscriptionId upsert） */
export interface SubscriptionUpsert {
  userId: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string;
  priceId: string | null;
  plan: BillingPlan;
  interval: BillingInterval | null;
  status: SubscriptionStatus;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
}

/** 单条 Webhook 事件的水位标记：按 event.created 与 event.id 递增比较 */
export interface SubscriptionEventMarker {
  eventId: string;
  eventCreated: Date;
}

export interface Entitlement {
  plan: BillingPlan;
  status: string;
  interval: BillingInterval | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  priceId: string | null;
}

export interface BillingStatusResponse extends Entitlement {
  configured: boolean;
  configurationError: BillingConfigurationError | null;
  availableIntervals: BillingInterval[];
}

export function isActiveSubscriptionStatus(status: string): boolean {
  return status === 'active' || status === 'trialing';
}

function timeValue(value: Date | null | undefined): number {
  return value instanceof Date ? value.getTime() : -Infinity;
}

/**
 * 确定性选择用户的代表订阅：
 * - 优先选择当前有效的订阅（active / trialing 且未过期），按到期时间倒序；
 * - 没有有效订阅时，才按最近更新时间展示无效订阅，避免新写入的无效记录掩盖有效订阅；
 * - 同级再按 createdAt / id 倒序，保证结果稳定。
 */
export function choosePrimarySubscription(
  subscriptions: readonly SubscriptionRecord[],
  now: Date = new Date(),
): SubscriptionRecord | null {
  if (subscriptions.length === 0) return null;
  const valid = subscriptions.filter(
    (item) =>
      isActiveSubscriptionStatus(item.status) &&
      item.currentPeriodEnd !== null &&
      item.currentPeriodEnd.getTime() > now.getTime(),
  );
  const pool = valid.length > 0 ? valid : subscriptions;
  const sorted = [...pool].sort((a, b) => {
    if (valid.length > 0) {
      const endDiff = timeValue(b.currentPeriodEnd) - timeValue(a.currentPeriodEnd);
      if (endDiff !== 0) return endDiff;
      const statusRank = (s: SubscriptionRecord) => (s.status === 'active' ? 0 : 1);
      const rankDiff = statusRank(a) - statusRank(b);
      if (rankDiff !== 0) return rankDiff;
    } else {
      const updatedDiff = timeValue(b.updatedAt) - timeValue(a.updatedAt);
      if (updatedDiff !== 0) return updatedDiff;
    }
    const createdDiff = timeValue(b.createdAt) - timeValue(a.createdAt);
    if (createdDiff !== 0) return createdDiff;
    return b.id.localeCompare(a.id);
  });
  return sorted[0] ?? null;
}

/**
 * 权益判断：Pro 生效条件为 status 是 active / trialing 且 currentPeriodEnd 晚于当前时间。
 * 过期、取消到期、欠费或从未订阅都回落免费版（free）。
 */
export function computeEntitlement(subscription: SubscriptionRecord | null, now: Date = new Date()): Entitlement {
  if (!subscription) {
    return {
      plan: 'free',
      status: 'none',
      interval: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      priceId: null,
    };
  }
  const unexpired =
    subscription.currentPeriodEnd !== null && subscription.currentPeriodEnd.getTime() > now.getTime();
  const active = isActiveSubscriptionStatus(subscription.status) && unexpired;
  const status = isActiveSubscriptionStatus(subscription.status) && !unexpired ? 'expired' : subscription.status;
  return {
    plan: active ? 'pro' : 'free',
    status,
    interval: subscription.interval,
    currentPeriodEnd: subscription.currentPeriodEnd ? subscription.currentPeriodEnd.toISOString() : null,
    cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
    priceId: subscription.priceId,
  };
}

export function buildBillingStatus(
  config: BillingConfig,
  subscription: SubscriptionRecord | null,
  now: Date = new Date(),
): BillingStatusResponse {
  return {
    configured: isStripeConfigured(config),
    configurationError: getBillingConfigurationError(config),
    availableIntervals: getAvailableIntervals(config),
    ...computeEntitlement(subscription, now),
  };
}

/* ------------------------------------------------------------------ */
/* 存储接口                                                            */
/* ------------------------------------------------------------------ */

export interface BillingWebhookStore {
  /** 在事务内按 stripeSubscriptionId 获取串行锁（含尚不存在的订阅） */
  lockSubscription(stripeSubscriptionId: string): Promise<void>;
  /** 读取订阅并锁定该行，配合 lockSubscription 保证并发事件顺序应用 */
  findSubscriptionByStripeId(stripeSubscriptionId: string): Promise<SubscriptionRecord | null>;
  /** 查询本地已登记的 Stripe Customer 归属用户；没有记录返回 null */
  findCustomerOwner(stripeCustomerId: string): Promise<string | null>;
  upsertSubscription(input: SubscriptionUpsert, marker: SubscriptionEventMarker): Promise<void>;
  updateSubscriptionStatusByStripeId(
    stripeSubscriptionId: string,
    status: SubscriptionStatus,
    marker: SubscriptionEventMarker,
  ): Promise<boolean>;
}

export interface BillingStore {
  /** 读取用户当前代表订阅：优先返回有效订阅，而不是仅看最后更新时间 */
  getLatestSubscription(userId: string): Promise<SubscriptionRecord | null>;
  getCustomerIdForUser(userId: string): Promise<string | null>;
  saveCustomerId(userId: string, stripeCustomerId: string): Promise<void>;
  /**
   * 在单个事务中登记事件幂等键并执行 apply：
   * - 已处理过的 eventId 返回 duplicate，不再执行 apply；
   * - apply 抛错时回滚幂等键，Stripe 重试仍可重新处理。
   */
  processWebhookEvent(
    eventId: string,
    type: string,
    apply: (store: BillingWebhookStore) => Promise<void>,
  ): Promise<'processed' | 'duplicate'>;
}

/* ------------------------------------------------------------------ */
/* Checkout / Portal 参数校验与 URL                                    */
/* ------------------------------------------------------------------ */

export type CheckoutValidationError =
  | 'invalid_body'
  | 'invalid_interval'
  | 'invalid_price'
  | 'invalid_locale'
  | 'price_not_configured';

export interface CheckoutSelection {
  interval: BillingInterval;
  priceId: string;
  locale: SupportedLocale | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 校验 Checkout 请求体：
 * - interval 必须是 month / year；
 * - 可选 priceId 必须在服务端配置的价格白名单内，且与 interval 对应；
 * - 可选 locale 必须是受支持语言。
 */
export function validateCheckoutInput(
  raw: unknown,
  config: Pick<BillingConfig, 'prices'>,
): { ok: true; value: CheckoutSelection } | { ok: false; error: CheckoutValidationError } {
  if (!isPlainObject(raw)) return { ok: false, error: 'invalid_body' };
  if (!isBillingInterval(raw.interval)) return { ok: false, error: 'invalid_interval' };

  let locale: SupportedLocale | null = null;
  if (raw.locale !== undefined) {
    if (!isSupportedLocale(raw.locale)) return { ok: false, error: 'invalid_locale' };
    locale = raw.locale;
  }

  const configuredPrice = config.prices[raw.interval];
  if (!configuredPrice) return { ok: false, error: 'price_not_configured' };

  if (raw.priceId !== undefined) {
    if (typeof raw.priceId !== 'string' || raw.priceId.trim() !== configuredPrice) {
      return { ok: false, error: 'invalid_price' };
    }
  }

  return { ok: true, value: { interval: raw.interval, priceId: configuredPrice, locale } };
}

export function validatePortalInput(
  raw: unknown,
): { ok: true; value: { locale: SupportedLocale | null } } | { ok: false; error: 'invalid_body' | 'invalid_locale' } {
  if (raw === undefined || raw === null) return { ok: true, value: { locale: null } };
  if (!isPlainObject(raw)) return { ok: false, error: 'invalid_body' };
  if (raw.locale !== undefined) {
    if (!isSupportedLocale(raw.locale)) return { ok: false, error: 'invalid_locale' };
    return { ok: true, value: { locale: raw.locale } };
  }
  return { ok: true, value: { locale: null } };
}

export function resolveRequestLocale(userLocale: string | undefined, bodyLocale: SupportedLocale | null): SupportedLocale {
  if (bodyLocale) return bodyLocale;
  return isSupportedLocale(userLocale) ? userLocale : 'th';
}

export function buildCheckoutUrls(
  config: Pick<BillingConfig, 'siteUrl'>,
  locale: SupportedLocale,
  source: BillingSource,
): { successUrl: string; cancelUrl: string } {
  const base = `${normalizeSiteUrl(config.siteUrl)}/${locale}/subscription`;
  const sourceSuffix = source === 'mobile' ? '&source=mobile' : '';
  return {
    successUrl: `${base}?checkout=success${sourceSuffix}`,
    cancelUrl: `${base}?checkout=cancelled${sourceSuffix}`,
  };
}

export function buildPortalReturnUrl(
  config: Pick<BillingConfig, 'siteUrl'>,
  locale: SupportedLocale,
  source: BillingSource,
): string {
  const base = `${normalizeSiteUrl(config.siteUrl)}/${locale}/subscription`;
  const sourceSuffix = source === 'mobile' ? '&source=mobile' : '';
  return `${base}?portal=return${sourceSuffix}`;
}

/* ------------------------------------------------------------------ */
/* 极简 Stripe REST 客户端（fetch 可注入，便于单测 mock 网络）           */
/* ------------------------------------------------------------------ */

export class StripeApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.name = 'StripeApiError';
    this.status = status;
    this.code = code;
  }
}

export interface StripeClientOptions {
  secretKey: string;
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
  timeoutMs?: number;
}

export interface BillingStripeClient {
  createCustomer(input: { userId: string; email?: string; name?: string }): Promise<{ id: string }>;
  createCheckoutSession(input: {
    customerId: string;
    priceId: string;
    successUrl: string;
    cancelUrl: string;
    userId: string;
    interval: BillingInterval;
    source: BillingSource;
    locale: SupportedLocale;
  }): Promise<{ id: string | null; url: string }>;
  createPortalSession(input: { customerId: string; returnUrl: string }): Promise<{ url: string }>;
}

function extractStripeUrl(data: unknown): string | null {
  if (!isPlainObject(data) || typeof data.url !== 'string') return null;
  try {
    const url = new URL(data.url);
    if (url.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return data.url;
}

export class StripeBillingClient implements BillingStripeClient {
  private readonly secretKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly apiBaseUrl: string;
  private readonly timeoutMs: number;

  constructor(options: StripeClientOptions) {
    if (!options.secretKey) throw new StripeApiError(500, 'missing_secret_key');
    this.secretKey = options.secretKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://api.stripe.com').replace(/\/$/, '');
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  private async post(path: string, params: URLSearchParams, idempotencyKey?: string): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${this.secretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'Stripe-Version': STRIPE_API_VERSION,
      };
      if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

      let response: Response;
      try {
        response = await this.fetchImpl(`${this.apiBaseUrl}${path}`, {
          method: 'POST',
          headers,
          body: params.toString(),
          signal: controller.signal,
        });
      } catch {
        throw new StripeApiError(502, 'network_error');
      }

      if (!response.ok) {
        let code = 'stripe_error';
        try {
          const data = (await response.json()) as unknown;
          const error = isPlainObject(data) && isPlainObject(data.error) ? data.error : null;
          if (error && typeof error.code === 'string' && error.code.length > 0) code = error.code;
        } catch {
          // 错误响应体不是 JSON 时使用通用错误码
        }
        throw new StripeApiError(response.status, code);
      }

      try {
        return (await response.json()) as unknown;
      } catch {
        throw new StripeApiError(502, 'invalid_response');
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async createCustomer(input: { userId: string; email?: string; name?: string }): Promise<{ id: string }> {
    const params = new URLSearchParams();
    params.set('metadata[userId]', input.userId);
    if (input.email) params.set('email', input.email);
    if (input.name) params.set('name', input.name);
    const data = await this.post('/v1/customers', params, `lucky-customer-${input.userId}`);
    const id = isPlainObject(data) && typeof data.id === 'string' && data.id.length > 0 ? data.id : null;
    if (!id) throw new StripeApiError(502, 'invalid_response');
    return { id };
  }

  async createCheckoutSession(input: {
    customerId: string;
    priceId: string;
    successUrl: string;
    cancelUrl: string;
    userId: string;
    interval: BillingInterval;
    source: BillingSource;
    locale: SupportedLocale;
  }): Promise<{ id: string | null; url: string }> {
    const params = new URLSearchParams();
    params.set('mode', 'subscription');
    params.set('customer', input.customerId);
    params.set('client_reference_id', input.userId);
    params.set('line_items[0][price]', input.priceId);
    params.set('line_items[0][quantity]', '1');
    params.set('success_url', input.successUrl);
    params.set('cancel_url', input.cancelUrl);
    params.set('metadata[userId]', input.userId);
    params.set('metadata[interval]', input.interval);
    params.set('metadata[priceId]', input.priceId);
    params.set('metadata[source]', input.source);
    params.set('metadata[locale]', input.locale);
    params.set('subscription_data[metadata][userId]', input.userId);
    params.set('subscription_data[metadata][interval]', input.interval);
    params.set('subscription_data[metadata][priceId]', input.priceId);

    const data = await this.post('/v1/checkout/sessions', params);
    const url = extractStripeUrl(data);
    if (!url) throw new StripeApiError(502, 'invalid_response');
    const id = isPlainObject(data) && typeof data.id === 'string' ? data.id : null;
    return { id, url };
  }

  async createPortalSession(input: { customerId: string; returnUrl: string }): Promise<{ url: string }> {
    const params = new URLSearchParams();
    params.set('customer', input.customerId);
    params.set('return_url', input.returnUrl);
    const data = await this.post('/v1/billing_portal/sessions', params);
    const url = extractStripeUrl(data);
    if (!url) throw new StripeApiError(502, 'invalid_response');
    return { url };
  }
}

/* ------------------------------------------------------------------ */
/* Checkout / Portal 服务编排（鉴权与同源校验由路由层完成）              */
/* ------------------------------------------------------------------ */

export type BillingServiceResult<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

export interface BillingServiceUser {
  id: string;
  email?: string;
  name?: string;
  locale?: string;
}

function billingConfigFailure(config: BillingConfig): BillingServiceResult<never> | null {
  if (!isStripeConfigured(config)) return { ok: false, status: 503, error: 'billing_not_configured' };
  return null;
}

export async function createBillingCheckout(input: {
  user: BillingServiceUser;
  source: BillingSource;
  rawBody: unknown;
  config: BillingConfig;
  store: Pick<BillingStore, 'getLatestSubscription' | 'getCustomerIdForUser' | 'saveCustomerId'>;
  client: Pick<BillingStripeClient, 'createCustomer' | 'createCheckoutSession'>;
  now?: Date;
}): Promise<BillingServiceResult<{ url: string }>> {
  const { config } = input;
  const configFailure = billingConfigFailure(config);
  if (configFailure) return configFailure;

  const parsed = validateCheckoutInput(input.rawBody, config);
  if (!parsed.ok) {
    if (parsed.error === 'price_not_configured') return { ok: false, status: 503, error: 'price_not_configured' };
    return { ok: false, status: 400, error: parsed.error };
  }

  const locale = resolveRequestLocale(input.user.locale, parsed.value.locale);
  try {
    // 已有有效 Pro 订阅时拒绝再次创建 Checkout，避免重复扣费；变更方案请走 Customer Portal
    const current = await input.store.getLatestSubscription(input.user.id);
    if (computeEntitlement(current, input.now).plan === 'pro') {
      return { ok: false, status: 409, error: 'already_subscribed' };
    }

    let customerId = await input.store.getCustomerIdForUser(input.user.id);
    if (!customerId) {
      const created = await input.client.createCustomer({
        userId: input.user.id,
        email: input.user.email,
        name: input.user.name,
      });
      customerId = created.id;
      await input.store.saveCustomerId(input.user.id, customerId);
    }
    const urls = buildCheckoutUrls(config, locale, input.source);
    const session = await input.client.createCheckoutSession({
      customerId,
      priceId: parsed.value.priceId,
      successUrl: urls.successUrl,
      cancelUrl: urls.cancelUrl,
      userId: input.user.id,
      interval: parsed.value.interval,
      source: input.source,
      locale,
    });
    return { ok: true, value: { url: session.url } };
  } catch {
    return { ok: false, status: 502, error: 'checkout_failed' };
  }
}

export async function createBillingPortal(input: {
  user: BillingServiceUser;
  source: BillingSource;
  rawBody: unknown;
  config: BillingConfig;
  store: Pick<BillingStore, 'getCustomerIdForUser'>;
  client: Pick<BillingStripeClient, 'createPortalSession'>;
}): Promise<BillingServiceResult<{ url: string }>> {
  const { config } = input;
  const configFailure = billingConfigFailure(config);
  if (configFailure) return configFailure;

  const parsed = validatePortalInput(input.rawBody);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
  const locale = resolveRequestLocale(input.user.locale, parsed.value.locale);

  try {
    const customerId = await input.store.getCustomerIdForUser(input.user.id);
    if (!customerId) return { ok: false, status: 400, error: 'no_billing_account' };
    const session = await input.client.createPortalSession({
      customerId,
      returnUrl: buildPortalReturnUrl(config, locale, input.source),
    });
    return { ok: true, value: { url: session.url } };
  } catch {
    return { ok: false, status: 502, error: 'portal_failed' };
  }
}

/* ------------------------------------------------------------------ */
/* Webhook 签名验证                                                    */
/* ------------------------------------------------------------------ */

export interface ParsedStripeSignature {
  timestamp: number;
  signatures: string[];
}

export function parseStripeSignatureHeader(header: string | null | undefined): ParsedStripeSignature | null {
  if (!header) return null;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key === 't') {
      if (!/^\d+$/.test(value)) return null;
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed)) return null;
      timestamp = parsed;
    } else if (key === 'v1') {
      if (!/^[0-9a-f]{64}$/i.test(value)) continue;
      signatures.push(value.toLowerCase());
    }
  }
  if (timestamp === null || signatures.length === 0) return null;
  return { timestamp, signatures };
}

export function computeStripeSignature(payload: string, timestamp: number, secret: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${payload}`, 'utf8').digest('hex');
}

/** 校验 Stripe-Signature 头：签名匹配且时间戳在容差内（默认 5 分钟） */
export function verifyStripeSignature(
  payload: string,
  header: string | null | undefined,
  secret: string | null | undefined,
  options: { toleranceSeconds?: number; now?: number } = {},
): boolean {
  if (!secret || typeof payload !== 'string') return false;
  const parsed = parseStripeSignatureHeader(header);
  if (!parsed) return false;
  const tolerance = options.toleranceSeconds ?? STRIPE_SIGNATURE_TOLERANCE_SECONDS;
  const nowSeconds = options.now ?? Math.floor(Date.now() / 1000);
  if (!Number.isFinite(nowSeconds)) return false;
  if (Math.abs(nowSeconds - parsed.timestamp) > tolerance) return false;

  const expected = Buffer.from(computeStripeSignature(payload, parsed.timestamp, secret), 'utf8');
  return parsed.signatures.some((signature) => {
    const provided = Buffer.from(signature, 'utf8');
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  });
}

/* ------------------------------------------------------------------ */
/* Webhook 事件解析与状态迁移                                          */
/* ------------------------------------------------------------------ */

export interface StripeEventLike {
  id: string;
  type: string;
  /** Stripe event.created（Unix 秒），用于同一订阅事件的水位排序 */
  created: number;
  data: { object: Record<string, unknown> };
}

export function isStripeEventLike(value: unknown): value is StripeEventLike {
  if (!isPlainObject(value)) return false;
  if (typeof value.id !== 'string' || value.id.length === 0 || value.id.length > 255) return false;
  if (typeof value.type !== 'string' || value.type.length === 0 || value.type.length > 120) return false;
  if (typeof value.created !== 'number' || !Number.isSafeInteger(value.created) || value.created <= 0) return false;
  if (!isPlainObject(value.data)) return false;
  return isPlainObject(value.data.object);
}

function idFrom(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value;
  if (isPlainObject(value) && typeof value.id === 'string' && value.id.length > 0) return value.id;
  return null;
}

function dateFromUnixSeconds(value: unknown): Date | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? null : date;
}

function metadataUserId(object: Record<string, unknown>): string | null {
  const metadata = isPlainObject(object.metadata) ? object.metadata : null;
  if (!metadata) return null;
  return typeof metadata.userId === 'string' && metadata.userId.length > 0 ? metadata.userId : null;
}

export interface ParsedStripeSubscription {
  stripeSubscriptionId: string;
  stripeCustomerId: string | null;
  userId: string | null;
  priceId: string | null;
  interval: BillingInterval | null;
  status: string;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
}

export function parseStripeSubscription(object: Record<string, unknown>): ParsedStripeSubscription | null {
  const stripeSubscriptionId = idFrom(object.id);
  if (!stripeSubscriptionId) return null;
  const status = typeof object.status === 'string' && object.status.length > 0 ? object.status : 'incomplete';

  const items = isPlainObject(object.items) && Array.isArray(object.items.data) ? object.items.data : [];
  const firstItem = items.length > 0 && isPlainObject(items[0]) ? items[0] : null;
  const price = firstItem && isPlainObject(firstItem.price) ? firstItem.price : null;
  const priceId = price && typeof price.id === 'string' && price.id.length > 0 ? price.id : null;
  const recurring = price && isPlainObject(price.recurring) ? price.recurring : null;
  const plan = isPlainObject(object.plan) ? object.plan : null;
  const intervalCandidate =
    (recurring && typeof recurring.interval === 'string' ? recurring.interval : null) ??
    (plan && typeof plan.interval === 'string' ? plan.interval : null);
  const interval = isBillingInterval(intervalCandidate) ? intervalCandidate : null;

  const currentPeriodEnd =
    dateFromUnixSeconds(object.current_period_end) ??
    (firstItem ? dateFromUnixSeconds(firstItem.current_period_end) : null);

  return {
    stripeSubscriptionId,
    stripeCustomerId: idFrom(object.customer),
    userId: metadataUserId(object),
    priceId,
    interval,
    status,
    currentPeriodEnd,
    cancelAtPeriodEnd: object.cancel_at_period_end === true,
  };
}

function eventMarker(event: StripeEventLike): SubscriptionEventMarker {
  return { eventId: event.id, eventCreated: new Date(event.created * 1000) };
}

/** 判断事件是否比已应用水位更新：先比较 event.created，再以 event.id 字典序打破同秒平局 */
export function isNewerSubscriptionEvent(
  existing: Pick<SubscriptionRecord, 'lastEventCreated' | 'lastEventId'> | null,
  marker: SubscriptionEventMarker,
): boolean {
  if (!existing) return true;
  if (!existing.lastEventCreated || !existing.lastEventId) return true;
  const diff = marker.eventCreated.getTime() - existing.lastEventCreated.getTime();
  if (diff !== 0) return diff > 0;
  return marker.eventId > existing.lastEventId;
}

function invoicePeriodEnd(object: Record<string, unknown>): Date | null {
  const direct = dateFromUnixSeconds(object.period_end);
  if (direct) return direct;
  const lines = isPlainObject(object.lines) && Array.isArray(object.lines.data) ? object.lines.data : [];
  for (const line of lines) {
    if (!isPlainObject(line) || !isPlainObject(line.period)) continue;
    const end = dateFromUnixSeconds(line.period.end);
    if (end) return end;
  }
  return null;
}

async function applyStripeEvent(
  store: BillingWebhookStore,
  event: StripeEventLike,
  config: Pick<BillingConfig, 'prices'>,
): Promise<void> {
  const object = event.data.object;
  const marker = eventMarker(event);

  switch (event.type) {
    case 'checkout.session.completed': {
      if (typeof object.mode === 'string' && object.mode !== 'subscription') return;
      const metadata = isPlainObject(object.metadata) ? object.metadata : null;
      const claimedUserId =
        metadataUserId(object) ??
        (typeof object.client_reference_id === 'string' && object.client_reference_id.length > 0
          ? object.client_reference_id
          : null);
      const customerId = idFrom(object.customer);
      const subscriptionId = idFrom(object.subscription);
      if (!claimedUserId || !customerId || !subscriptionId) return;

      await store.lockSubscription(subscriptionId);
      const existing = await store.findSubscriptionByStripeId(subscriptionId);
      // 已有订阅记录（可能已被更新的 subscription 事件写入）时绝不回退状态，也不推进水位，
      // 避免 checkout.session.completed 较晚到达时阻塞更早生成的 subscription.created。
      if (existing) return;

      // Webhook 不新建 Customer 绑定：必须与本地 Checkout 创建时登记的归属一致
      const owner = await store.findCustomerOwner(customerId);
      if (!owner || owner !== claimedUserId) return;

      const metaPriceId =
        metadata && typeof metadata.priceId === 'string' && metadata.priceId.length > 0 ? metadata.priceId : null;
      const interval = findIntervalForPrice(config, metaPriceId);
      if (!metaPriceId || !interval) return;

      // Checkout 完成只创建 incomplete 占位记录（不授予 Pro）；真实权益等 subscription.created/updated 写入。
      // 占位记录使用空水位，保证随后到达（created 可能更早、或同秒）的订阅事件仍能应用。
      await store.upsertSubscription(
        {
          userId: owner,
          stripeCustomerId: customerId,
          stripeSubscriptionId: subscriptionId,
          priceId: metaPriceId,
          plan: 'pro',
          interval,
          status: 'incomplete',
          currentPeriodEnd: null,
          cancelAtPeriodEnd: false,
        },
        { eventId: '', eventCreated: new Date(0) },
      );
      return;
    }

    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      const parsed = parseStripeSubscription(object);
      if (!parsed) return;

      await store.lockSubscription(parsed.stripeSubscriptionId);
      const existing = await store.findSubscriptionByStripeId(parsed.stripeSubscriptionId);
      if (!isNewerSubscriptionEvent(existing, marker)) return;

      if (!parsed.stripeCustomerId) return;
      const owner = await store.findCustomerOwner(parsed.stripeCustomerId);
      if (!owner) return;
      const claimedUserId = parsed.userId ?? existing?.userId ?? null;
      if (!claimedUserId || claimedUserId !== owner) return;
      if (existing && existing.userId !== owner) return;
      if (existing?.stripeCustomerId && existing.stripeCustomerId !== parsed.stripeCustomerId) return;

      // 订阅事件只接受服务端白名单 Price ID，防止同 Stripe 账号下其它来源的事件授予 Pro
      const interval = findIntervalForPrice(config, parsed.priceId);
      if (!parsed.priceId || !interval) return;
      const priceId = parsed.priceId;

      const deleted = event.type === 'customer.subscription.deleted';
      await store.upsertSubscription(
        {
          userId: owner,
          stripeCustomerId: parsed.stripeCustomerId,
          stripeSubscriptionId: parsed.stripeSubscriptionId,
          priceId,
          plan: 'pro',
          interval,
          status: deleted ? 'canceled' : parsed.status,
          currentPeriodEnd: parsed.currentPeriodEnd ?? existing?.currentPeriodEnd ?? null,
          cancelAtPeriodEnd: deleted ? false : parsed.cancelAtPeriodEnd,
        },
        marker,
      );
      return;
    }

    case 'invoice.payment_failed': {
      const subscriptionId = idFrom(object.subscription);
      if (!subscriptionId) return;

      await store.lockSubscription(subscriptionId);
      const existing = await store.findSubscriptionByStripeId(subscriptionId);
      if (!existing || !isNewerSubscriptionEvent(existing, marker)) return;

      const customerId = idFrom(object.customer);
      if (!customerId) return;
      const owner = await store.findCustomerOwner(customerId);
      if (!owner || owner !== existing.userId) return;
      if (existing.stripeCustomerId && existing.stripeCustomerId !== customerId) return;

      // 只把仍有效的订阅标记为 past_due；已取消/已恢复（更新水位或更新周期）的订阅不被旧失败事件覆盖
      if (!isActiveSubscriptionStatus(existing.status)) return;
      const failedPeriodEnd = invoicePeriodEnd(object);
      if (
        failedPeriodEnd &&
        existing.currentPeriodEnd &&
        failedPeriodEnd.getTime() < existing.currentPeriodEnd.getTime()
      ) {
        return;
      }
      await store.updateSubscriptionStatusByStripeId(subscriptionId, 'past_due', marker);
      return;
    }

    default:
      // 其它事件无需更新订阅，但仍记为已处理，保证重复投递幂等。
      return;
  }
}

/** 处理 Stripe Webhook 事件：按 event.id 幂等，按订阅水位忽略乱序旧事件，返回 processed 或 duplicate */
export async function handleStripeWebhookEvent(
  store: BillingStore,
  event: StripeEventLike,
  config: Pick<BillingConfig, 'prices'>,
): Promise<'processed' | 'duplicate'> {
  return store.processWebhookEvent(event.id, event.type, (tx) => applyStripeEvent(tx, event, config));
}
