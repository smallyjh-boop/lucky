import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildBillingStatus,
  buildCheckoutUrls,
  buildPortalReturnUrl,
  computeEntitlement,
  createBillingCheckout,
  createBillingPortal,
  handleStripeWebhookEvent,
  isStripeConfigured,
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

function event(id: string, type: string, object: Record<string, unknown>): StripeEventLike {
  return { id, type, data: { object } };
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

  private webhookStore(): BillingWebhookStore {
    return {
      findSubscriptionByStripeId: async (id) => this.subscriptions.get(id) ?? null,
      upsertSubscription: async (input) => this.upsert(input),
      updateSubscriptionStatusByStripeId: async (id, status) => {
        const row = this.subscriptions.get(id);
        if (!row) return false;
        this.seq += 1;
        this.subscriptions.set(id, { ...row, status, updatedAt: new Date(NOW.getTime() + this.seq * 1000) });
        return true;
      },
      saveCustomerId: async (userId, customerId) => {
        this.customers.set(userId, customerId);
      },
    };
  }

  private upsert(input: SubscriptionUpsert): void {
    const existing = this.subscriptions.get(input.stripeSubscriptionId);
    this.seq += 1;
    const stamp = new Date(NOW.getTime() + this.seq * 1000);
    this.subscriptions.set(input.stripeSubscriptionId, {
      id: existing?.id ?? `row-${this.seq}`,
      createdAt: existing?.createdAt ?? stamp,
      updatedAt: stamp,
      ...input,
    });
  }

  async getLatestSubscription(userId: string): Promise<SubscriptionRecord | null> {
    const rows = [...this.subscriptions.values()]
      .filter((row) => row.userId === userId)
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    return rows[0] ?? null;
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

test('未配置 Stripe 时：configured=false 且状态查询不崩溃', () => {
  const config = readBillingConfig({});
  assert.equal(isStripeConfigured(config), false);
  const status = buildBillingStatus(config, null, NOW);
  assert.equal(status.configured, false);
  assert.equal(status.plan, 'free');
  assert.deepEqual(status.availableIntervals, []);
  assert.equal(buildBillingStatus(fullConfig(), subscription(), NOW).configured, true);
  assert.deepEqual(buildBillingStatus(fullConfig(), subscription(), NOW).availableIntervals, ['month', 'year']);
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
  const noPrices = readBillingConfig({ STRIPE_SECRET_KEY: 'sk' });
  assert.equal(isStripeConfigured(noPrices), false);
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

test('Webhook：checkout 完成绑定客户，subscription.created/updated 生效，deleted 取消，重复事件幂等', async () => {
  const store = new MemoryBillingStore();

  const completed = event('evt_checkout', 'checkout.session.completed', {
    mode: 'subscription',
    customer: 'cus_1',
    subscription: 'sub_1',
    client_reference_id: 'user-1',
    metadata: { userId: 'user-1', interval: 'month', priceId: 'price_month' },
  });
  assert.equal(await handleStripeWebhookEvent(store, completed), 'processed');
  assert.equal(store.customers.get('user-1'), 'cus_1');
  assert.equal((await store.getLatestSubscription('user-1'))?.status, 'incomplete');
  assert.equal(computeEntitlement(await store.getLatestSubscription('user-1'), NOW).plan, 'free');

  // 重复投递同一 event.id 不再执行
  assert.equal(await handleStripeWebhookEvent(store, completed), 'duplicate');

  const created = event('evt_sub_created', 'customer.subscription.created', stripeSubscriptionObject());
  assert.equal(await handleStripeWebhookEvent(store, created), 'processed');
  let latest = await store.getLatestSubscription('user-1');
  assert.equal(latest?.status, 'active');
  assert.equal(latest?.priceId, 'price_month');
  assert.equal(latest?.interval, 'month');
  assert.equal(latest?.currentPeriodEnd?.toISOString(), FUTURE.toISOString());
  assert.equal(computeEntitlement(latest, NOW).plan, 'pro');

  const updatedCancel = event(
    'evt_sub_updated',
    'customer.subscription.updated',
    stripeSubscriptionObject({ cancel_at_period_end: true }),
  );
  assert.equal(await handleStripeWebhookEvent(store, updatedCancel), 'processed');
  latest = await store.getLatestSubscription('user-1');
  assert.equal(latest?.cancelAtPeriodEnd, true);
  assert.equal(computeEntitlement(latest, NOW).plan, 'pro');
  assert.equal(await handleStripeWebhookEvent(store, updatedCancel), 'duplicate');

  const deleted = event('evt_sub_deleted', 'customer.subscription.deleted', stripeSubscriptionObject({ status: 'canceled' }));
  assert.equal(await handleStripeWebhookEvent(store, deleted), 'processed');
  latest = await store.getLatestSubscription('user-1');
  assert.equal(latest?.status, 'canceled');
  assert.equal(latest?.cancelAtPeriodEnd, false);
  assert.equal(computeEntitlement(latest, NOW).plan, 'free');
});

test('Webhook：事件乱序、缺 metadata 时按已有订阅保留 userId，未知订阅忽略', async () => {
  const store = new MemoryBillingStore();

  // subscription.updated 先到，带 metadata.userId：直接建立 pro 订阅
  const updated = event(
    'evt_1',
    'customer.subscription.updated',
    stripeSubscriptionObject({ status: 'active', current_period_end: Math.floor(PAST.getTime() / 1000) }),
  );
  await handleStripeWebhookEvent(store, updated);
  assert.equal(computeEntitlement(await store.getLatestSubscription('user-1'), NOW).plan, 'free', '周期已过期回落 free');
  assert.equal((await store.getLatestSubscription('user-1'))?.status, 'active');

  // 随后的 checkout.session.completed 不能把 active 降级为 incomplete
  await handleStripeWebhookEvent(
    store,
    event('evt_2', 'checkout.session.completed', {
      mode: 'subscription',
      customer: 'cus_1',
      subscription: 'sub_1',
      client_reference_id: 'user-1',
    }),
  );
  assert.equal((await store.getLatestSubscription('user-1'))?.status, 'active');

  // 缺少 metadata 的更新沿用已有 userId 和价格
  await handleStripeWebhookEvent(
    store,
    event(
      'evt_3',
      'customer.subscription.updated',
      stripeSubscriptionObject({
        status: 'trialing',
        current_period_end: Math.floor(FUTURE.getTime() / 1000),
        metadata: {},
        items: { data: [] },
      }),
    ),
  );
  const latest = await store.getLatestSubscription('user-1');
  assert.equal(latest?.userId, 'user-1');
  assert.equal(latest?.status, 'trialing');
  assert.equal(latest?.priceId, 'price_month');
  assert.equal(computeEntitlement(latest, NOW).plan, 'pro');

  // 未知订阅且无 metadata：忽略且不报错
  await handleStripeWebhookEvent(
    store,
    event('evt_4', 'customer.subscription.updated', stripeSubscriptionObject({ id: 'sub_unknown', metadata: {} })),
  );
  assert.equal(store.subscriptions.has('sub_unknown'), false);
});

test('Webhook：invoice.payment_failed 标记 past_due；非订阅事件与失败回滚', async () => {
  const store = new MemoryBillingStore();
  await handleStripeWebhookEvent(store, event('evt_1', 'customer.subscription.created', stripeSubscriptionObject()));
  await handleStripeWebhookEvent(
    store,
    event('evt_2', 'invoice.payment_failed', { subscription: 'sub_1', customer: 'cus_1' }),
  );
  assert.equal((await store.getLatestSubscription('user-1'))?.status, 'past_due');
  assert.equal(computeEntitlement(await store.getLatestSubscription('user-1'), NOW).plan, 'free');

  // 不存在的订阅：invoice 失败事件不创建记录
  await handleStripeWebhookEvent(store, event('evt_3', 'invoice.payment_failed', { subscription: 'sub_missing' }));
  assert.equal(store.subscriptions.has('sub_missing'), false);

  // 未处理的事件类型也只记一次幂等
  const other = event('evt_other', 'customer.created', { id: 'cus_1' });
  assert.equal(await handleStripeWebhookEvent(store, other), 'processed');
  assert.equal(await handleStripeWebhookEvent(store, other), 'duplicate');

  // apply 抛错时幂等键回滚，重试仍可成功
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

  const failing = await createBillingCheckout({
    user: { id: 'user-1', locale: 'th' },
    source: 'web',
    rawBody: { interval: 'month' },
    config: fullConfig({ secretKey: 'sk_test_other' }),
    store: { getCustomerIdForUser: async () => 'cus_existing', saveCustomerId: async () => {} },
    client: {
      createCustomer: async () => ({ id: 'never' }),
      createCheckoutSession: async () => {
        throw new StripeApiError(402, 'card_declined');
      },
    },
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
