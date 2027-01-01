import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildBillingStatus,
  buildCheckoutUrls,
  buildPortalReturnUrl,
  choosePrimarySubscription,
  computeEntitlement,
  createBillingCheckout,
  createBillingPortal,
  findIntervalForPrice,
  getBillingConfigurationError,
  handleStripeWebhookEvent,
  isNewerSubscriptionEvent,
  isStripeConfigured,
  isStripeEventLike,
  parseStripeSignatureHeader,
  readBillingConfig,
  StripeApiError,
  StripeBillingClient,
  validateCheckoutInput,
  validatePortalInput,
  verifyStripeSignature,
  type BillingConfig,
  type BillingStore,
  type BillingWebhookStore,
  type StripeEventLike,
  type SubscriptionEventMarker,
  type SubscriptionRecord,
  type SubscriptionUpsert,
} from '../src/billing.ts';

const NOW = new Date('2026-06-01T00:00:00.000Z');
const FUTURE = new Date('2026-07-01T00:00:00.000Z');
const PAST = new Date('2026-05-01T00:00:00.000Z');

function subscription(overrides: Partial<SubscriptionRecord> = {}): SubscriptionRecord {
  return {
    id: 'row-1',
    userId: 'user-1',
    stripeCustomerId: 'cus_1',
    stripeSubscriptionId: 'sub_1',
    priceId: 'price_month',
    plan: 'pro',
    interval: 'month',
    status: 'active',
    currentPeriodEnd: FUTURE,
    cancelAtPeriodEnd: false,
    lastEventCreated: null,
    lastEventId: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function fullConfig(overrides: Partial<BillingConfig> = {}): BillingConfig {
  return {
    secretKey: 'sk_test_123',
    webhookSecret: 'whsec_test_123',
    prices: { month: 'price_month', year: 'price_year' },
    siteUrl: 'https://lucky.example',
    ...overrides,
  };
}

let eventClock = 1_800_000_000;

function event(
  id: string,
  type: string,
  object: Record<string, unknown>,
  created: number = ++eventClock,
): StripeEventLike {
  return { id, type, created, data: { object } };
}

function stripeSubscriptionObject(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'sub_1',
    customer: 'cus_1',
    status: 'active',
    current_period_end: Math.floor(FUTURE.getTime() / 1000),
    cancel_at_period_end: false,
    metadata: { userId: 'user-1', interval: 'month', priceId: 'price_month' },
    items: { data: [{ price: { id: 'price_month', recurring: { interval: 'month' } } }] },
    ...overrides,
  };
}

class MemoryBillingStore implements BillingStore {
  readonly subscriptions = new Map<string, SubscriptionRecord>();
  readonly customers = new Map<string, string>();
  readonly events = new Set<string>();
  private seq = 0;
  private queue: Promise<unknown> = Promise.resolve();

  private webhookStore(): BillingWebhookStore {
    return {
      // 与数据库实现一致：事务由 processWebhookEvent 串行化，相当于事务级 advisory lock + 行锁
      lockSubscription: async () => {},
      findSubscriptionByStripeId: async (id) => {
        const row = this.subscriptions.get(id);
        return row ? { ...row } : null;
      },
      findCustomerOwner: async (customerId) => {
        for (const [userId, storedCustomerId] of this.customers) {
          if (storedCustomerId === customerId) return userId;
        }
        return null;
      },
      upsertSubscription: async (input, marker) => {
        this.upsert(input, marker);
      },
      updateSubscriptionStatusByStripeId: async (id, status, marker) => {
        const row = this.subscriptions.get(id);
        if (!row || !isNewerSubscriptionEvent(row, marker)) return false;
        this.seq += 1;
        const stamp = new Date(NOW.getTime() + this.seq * 1000);
        this.subscriptions.set(id, {
          ...row,
          status,
          lastEventCreated: marker.eventCreated,
          lastEventId: marker.eventId,
          updatedAt: stamp,
        });
        return true;
      },
    };
  }

  private upsert(input: SubscriptionUpsert, marker: SubscriptionEventMarker): void {
    const existing = this.subscriptions.get(input.stripeSubscriptionId);
    if (existing && !isNewerSubscriptionEvent(existing, marker)) return;
    this.seq += 1;
    const stamp = new Date(NOW.getTime() + this.seq * 1000);
    this.subscriptions.set(input.stripeSubscriptionId, {
      id: existing?.id ?? `row-${this.seq}`,
      createdAt: existing?.createdAt ?? stamp,
      updatedAt: stamp,
      lastEventCreated: marker.eventCreated,
      lastEventId: marker.eventId,
      ...input,
    });
  }

  async getLatestSubscription(userId: string): Promise<SubscriptionRecord | null> {
    const rows = [...this.subscriptions.values()].filter((row) => row.userId === userId);
    return choosePrimarySubscription(rows, NOW);
  }

  async getCustomerIdForUser(userId: string): Promise<string | null> {
    return this.customers.get(userId) ?? null;
  }

  async saveCustomerId(userId: string, stripeCustomerId: string): Promise<void> {
    this.customers.set(userId, stripeCustomerId);
  }

  async processWebhookEvent(
    eventId: string,
    type: string,
    apply: (store: BillingWebhookStore) => Promise<void>,
  ): Promise<'processed' | 'duplicate'> {
    const run = async (): Promise<'processed' | 'duplicate'> => {
      if (this.events.has(eventId)) return 'duplicate';
      const subscriptionSnapshot = new Map(
        [...this.subscriptions.entries()].map(([key, value]) => [key, { ...value }]),
      );
      const customerSnapshot = new Map(this.customers);
      const seqSnapshot = this.seq;
      try {
        await apply(this.webhookStore());
        this.events.add(eventId);
        return 'processed';
      } catch (error) {
        this.subscriptions.clear();
        for (const [key, value] of subscriptionSnapshot) this.subscriptions.set(key, value);
        this.customers.clear();
        for (const [key, value] of customerSnapshot) this.customers.set(key, value);
        this.seq = seqSnapshot;
        throw error;
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/* ---------------- 权益判断 ---------------- */

test('权益判断：未订阅为 free；active/trialing 且未过期才为 pro', () => {
  assert.equal(computeEntitlement(null, NOW).plan, 'free');
  assert.equal(computeEntitlement(null, NOW).status, 'none');

  assert.equal(computeEntitlement(subscription(), NOW).plan, 'pro');
  assert.equal(computeEntitlement(subscription({ status: 'trialing' }), NOW).plan, 'pro');

  const expired = computeEntitlement(subscription({ currentPeriodEnd: PAST }), NOW);
  assert.equal(expired.plan, 'free');
  assert.equal(expired.status, 'expired');

  assert.equal(computeEntitlement(subscription({ currentPeriodEnd: null }), NOW).plan, 'free');
  for (const status of ['past_due', 'canceled', 'incomplete', 'unpaid', 'paused', 'incomplete_expired']) {
    assert.equal(computeEntitlement(subscription({ status }), NOW).plan, 'free', status);
  }
});

test('权益判断：已设置到期取消但尚未到期仍保留 pro；过期的状态回落 free', () => {
  const canceling = computeEntitlement(subscription({ cancelAtPeriodEnd: true }), NOW);
  assert.equal(canceling.plan, 'pro');
  assert.equal(canceling.cancelAtPeriodEnd, true);

  const expired = computeEntitlement(subscription({ cancelAtPeriodEnd: true, currentPeriodEnd: PAST }), NOW);
  assert.equal(expired.plan, 'free');
});

test('未配置 Stripe 时：configured=false、configurationError 给出原因且状态查询不崩溃', () => {
  const config = readBillingConfig({});
  assert.equal(isStripeConfigured(config), false);
  assert.equal(getBillingConfigurationError(config), 'missing_secret_key');
  const status = buildBillingStatus(config, null, NOW);
  assert.equal(status.configured, false);
  assert.equal(status.configurationError, 'missing_secret_key');
  assert.equal(status.plan, 'free');
  assert.deepEqual(status.availableIntervals, []);

  const missingWebhook = fullConfig({ webhookSecret: null });
  assert.equal(isStripeConfigured(missingWebhook), false);
  assert.equal(getBillingConfigurationError(missingWebhook), 'missing_webhook_secret');
  const webhookStatus = buildBillingStatus(missingWebhook, null, NOW);
  assert.equal(webhookStatus.configured, false);
  assert.equal(webhookStatus.configurationError, 'missing_webhook_secret');

  const missingPrice = fullConfig({ prices: { month: null, year: null } });
  assert.equal(isStripeConfigured(missingPrice), false);
  assert.equal(getBillingConfigurationError(missingPrice), 'missing_price');
  assert.equal(buildBillingStatus(missingPrice, null, NOW).configurationError, 'missing_price');

  const ready = buildBillingStatus(fullConfig(), subscription(), NOW);
  assert.equal(ready.configured, true);
  assert.equal(ready.configurationError, null);
  assert.equal(ready.plan, 'pro');
  assert.deepEqual(ready.availableIntervals, ['month', 'year']);
});

test('订阅选择：优先有效订阅（到期时间倒序、active 优先），无有效订阅才按更新时间展示', () => {
  const validAnnual = subscription({
    id: 'row-annual',
    stripeSubscriptionId: 'sub_annual',
    interval: 'year',
    currentPeriodEnd: new Date('2026-12-31T00:00:00.000Z'),
    updatedAt: new Date('2026-05-01T00:00:00.000Z'),
  });
  const validMonthly = subscription({
    id: 'row-monthly',
    stripeSubscriptionId: 'sub_monthly',
    currentPeriodEnd: FUTURE,
    updatedAt: new Date('2026-05-20T00:00:00.000Z'),
  });
  const newerInvalid = subscription({
    id: 'row-canceled',
    stripeSubscriptionId: 'sub_canceled',
    status: 'canceled',
    updatedAt: new Date('2026-05-30T00:00:00.000Z'),
  });
  const expired = subscription({
    id: 'row-expired',
    stripeSubscriptionId: 'sub_expired',
    currentPeriodEnd: PAST,
    updatedAt: new Date('2026-05-10T00:00:00.000Z'),
  });

  // 新写入的无效记录（更新时间更晚）不能掩盖仍有效的订阅
  assert.equal(choosePrimarySubscription([newerInvalid, expired, validMonthly, validAnnual], NOW)?.id, 'row-annual');
  assert.equal(choosePrimarySubscription([expired, validMonthly], NOW)?.id, 'row-monthly');

  // 到期时间相同时 active 优先于 trialing
  const sameEndActive = subscription({ id: 'row-a', status: 'active' });
  const sameEndTrialing = subscription({ id: 'row-b', status: 'trialing' });
  assert.equal(choosePrimarySubscription([sameEndTrialing, sameEndActive], NOW)?.id, 'row-a');

  // 没有有效订阅时回退到最近更新的无效记录
  assert.equal(choosePrimarySubscription([newerInvalid, expired], NOW)?.id, 'row-canceled');
  assert.equal(choosePrimarySubscription([], NOW), null);
});

test('Webhook 事件解析：created 必填且为合法 Unix 秒；水位按 (created, id) 递增判断', () => {
  assert.equal(isStripeEventLike({ id: 'evt_1', type: 'ping', data: { object: {} } }), false);
  assert.equal(isStripeEventLike({ id: 'evt_1', type: 'ping', created: 0, data: { object: {} } }), false);
  assert.equal(isStripeEventLike({ id: 'evt_1', type: 'ping', created: 1.5, data: { object: {} } }), false);
  assert.equal(isStripeEventLike({ id: 'evt_1', type: 'ping', created: 100, data: { object: {} } }), true);

  const existing = { lastEventCreated: new Date(200 * 1000), lastEventId: 'evt_b' };
  assert.equal(isNewerSubscriptionEvent(existing, { eventId: 'evt_z', eventCreated: new Date(200 * 1000) }), true);
  assert.equal(isNewerSubscriptionEvent(existing, { eventId: 'evt_a', eventCreated: new Date(200 * 1000) }), false);
  assert.equal(isNewerSubscriptionEvent(existing, { eventId: 'evt_z', eventCreated: new Date(199 * 1000) }), false);
  assert.equal(isNewerSubscriptionEvent(existing, { eventId: 'evt_a', eventCreated: new Date(201 * 1000) }), true);
  assert.equal(isNewerSubscriptionEvent(null, { eventId: 'evt_a', eventCreated: new Date(1 * 1000) }), true);
  assert.equal(
    isNewerSubscriptionEvent({ lastEventCreated: null, lastEventId: null }, {
      eventId: 'evt_a',
      eventCreated: new Date(1 * 1000),
    }),
    true,
  );
});

/* ---------------- 配置与参数校验 ---------------- */

test('配置读取：价格白名单、站点地址规范化与 APP_URL 别名', () => {
  const config = readBillingConfig({
    STRIPE_SECRET_KEY: ' sk_test_1 ',
    STRIPE_WEBHOOK_SECRET: 'whsec_1',
    STRIPE_PRICE_PRO_MONTHLY: 'price_m',
    NEXT_PUBLIC_SITE_URL: 'https://lucky.example/',
  });
  assert.equal(config.secretKey, 'sk_test_1');
  assert.equal(config.prices.month, 'price_m');
  assert.equal(config.prices.year, null);
  assert.equal(config.siteUrl, 'https://lucky.example');
  assert.equal(isStripeConfigured(config), true);

  assert.equal(readBillingConfig({ STRIPE_SECRET_KEY: 'sk', APP_URL: 'https://app.example/' }).siteUrl, 'https://app.example');
  assert.equal(findIntervalForPrice(config, 'price_m'), 'month');
  assert.equal(findIntervalForPrice(config, 'price_other'), null);
  assert.equal(findIntervalForPrice(config, null), null);

  const noWebhook = readBillingConfig({ STRIPE_SECRET_KEY: 'sk', STRIPE_PRICE_PRO_MONTHLY: 'price_m' });
  assert.equal(isStripeConfigured(noWebhook), false);
  assert.equal(getBillingConfigurationError(noWebhook), 'missing_webhook_secret');
  const noPrices = readBillingConfig({ STRIPE_SECRET_KEY: 'sk', STRIPE_WEBHOOK_SECRET: 'whsec' });
  assert.equal(isStripeConfigured(noPrices), false);
  assert.equal(getBillingConfigurationError(noPrices), 'missing_price');
});

test('Checkout 参数校验：interval/price 白名单、locale 与价格未配置', () => {
  const config = fullConfig();
  const ok = validateCheckoutInput({ interval: 'month' }, config);
  assert.deepEqual(ok, { ok: true, value: { interval: 'month', priceId: 'price_month', locale: null } });

  const okWithPrice = validateCheckoutInput({ interval: 'year', priceId: 'price_year', locale: 'th' }, config);
  assert.deepEqual(okWithPrice, { ok: true, value: { interval: 'year', priceId: 'price_year', locale: 'th' } });

  assert.deepEqual(validateCheckoutInput(null, config), { ok: false, error: 'invalid_body' });
  assert.deepEqual(validateCheckoutInput([], config), { ok: false, error: 'invalid_body' });
  assert.deepEqual(validateCheckoutInput({ interval: 'week' }, config), { ok: false, error: 'invalid_interval' });
  assert.deepEqual(validateCheckoutInput({ interval: 'month', priceId: 'price_other' }, config), {
    ok: false,
    error: 'invalid_price',
  });
  assert.deepEqual(validateCheckoutInput({ interval: 'month', priceId: 'price_year' }, config), {
    ok: false,
    error: 'invalid_price',
  });
  assert.deepEqual(validateCheckoutInput({ interval: 'month', locale: 'fr' }, config), {
    ok: false,
    error: 'invalid_locale',
  });
  const partial = fullConfig({ prices: { month: 'price_month', year: null } });
  assert.deepEqual(validateCheckoutInput({ interval: 'year' }, partial), { ok: false, error: 'price_not_configured' });
});

test('Portal 参数校验与 Checkout/Portal 回调地址按来源区分', () => {
  assert.deepEqual(validatePortalInput(undefined), { ok: true, value: { locale: null } });
  assert.deepEqual(validatePortalInput({ locale: 'en' }), { ok: true, value: { locale: 'en' } });
  assert.deepEqual(validatePortalInput({ locale: 'xx' }), { ok: false, error: 'invalid_locale' });
  assert.deepEqual(validatePortalInput('str'), { ok: false, error: 'invalid_body' });

  const config = fullConfig();
  assert.deepEqual(buildCheckoutUrls(config, 'th', 'web'), {
    successUrl: 'https://lucky.example/th/subscription?checkout=success',
    cancelUrl: 'https://lucky.example/th/subscription?checkout=cancelled',
  });
  assert.deepEqual(buildCheckoutUrls(config, 'en', 'mobile'), {
    successUrl: 'https://lucky.example/en/subscription?checkout=success&source=mobile',
    cancelUrl: 'https://lucky.example/en/subscription?checkout=cancelled&source=mobile',
  });
  assert.equal(
    buildPortalReturnUrl(config, 'zh-hans', 'mobile'),
    'https://lucky.example/zh-hans/subscription?portal=return&source=mobile',
  );
});

/* ---------------- Webhook 签名 ---------------- */

test('Webhook 签名校验：合法签名通过，篡改/错误密钥/过期/缺头一律拒绝', async () => {
  const { createHmac } = await import('node:crypto');
  const payload = JSON.stringify({ id: 'evt_1', type: 'customer.subscription.updated' });
  const secret = 'whsec_test_secret';
  const now = 1_800_000_000;
  const sign = (ts: number, key = secret) =>
    createHmac('sha256', key).update(`${ts}.${payload}`, 'utf8').digest('hex');

  const header = `t=${now},v1=${sign(now)}`;
  assert.equal(verifyStripeSignature(payload, header, secret, { now }), true);
  // 多个 v1 签名时只要有一个匹配即可（支持密钥轮换）
  assert.equal(verifyStripeSignature(payload, `t=${now},v1=${'0'.repeat(64)},v1=${sign(now)}`, secret, { now }), true);

  assert.deepEqual(parseStripeSignatureHeader(header), { timestamp: now, signatures: [sign(now)] });
  assert.equal(verifyStripeSignature(payload, header, 'wrong_secret', { now }), false);
  assert.equal(verifyStripeSignature(payload + ' ', header, secret, { now }), false);
  assert.equal(verifyStripeSignature(payload, `t=${now - 301},v1=${sign(now - 301)}`, secret, { now }), false);
  assert.equal(verifyStripeSignature(payload, `t=${now + 301},v1=${sign(now + 301)}`, secret, { now }), false);
  assert.equal(verifyStripeSignature(payload, `t=${now - 299},v1=${sign(now - 299)}`, secret, { now }), true);
  assert.equal(verifyStripeSignature(payload, null, secret, { now }), false);
  assert.equal(verifyStripeSignature(payload, 't=abc,v1=zzz', secret, { now }), false);
  assert.equal(verifyStripeSignature(payload, `v1=${sign(now)}`, secret, { now }), false);
  assert.equal(verifyStripeSignature(payload, `t=${now},v1=nothex`, secret, { now }), false);
  assert.equal(verifyStripeSignature(payload, header, '', { now }), false);
  assert.equal(verifyStripeSignature(payload, header, secret), false, '默认当前时间与测试时间戳相差过大应拒绝');
});

/* ---------------- Webhook 事件状态迁移与幂等 ---------------- */

test('Webhook：checkout 完成只建 incomplete 占位且不新建绑定，subscription 生命周期生效，重复事件幂等', async () => {
  const store = new MemoryBillingStore();
  await store.saveCustomerId('user-1', 'cus_1');

  const completed = event(
    'evt_checkout',
    'checkout.session.completed',
    {
      mode: 'subscription',
      customer: 'cus_1',
      subscription: 'sub_1',
      client_reference_id: 'user-1',
      metadata: { userId: 'user-1', interval: 'month', priceId: 'price_month' },
    },
    100,
  );
  assert.equal(await handleStripeWebhookEvent(store, completed, fullConfig()), 'processed');
  assert.equal(store.customers.get('user-1'), 'cus_1');
  assert.equal(store.customers.size, 1);
  const placeholder = await store.getLatestSubscription('user-1');
  assert.equal(placeholder?.status, 'incomplete');
  assert.equal(placeholder?.lastEventCreated?.getTime(), 0);
  assert.equal(computeEntitlement(placeholder, NOW).plan, 'free');

  // 重复投递同一 event.id 不再执行
  assert.equal(await handleStripeWebhookEvent(store, completed, fullConfig()), 'duplicate');

  // subscription.created 的 created 可以早于占位事件，占位不推进水位所以不会被阻塞
  const created = event('evt_sub_created', 'customer.subscription.created', stripeSubscriptionObject(), 90);
  assert.equal(await handleStripeWebhookEvent(store, created, fullConfig()), 'processed');
  let latest = await store.getLatestSubscription('user-1');
  assert.equal(latest?.status, 'active');
  assert.equal(latest?.priceId, 'price_month');
  assert.equal(latest?.interval, 'month');
  assert.equal(latest?.currentPeriodEnd?.toISOString(), FUTURE.toISOString());
  assert.equal(latest?.lastEventCreated?.getTime(), 90 * 1000);
  assert.equal(latest?.lastEventId, 'evt_sub_created');
  assert.equal(computeEntitlement(latest, NOW).plan, 'pro');

  // 迟到的 checkout.session.completed 不覆盖状态也不推进水位
  const lateCheckout = event(
    'evt_checkout_late',
    'checkout.session.completed',
    {
      mode: 'subscription',
      customer: 'cus_1',
      subscription: 'sub_1',
      client_reference_id: 'user-1',
      metadata: { userId: 'user-1', priceId: 'price_month' },
    },
    500,
  );
  assert.equal(await handleStripeWebhookEvent(store, lateCheckout, fullConfig()), 'processed');
  latest = await store.getLatestSubscription('user-1');
  assert.equal(latest?.status, 'active');
  assert.equal(latest?.lastEventId, 'evt_sub_created');

  const updatedCancel = event(
    'evt_sub_updated',
    'customer.subscription.updated',
    stripeSubscriptionObject({ cancel_at_period_end: true }),
    600,
  );
  assert.equal(await handleStripeWebhookEvent(store, updatedCancel, fullConfig()), 'processed');
  latest = await store.getLatestSubscription('user-1');
  assert.equal(latest?.cancelAtPeriodEnd, true);
  assert.equal(computeEntitlement(latest, NOW).plan, 'pro');
  assert.equal(await handleStripeWebhookEvent(store, updatedCancel, fullConfig()), 'duplicate');

  const deleted = event(
    'evt_sub_deleted',
    'customer.subscription.deleted',
    stripeSubscriptionObject({ status: 'canceled' }),
    700,
  );
  assert.equal(await handleStripeWebhookEvent(store, deleted, fullConfig()), 'processed');
  latest = await store.getLatestSubscription('user-1');
  assert.equal(latest?.status, 'canceled');
  assert.equal(latest?.cancelAtPeriodEnd, false);
  assert.equal(computeEntitlement(latest, NOW).plan, 'free');
});

test('Webhook：乱序旧事件被水位忽略，取消后不会被旧事件恢复 Pro，同秒按 event id 打破平局', async () => {
  const store = new MemoryBillingStore();
  await store.saveCustomerId('user-1', 'cus_1');

  const active = event('evt_active', 'customer.subscription.created', stripeSubscriptionObject(), 100);
  assert.equal(await handleStripeWebhookEvent(store, active, fullConfig()), 'processed');
  assert.equal(computeEntitlement(await store.getLatestSubscription('user-1'), NOW).plan, 'pro');

  const canceled = event(
    'evt_cancel',
    'customer.subscription.deleted',
    stripeSubscriptionObject({ status: 'canceled' }),
    300,
  );
  assert.equal(await handleStripeWebhookEvent(store, canceled, fullConfig()), 'processed');
  let latest = await store.getLatestSubscription('user-1');
  assert.equal(latest?.status, 'canceled');
  assert.equal(computeEntitlement(latest, NOW).plan, 'free');

  // 迟到的旧 updated 事件（created 200 < 300）不能把已取消订阅恢复为 Pro
  const staleActive = event(
    'evt_stale_active',
    'customer.subscription.updated',
    stripeSubscriptionObject({ status: 'active' }),
    200,
  );
  assert.equal(await handleStripeWebhookEvent(store, staleActive, fullConfig()), 'processed');
  latest = await store.getLatestSubscription('user-1');
  assert.equal(latest?.status, 'canceled');
  assert.equal(latest?.lastEventId, 'evt_cancel');
  assert.equal(latest?.lastEventCreated?.getTime(), 300 * 1000);
  assert.equal(computeEntitlement(latest, NOW).plan, 'free');

  // 同秒事件：event id 更大者更新可应用，更小者视为旧事件忽略
  const sameSecondNew = event(
    'evt_z',
    'customer.subscription.updated',
    stripeSubscriptionObject({ status: 'active' }),
    300,
  );
  assert.equal(await handleStripeWebhookEvent(store, sameSecondNew, fullConfig()), 'processed');
  latest = await store.getLatestSubscription('user-1');
  assert.equal(latest?.status, 'active');
  assert.equal(latest?.lastEventId, 'evt_z');

  const sameSecondOld = event(
    'evt_a',
    'customer.subscription.deleted',
    stripeSubscriptionObject({ status: 'canceled' }),
    300,
  );
  assert.equal(await handleStripeWebhookEvent(store, sameSecondOld, fullConfig()), 'processed');
  latest = await store.getLatestSubscription('user-1');
  assert.equal(latest?.status, 'active');
  assert.equal(latest?.lastEventId, 'evt_z');
});

test('Webhook：只接受本地已登记 Customer 归属一致且白名单 Price 的订阅事件，不新建绑定或赋权', async () => {
  const store = new MemoryBillingStore();

  // Customer 不在本地 billing_customers：忽略，不新建绑定
  await handleStripeWebhookEvent(
    store,
    event('evt_unknown_customer', 'customer.subscription.created', stripeSubscriptionObject({ customer: 'cus_other' }), 10),
    fullConfig(),
  );
  assert.equal(store.subscriptions.size, 0);
  assert.equal(store.customers.size, 0);

  await store.saveCustomerId('user-1', 'cus_1');

  // metadata 声明的用户与本地归属不一致
  await handleStripeWebhookEvent(
    store,
    event(
      'evt_wrong_user',
      'customer.subscription.created',
      stripeSubscriptionObject({ metadata: { userId: 'user-2', priceId: 'price_month' } }),
      20,
    ),
    fullConfig(),
  );
  assert.equal(store.subscriptions.size, 0);

  // 非白名单 Price ID
  await handleStripeWebhookEvent(
    store,
    event(
      'evt_bad_price',
      'customer.subscription.created',
      stripeSubscriptionObject({
        metadata: { userId: 'user-1', priceId: 'price_other' },
        items: { data: [{ price: { id: 'price_other', recurring: { interval: 'month' } } }] },
      }),
      30,
    ),
    fullConfig(),
  );
  assert.equal(store.subscriptions.size, 0);

  // 缺少 Price 的订阅事件也不能沿用旧价格授予权益
  await handleStripeWebhookEvent(
    store,
    event('evt_no_price', 'customer.subscription.created', stripeSubscriptionObject({ items: { data: [] } }), 40),
    fullConfig(),
  );
  assert.equal(store.subscriptions.size, 0);

  // checkout.session.completed 归属不一致或非白名单价格：不建占位、不新建绑定
  await handleStripeWebhookEvent(
    store,
    event(
      'evt_checkout_bad_user',
      'checkout.session.completed',
      {
        mode: 'subscription',
        customer: 'cus_1',
        subscription: 'sub_1',
        client_reference_id: 'user-2',
        metadata: { userId: 'user-2', priceId: 'price_month' },
      },
      50,
    ),
    fullConfig(),
  );
  await handleStripeWebhookEvent(
    store,
    event(
      'evt_checkout_bad_price',
      'checkout.session.completed',
      {
        mode: 'subscription',
        customer: 'cus_1',
        subscription: 'sub_1',
        client_reference_id: 'user-1',
        metadata: { userId: 'user-1', priceId: 'price_other' },
      },
      60,
    ),
    fullConfig(),
  );
  assert.equal(store.subscriptions.size, 0);
  assert.equal(store.customers.size, 1);

  // 归属一致且白名单价格：只建 incomplete 占位；client_reference_id 可替代 metadata.userId
  await handleStripeWebhookEvent(
    store,
    event(
      'evt_checkout_ok',
      'checkout.session.completed',
      {
        mode: 'subscription',
        customer: 'cus_1',
        subscription: 'sub_1',
        client_reference_id: 'user-1',
        metadata: { priceId: 'price_month' },
      },
      70,
    ),
    fullConfig(),
  );
  assert.equal((await store.getLatestSubscription('user-1'))?.status, 'incomplete');
  assert.equal(computeEntitlement(await store.getLatestSubscription('user-1'), NOW).plan, 'free');
  assert.equal(store.customers.size, 1);

  // 订阅事件缺少 metadata.userId 时沿用已有本地归属，但仍要求 Customer 归属与白名单价格
  await handleStripeWebhookEvent(
    store,
    event('evt_sub_ok', 'customer.subscription.updated', stripeSubscriptionObject({ metadata: {} }), 80),
    fullConfig(),
  );
  const latest = await store.getLatestSubscription('user-1');
  assert.equal(latest?.status, 'active');
  assert.equal(latest?.userId, 'user-1');
  assert.equal(latest?.priceId, 'price_month');
  assert.equal(computeEntitlement(latest, NOW).plan, 'pro');
});

test('Webhook：invoice.payment_failed 按当前状态、归属与发票期间判断是否适用', async () => {
  const store = new MemoryBillingStore();
  await store.saveCustomerId('user-1', 'cus_1');
  await handleStripeWebhookEvent(
    store,
    event('evt_create', 'customer.subscription.created', stripeSubscriptionObject(), 100),
    fullConfig(),
  );

  // 旧水位失败事件（期间匹配）被忽略
  await handleStripeWebhookEvent(
    store,
    event(
      'evt_old_fail',
      'invoice.payment_failed',
      { subscription: 'sub_1', customer: 'cus_1', period_end: Math.floor(FUTURE.getTime() / 1000) },
      50,
    ),
    fullConfig(),
  );
  assert.equal((await store.getLatestSubscription('user-1'))?.status, 'active');

  // 新事件但发票期间早于当前订阅周期：不适用
  await handleStripeWebhookEvent(
    store,
    event(
      'evt_prev_fail',
      'invoice.payment_failed',
      { subscription: 'sub_1', customer: 'cus_1', period_end: Math.floor(PAST.getTime() / 1000) },
      150,
    ),
    fullConfig(),
  );
  assert.equal((await store.getLatestSubscription('user-1'))?.status, 'active');

  // Customer 归属与本地订阅不一致：忽略
  await handleStripeWebhookEvent(
    store,
    event(
      'evt_wrong_customer_fail',
      'invoice.payment_failed',
      { subscription: 'sub_1', customer: 'cus_other', period_end: Math.floor(FUTURE.getTime() / 1000) },
      160,
    ),
    fullConfig(),
  );
  assert.equal((await store.getLatestSubscription('user-1'))?.status, 'active');

  // 当前期间的失败事件：标记 past_due 并回落 Free
  await handleStripeWebhookEvent(
    store,
    event(
      'evt_fail',
      'invoice.payment_failed',
      { subscription: 'sub_1', customer: 'cus_1', period_end: Math.floor(FUTURE.getTime() / 1000) },
      200,
    ),
    fullConfig(),
  );
  assert.equal((await store.getLatestSubscription('user-1'))?.status, 'past_due');
  assert.equal(computeEntitlement(await store.getLatestSubscription('user-1'), NOW).plan, 'free');

  // 恢复 active 后，迟到的失败事件（旧水位 + 旧期间）不撤销已恢复权益
  await handleStripeWebhookEvent(
    store,
    event('evt_recover', 'customer.subscription.updated', stripeSubscriptionObject({ status: 'active' }), 300),
    fullConfig(),
  );
  assert.equal(computeEntitlement(await store.getLatestSubscription('user-1'), NOW).plan, 'pro');
  await handleStripeWebhookEvent(
    store,
    event(
      'evt_late_fail',
      'invoice.payment_failed',
      { subscription: 'sub_1', customer: 'cus_1', period_end: Math.floor(PAST.getTime() / 1000) },
      250,
    ),
    fullConfig(),
  );
  assert.equal((await store.getLatestSubscription('user-1'))?.status, 'active');

  // 水位更新但发票期间仍早于当前周期：也不适用
  await handleStripeWebhookEvent(
    store,
    event(
      'evt_old_period_fail',
      'invoice.payment_failed',
      { subscription: 'sub_1', customer: 'cus_1', period_end: Math.floor(PAST.getTime() / 1000) },
      350,
    ),
    fullConfig(),
  );
  assert.equal((await store.getLatestSubscription('user-1'))?.status, 'active');

  // 支持从 lines.data[].period.end 读取发票期间
  await handleStripeWebhookEvent(
    store,
    event(
      'evt_fail_lines',
      'invoice.payment_failed',
      {
        subscription: 'sub_1',
        customer: 'cus_1',
        lines: { data: [{ period: { end: Math.floor(FUTURE.getTime() / 1000) } }] },
      },
      400,
    ),
    fullConfig(),
  );
  assert.equal((await store.getLatestSubscription('user-1'))?.status, 'past_due');

  // 已取消订阅不被失败事件覆盖回 past_due
  await handleStripeWebhookEvent(
    store,
    event('evt_deleted', 'customer.subscription.deleted', stripeSubscriptionObject({ status: 'canceled' }), 500),
    fullConfig(),
  );
  await handleStripeWebhookEvent(
    store,
    event(
      'evt_fail_after_cancel',
      'invoice.payment_failed',
      { subscription: 'sub_1', customer: 'cus_1', period_end: Math.floor(FUTURE.getTime() / 1000) },
      600,
    ),
    fullConfig(),
  );
  assert.equal((await store.getLatestSubscription('user-1'))?.status, 'canceled');

  // 不存在的订阅不会因 invoice 失败事件创建记录
  await handleStripeWebhookEvent(
    store,
    event(
      'evt_missing_sub',
      'invoice.payment_failed',
      { subscription: 'sub_missing', customer: 'cus_1', period_end: Math.floor(FUTURE.getTime() / 1000) },
      700,
    ),
    fullConfig(),
  );
  assert.equal(store.subscriptions.has('sub_missing'), false);
});

test('Webhook：并发事件按订阅串行应用，旧事件不会覆盖较新状态', async () => {
  const seed = async () => {
    const store = new MemoryBillingStore();
    await store.saveCustomerId('user-1', 'cus_1');
    await handleStripeWebhookEvent(
      store,
      event('evt_seed', 'customer.subscription.created', stripeSubscriptionObject(), 100),
      fullConfig(),
    );
    return store;
  };

  const newer = event('evt_new', 'customer.subscription.updated', stripeSubscriptionObject({ cancel_at_period_end: true }), 200);
  const older = event('evt_old', 'customer.subscription.deleted', stripeSubscriptionObject({ status: 'canceled' }), 150);

  // 先投递较新事件、再并发投递较旧事件
  const store = await seed();
  const results = await Promise.all([
    handleStripeWebhookEvent(store, newer, fullConfig()),
    handleStripeWebhookEvent(store, older, fullConfig()),
  ]);
  assert.deepEqual(results, ['processed', 'processed']);
  let latest = await store.getLatestSubscription('user-1');
  assert.equal(latest?.status, 'active');
  assert.equal(latest?.cancelAtPeriodEnd, true);
  assert.equal(latest?.lastEventId, 'evt_new');
  assert.equal(latest?.lastEventCreated?.getTime(), 200 * 1000);
  assert.equal(store.events.has('evt_old'), true);
  assert.equal(computeEntitlement(latest, NOW).plan, 'pro');

  // 反向顺序并发也得到相同最终状态
  const storeReverse = await seed();
  await Promise.all([
    handleStripeWebhookEvent(storeReverse, older, fullConfig()),
    handleStripeWebhookEvent(storeReverse, newer, fullConfig()),
  ]);
  latest = await storeReverse.getLatestSubscription('user-1');
  assert.equal(latest?.status, 'active');
  assert.equal(latest?.cancelAtPeriodEnd, true);
  assert.equal(latest?.lastEventId, 'evt_new');
});

test('Webhook：非订阅事件只记幂等，处理抛错时幂等键回滚可重试', async () => {
  const store = new MemoryBillingStore();
  const other = event('evt_other', 'customer.created', { id: 'cus_1' });
  assert.equal(await handleStripeWebhookEvent(store, other, fullConfig()), 'processed');
  assert.equal(await handleStripeWebhookEvent(store, other, fullConfig()), 'duplicate');

  let attempts = 0;
  await assert.rejects(
    store.processWebhookEvent('evt_retry', 'customer.subscription.updated', async () => {
      attempts += 1;
      throw new Error('db down');
    }),
  );
  assert.equal(attempts, 1);
  assert.equal(
    await store.processWebhookEvent('evt_retry', 'customer.subscription.updated', async () => {
      attempts += 1;
    }),
    'processed',
  );
  assert.equal(attempts, 2);
  assert.equal(
    await store.processWebhookEvent('evt_retry', 'customer.subscription.updated', async () => {
      attempts += 1;
    }),
    'duplicate',
  );
  assert.equal(attempts, 2);
});

/* ---------------- Stripe REST 客户端（mock 网络） ---------------- */

test('Stripe 客户端：客户/Checkout/Portal 请求参数正确，错误不泄露敏感信息', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    if (String(url).endsWith('/v1/customers')) return jsonResponse({ id: 'cus_new' });
    if (String(url).endsWith('/v1/checkout/sessions')) {
      return jsonResponse({ id: 'cs_1', url: 'https://checkout.stripe.com/c/pay/cs_1' });
    }
    if (String(url).endsWith('/v1/billing_portal/sessions')) {
      return jsonResponse({ url: 'https://billing.stripe.com/p/session/1' });
    }
    return jsonResponse({ error: { code: 'resource_missing', message: 'secret detail' } }, 400);
  }) as typeof fetch;

  const client = new StripeBillingClient({ secretKey: 'sk_test_secret', fetchImpl });
  const customer = await client.createCustomer({ userId: 'user-1', email: 'u@example.com', name: 'User' });
  assert.equal(customer.id, 'cus_new');
  assert.equal(calls[0]?.url, 'https://api.stripe.com/v1/customers');
  assert.equal(calls[0]?.init.method, 'POST');
  const headers0 = calls[0]?.init.headers as Record<string, string>;
  assert.equal(headers0.Authorization, 'Bearer sk_test_secret');
  assert.equal(headers0['Idempotency-Key'], 'lucky-customer-user-1');
  const body0 = new URLSearchParams(String(calls[0]?.init.body));
  assert.equal(body0.get('metadata[userId]'), 'user-1');
  assert.equal(body0.get('email'), 'u@example.com');
  assert.equal(body0.get('name'), 'User');

  const session = await client.createCheckoutSession({
    customerId: 'cus_new',
    priceId: 'price_month',
    successUrl: 'https://lucky.example/en/subscription?checkout=success',
    cancelUrl: 'https://lucky.example/en/subscription?checkout=cancelled',
    userId: 'user-1',
    interval: 'month',
    source: 'mobile',
    locale: 'en',
  });
  assert.equal(session.url, 'https://checkout.stripe.com/c/pay/cs_1');
  const body1 = new URLSearchParams(String(calls[1]?.init.body));
  assert.equal(body1.get('mode'), 'subscription');
  assert.equal(body1.get('customer'), 'cus_new');
  assert.equal(body1.get('client_reference_id'), 'user-1');
  assert.equal(body1.get('line_items[0][price]'), 'price_month');
  assert.equal(body1.get('line_items[0][quantity]'), '1');
  assert.equal(body1.get('success_url'), 'https://lucky.example/en/subscription?checkout=success');
  assert.equal(body1.get('cancel_url'), 'https://lucky.example/en/subscription?checkout=cancelled');
  assert.equal(body1.get('metadata[userId]'), 'user-1');
  assert.equal(body1.get('metadata[interval]'), 'month');
  assert.equal(body1.get('metadata[source]'), 'mobile');
  assert.equal(body1.get('subscription_data[metadata][userId]'), 'user-1');

  const portal = await client.createPortalSession({
    customerId: 'cus_new',
    returnUrl: 'https://lucky.example/en/subscription?portal=return',
  });
  assert.equal(portal.url, 'https://billing.stripe.com/p/session/1');
  const body2 = new URLSearchParams(String(calls[2]?.init.body));
  assert.equal(body2.get('customer'), 'cus_new');
  assert.equal(body2.get('return_url'), 'https://lucky.example/en/subscription?portal=return');
});

test('Stripe 客户端：网络失败/API 错误/非法返回地址均转为 StripeApiError 且不含密钥', async () => {
  const failingFetch = (async () =>
    jsonResponse({ error: { code: 'card_declined', message: 'secret detail' } }, 402)) as typeof fetch;
  const client = new StripeBillingClient({ secretKey: 'sk_test_secret_key', fetchImpl: failingFetch });
  await assert.rejects(
    client.createCheckoutSession({
      customerId: 'cus_1',
      priceId: 'price_month',
      successUrl: 'https://lucky.example/s',
      cancelUrl: 'https://lucky.example/c',
      userId: 'user-1',
      interval: 'month',
      source: 'web',
      locale: 'th',
    }),
    (error: unknown) => {
      assert.ok(error instanceof StripeApiError);
      assert.equal(error.status, 402);
      assert.equal(error.code, 'card_declined');
      assert.ok(!String(error.message).includes('sk_test_secret_key'));
      assert.ok(!String(error.message).includes('secret detail'));
      return true;
    },
  );

  const throwingFetch = (async () => {
    throw new Error('network down');
  }) as typeof fetch;
  const offline = new StripeBillingClient({ secretKey: 'sk_test', fetchImpl: throwingFetch });
  await assert.rejects(offline.createCustomer({ userId: 'user-1' }), (error: unknown) => {
    assert.ok(error instanceof StripeApiError);
    assert.equal(error.code, 'network_error');
    return true;
  });

  const badUrlFetch = (async () => jsonResponse({ url: 'javascript:alert(1)' })) as typeof fetch;
  const bad = new StripeBillingClient({ secretKey: 'sk_test', fetchImpl: badUrlFetch });
  await assert.rejects(bad.createPortalSession({ customerId: 'cus_1', returnUrl: 'https://lucky.example/r' }), (error: unknown) => {
    assert.ok(error instanceof StripeApiError);
    assert.equal(error.code, 'invalid_response');
    return true;
  });
});

/* ---------------- Checkout / Portal 服务编排 ---------------- */

test('Checkout 服务：未配置 503、参数错误 400、复用/新建 Customer、按来源生成回调', async () => {
  const store = new MemoryBillingStore();
  const createdCustomers: unknown[] = [];
  const createdSessions: unknown[] = [];
  const client = {
    async createCustomer(input: { userId: string; email?: string; name?: string }) {
      createdCustomers.push(input);
      return { id: 'cus_created' };
    },
    async createCheckoutSession(input: Parameters<StripeBillingClient['createCheckoutSession']>[0]) {
      createdSessions.push(input);
      return { id: 'cs_1', url: 'https://checkout.stripe.com/pay/cs_1' };
    },
  };

  const unconfigured = await createBillingCheckout({
    user: { id: 'user-1', locale: 'th' },
    source: 'web',
    rawBody: { interval: 'month' },
    config: fullConfig({ secretKey: null }),
    store,
    client,
  });
  assert.deepEqual(unconfigured, { ok: false, status: 503, error: 'billing_not_configured' });
  assert.equal(createdCustomers.length, 0);

  // 缺少 STRIPE_WEBHOOK_SECRET 也视为未配置可收单，避免可付款但无法履约
  const missingWebhook = await createBillingCheckout({
    user: { id: 'user-1', locale: 'th' },
    source: 'web',
    rawBody: { interval: 'month' },
    config: fullConfig({ webhookSecret: null }),
    store,
    client,
  });
  assert.deepEqual(missingWebhook, { ok: false, status: 503, error: 'billing_not_configured' });
  assert.equal(createdCustomers.length, 0);

  const badInterval = await createBillingCheckout({
    user: { id: 'user-1', locale: 'th' },
    source: 'web',
    rawBody: { interval: 'week' },
    config: fullConfig(),
    store,
    client,
  });
  assert.deepEqual(badInterval, { ok: false, status: 400, error: 'invalid_interval' });

  const priceMissing = await createBillingCheckout({
    user: { id: 'user-1', locale: 'th' },
    source: 'web',
    rawBody: { interval: 'year' },
    config: fullConfig({ prices: { month: 'price_month', year: null } }),
    store,
    client,
  });
  assert.deepEqual(priceMissing, { ok: false, status: 503, error: 'price_not_configured' });

  const created = await createBillingCheckout({
    user: { id: 'user-1', email: 'u@example.com', name: 'User', locale: 'th' },
    source: 'mobile',
    rawBody: { interval: 'month', locale: 'en' },
    config: fullConfig(),
    store,
    client,
  });
  assert.deepEqual(created, { ok: true, value: { url: 'https://checkout.stripe.com/pay/cs_1' } });
  assert.equal(createdCustomers.length, 1);
  assert.equal(store.customers.get('user-1'), 'cus_created');
  assert.deepEqual(createdSessions[0], {
    customerId: 'cus_created',
    priceId: 'price_month',
    successUrl: 'https://lucky.example/en/subscription?checkout=success&source=mobile',
    cancelUrl: 'https://lucky.example/en/subscription?checkout=cancelled&source=mobile',
    userId: 'user-1',
    interval: 'month',
    source: 'mobile',
    locale: 'en',
  });

  // 第二次复用已有 Customer，不再新建
  const again = await createBillingCheckout({
    user: { id: 'user-1', locale: 'th' },
    source: 'web',
    rawBody: { interval: 'year' },
    config: fullConfig(),
    store,
    client,
  });
  assert.equal(again.ok, true);
  assert.equal(createdCustomers.length, 1);
  assert.equal(createdSessions.length, 2);
  assert.equal((createdSessions[1] as { successUrl: string }).successUrl, 'https://lucky.example/th/subscription?checkout=success');

  // 已有生效 Pro 订阅时拒绝新建 Checkout（409），避免重复扣费
  const activeStore = new MemoryBillingStore();
  activeStore.subscriptions.set(
    'sub_old_active',
    subscription({
      id: 'row-active',
      stripeSubscriptionId: 'sub_old_active',
      updatedAt: new Date('2026-05-01T00:00:00.000Z'),
    }),
  );
  // 更新时间更晚的无效记录不能掩盖仍有效的订阅
  activeStore.subscriptions.set(
    'sub_new_canceled',
    subscription({
      id: 'row-canceled',
      stripeSubscriptionId: 'sub_new_canceled',
      status: 'canceled',
      updatedAt: new Date('2026-05-30T00:00:00.000Z'),
    }),
  );
  const sessionsBeforeReject = createdSessions.length;
  const alreadySubscribed = await createBillingCheckout({
    user: { id: 'user-1', locale: 'th' },
    source: 'web',
    rawBody: { interval: 'month' },
    config: fullConfig(),
    store: activeStore,
    client,
    now: NOW,
  });
  assert.deepEqual(alreadySubscribed, { ok: false, status: 409, error: 'already_subscribed' });
  assert.equal(createdSessions.length, sessionsBeforeReject);
  assert.equal(activeStore.customers.size, 0);

  // 仅有已过期/无效订阅时仍可重新订阅
  const expiredStore = new MemoryBillingStore();
  expiredStore.subscriptions.set(
    'sub_expired',
    subscription({ stripeSubscriptionId: 'sub_expired', currentPeriodEnd: PAST }),
  );
  const resubscribe = await createBillingCheckout({
    user: { id: 'user-1', locale: 'th' },
    source: 'web',
    rawBody: { interval: 'month' },
    config: fullConfig(),
    store: expiredStore,
    client,
    now: NOW,
  });
  assert.equal(resubscribe.ok, true);

  const failing = await createBillingCheckout({
    user: { id: 'user-1', locale: 'th' },
    source: 'web',
    rawBody: { interval: 'month' },
    config: fullConfig({ secretKey: 'sk_test_other' }),
    store: {
      getLatestSubscription: async () => null,
      getCustomerIdForUser: async () => 'cus_existing',
      saveCustomerId: async () => {},
    },
    client: {
      createCustomer: async () => ({ id: 'never' }),
      createCheckoutSession: async () => {
        throw new StripeApiError(402, 'card_declined');
      },
    },
    now: NOW,
  });
  assert.deepEqual(failing, { ok: false, status: 502, error: 'checkout_failed' });
});

test('Portal 服务：未配置 503、无客户 400、复用 Customer 并返回 Portal URL', async () => {
  const store = new MemoryBillingStore();
  let portalInput: unknown = null;
  const client = {
    async createPortalSession(input: { customerId: string; returnUrl: string }) {
      portalInput = input;
      return { url: 'https://billing.stripe.com/p/session/1' };
    },
  };

  assert.deepEqual(
    await createBillingPortal({
      user: { id: 'user-1' },
      source: 'web',
      rawBody: {},
      config: fullConfig({ secretKey: null }),
      store,
      client,
    }),
    { ok: false, status: 503, error: 'billing_not_configured' },
  );

  assert.deepEqual(
    await createBillingPortal({
      user: { id: 'user-1' },
      source: 'web',
      rawBody: {},
      config: fullConfig({ webhookSecret: null }),
      store,
      client,
    }),
    { ok: false, status: 503, error: 'billing_not_configured' },
  );

  assert.deepEqual(
    await createBillingPortal({
      user: { id: 'user-1' },
      source: 'web',
      rawBody: {},
      config: fullConfig(),
      store,
      client,
    }),
    { ok: false, status: 400, error: 'no_billing_account' },
  );

  await store.saveCustomerId('user-1', 'cus_1');
  const ok = await createBillingPortal({
    user: { id: 'user-1', locale: 'zh-hans' },
    source: 'web',
    rawBody: { locale: 'en' },
    config: fullConfig(),
    store,
    client,
  });
  assert.deepEqual(ok, { ok: true, value: { url: 'https://billing.stripe.com/p/session/1' } });
  assert.deepEqual(portalInput, {
    customerId: 'cus_1',
    returnUrl: 'https://lucky.example/en/subscription?portal=return',
  });

  const failed = await createBillingPortal({
    user: { id: 'user-1', locale: 'th' },
    source: 'mobile',
    rawBody: {},
    config: fullConfig(),
    store,
    client: {
      createPortalSession: async () => {
        throw new StripeApiError(500, 'stripe_error');
      },
    },
  });
  assert.deepEqual(failed, { ok: false, status: 502, error: 'portal_failed' });
});
