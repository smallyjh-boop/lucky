import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { registerHooks } from 'node:module';
import { beforeEach, test } from 'node:test';

// 路由层直接测试：stub 掉会话解析与数据库，验证鉴权 / 同源 / 参数校验 / 未配置降级 / webhook 签名。
const state = (globalThis.__billingRouteTestState = {
  session: null,
  sameOrigin: true,
  subscription: null,
  processed: new Set(),
});

const apiAuthSource = `
const state = globalThis.__billingRouteTestState;
export const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };
export const errorResponse = (status, error, extraHeaders = {}) =>
  Response.json({ error }, { status, headers: { ...NO_STORE_HEADERS, ...extraHeaders } });
export const unauthorizedResponse = () => errorResponse(401, 'unauthorized');
export const forbiddenOriginResponse = () => errorResponse(403, 'forbidden_origin');
export const serverErrorResponse = () => errorResponse(500, 'server_error');
export const getRequestSession = async () => state.session;
export const isRequestSameOrigin = () => state.sameOrigin;
export const readJsonBody = async (request) => {
  try {
    const text = await request.text();
    return { ok: true, body: text.trim() ? JSON.parse(text) : {} };
  } catch {
    return { ok: false, status: 400 };
  }
};
`;

const billingDbSource = `
const state = globalThis.__billingRouteTestState;
const webhookStore = {
  async lockSubscription() {},
  async findSubscriptionByStripeId() { return null; },
  async findCustomerOwner() { return null; },
  async upsertSubscription() {},
  async updateSubscriptionStatusByStripeId() { return false; },
};
export const billingStore = {
  async getLatestSubscription() { return state.subscription; },
  async getCustomerIdForUser() { return null; },
  async saveCustomerId() {},
  async processWebhookEvent(eventId, type, apply) {
    if (state.processed.has(eventId)) return 'duplicate';
    state.processed.add(eventId);
    await apply(webhookStore);
    return 'processed';
  },
};
`;

const stubUrl = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
const API_AUTH_URL = stubUrl(apiAuthSource);
const BILLING_DB_URL = stubUrl(billingDbSource);
const RATE_LIMIT_URL = new URL('../lib/rate-limit.ts', import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@/lib/api-auth') return { url: API_AUTH_URL, shortCircuit: true };
    if (specifier === '@/lib/billing-db') return { url: BILLING_DB_URL, shortCircuit: true };
    if (specifier === '@/lib/rate-limit') return { url: RATE_LIMIT_URL, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const statusRoute = await import('../app/api/billing/status/route.ts');
const checkoutRoute = await import('../app/api/billing/checkout/route.ts');
const portalRoute = await import('../app/api/billing/portal/route.ts');
const webhookRoute = await import('../app/api/billing/webhook/route.ts');
const { billingCheckoutRateLimiter, billingPortalRateLimiter } = await import('../lib/rate-limit.ts');

const webSession = {
  kind: 'web',
  user: { id: 'user-1', name: 'Test', email: 'test@example.com', image: null, locale: 'th' },
  session: { id: 'sess-1', expiresAt: new Date(Date.now() + 60_000) },
};
const mobileSession = {
  kind: 'mobile',
  user: webSession.user,
  session: { id: 'msess-1', expiresAt: new Date(Date.now() + 60_000), deviceInfo: 'test' },
};

function request(path, init = {}) {
  return new Request(`https://lucky.example${path}`, init);
}

beforeEach(() => {
  state.session = null;
  state.sameOrigin = true;
  state.subscription = null;
  state.processed = new Set();
  billingCheckoutRateLimiter.reset();
  billingPortalRateLimiter.reset();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('STRIPE_')) delete process.env[key];
  }
  delete process.env.NEXT_PUBLIC_SITE_URL;
  delete process.env.APP_URL;
  delete process.env.BETTER_AUTH_URL;
});

test('status: 未登录 401；登录后未配置 Stripe 返回 configured=false 且 plan=free', async () => {
  const denied = await statusRoute.GET(request('/api/billing/status'));
  assert.equal(denied.status, 401);
  assert.equal((await denied.json()).error, 'unauthorized');

  state.session = mobileSession;
  const res = await statusRoute.GET(request('/api/billing/status'));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json();
  assert.equal(body.configured, false);
  assert.equal(body.configurationError, 'missing_secret_key');
  assert.equal(body.plan, 'free');
  assert.deepEqual(body.availableIntervals, []);

  // 缺少 STRIPE_WEBHOOK_SECRET 时 status 明确 configured=false 并返回原因
  process.env.STRIPE_SECRET_KEY = 'sk_test_route';
  process.env.STRIPE_PRICE_PRO_MONTHLY = 'price_month';
  const missingWebhook = await statusRoute.GET(request('/api/billing/status'));
  assert.equal(missingWebhook.status, 200);
  const missingWebhookBody = await missingWebhook.json();
  assert.equal(missingWebhookBody.configured, false);
  assert.equal(missingWebhookBody.configurationError, 'missing_webhook_secret');
  assert.deepEqual(missingWebhookBody.availableIntervals, ['month']);

  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_route_test';
  const ready = await statusRoute.GET(request('/api/billing/status'));
  const readyBody = await ready.json();
  assert.equal(readyBody.configured, true);
  assert.equal(readyBody.configurationError, null);
});

test('checkout: 未登录 401；Web 跨源 403；App Bearer 跳过同源校验', async () => {
  const body = JSON.stringify({ interval: 'month' });
  const headers = { 'content-type': 'application/json' };

  const denied = await checkoutRoute.POST(
    request('/api/billing/checkout', { method: 'POST', headers, body }),
  );
  assert.equal(denied.status, 401);

  state.session = webSession;
  state.sameOrigin = false;
  const forbidden = await checkoutRoute.POST(
    request('/api/billing/checkout', { method: 'POST', headers, body }),
  );
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json()).error, 'forbidden_origin');

  // 同源 Web 会话
  state.sameOrigin = true;

  // 非法 JSON 返回 400
  const badJson = await checkoutRoute.POST(
    request('/api/billing/checkout', { method: 'POST', headers, body: '{' }),
  );
  assert.equal(badJson.status, 400);

  // 未配置 Stripe 优雅降级 503（不会尝试访问网络）
  const unconfigured = await checkoutRoute.POST(
    request('/api/billing/checkout', { method: 'POST', headers, body }),
  );
  assert.equal(unconfigured.status, 503);
  assert.equal((await unconfigured.json()).error, 'billing_not_configured');

  // 缺少 STRIPE_WEBHOOK_SECRET 时即使有 Secret key 与 Price 也拒绝下单（503），避免可付款但无法履约
  process.env.STRIPE_SECRET_KEY = 'sk_test_route';
  process.env.STRIPE_PRICE_PRO_MONTHLY = 'price_month';
  const missingWebhook = await checkoutRoute.POST(
    request('/api/billing/checkout', { method: 'POST', headers, body }),
  );
  assert.equal(missingWebhook.status, 503);
  assert.equal((await missingWebhook.json()).error, 'billing_not_configured');

  // 已配置完整 Stripe 时：参数校验失败返回 400，不会发起网络请求
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_route_test';
  const invalid = await checkoutRoute.POST(
    request('/api/billing/checkout', {
      method: 'POST',
      headers,
      body: JSON.stringify({ interval: 'week' }),
    }),
  );
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error, 'invalid_interval');
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_PRICE_PRO_MONTHLY;
  delete process.env.STRIPE_WEBHOOK_SECRET;

  // App Bearer 会话不受跨源校验影响，直接走到未配置降级
  state.session = mobileSession;
  state.sameOrigin = false;
  const mobile = await checkoutRoute.POST(
    request('/api/billing/checkout', {
      method: 'POST',
      headers: { ...headers, authorization: 'Bearer token' },
      body: JSON.stringify({ interval: 'month', locale: 'en' }),
    }),
  );
  assert.equal(mobile.status, 503);
});

test('portal: 未登录 401；Web 跨源 403；未配置 503；非法 JSON 400', async () => {
  const denied = await portalRoute.POST(
    request('/api/billing/portal', { method: 'POST', body: '{}' }),
  );
  assert.equal(denied.status, 401);

  state.session = webSession;
  state.sameOrigin = false;
  const forbidden = await portalRoute.POST(
    request('/api/billing/portal', { method: 'POST', body: '{}' }),
  );
  assert.equal(forbidden.status, 403);

  state.sameOrigin = true;
  const badJson = await portalRoute.POST(
    request('/api/billing/portal', { method: 'POST', body: '{' }),
  );
  assert.equal(badJson.status, 400);

  // 空请求体允许，未配置返回 503
  const unconfigured = await portalRoute.POST(
    request('/api/billing/portal', { method: 'POST' }),
  );
  assert.equal(unconfigured.status, 503);
  assert.equal((await unconfigured.json()).error, 'billing_not_configured');

  state.session = mobileSession;
  state.sameOrigin = false;
  const mobile = await portalRoute.POST(
    request('/api/billing/portal', {
      method: 'POST',
      headers: { authorization: 'Bearer token' },
      body: JSON.stringify({ locale: 'zh-hans' }),
    }),
  );
  assert.equal(mobile.status, 503);
});

test('webhook: 未配置 503；签名缺失/错误 400；合法签名 200 且重复事件幂等', async () => {
  const payload = JSON.stringify({
    id: 'evt_route_1',
    type: 'ping',
    created: Math.floor(Date.now() / 1000),
    data: { object: {} },
  });

  const unconfigured = await webhookRoute.POST(
    request('/api/billing/webhook', { method: 'POST', body: payload }),
  );
  assert.equal(unconfigured.status, 503);
  assert.equal((await unconfigured.json()).error, 'webhook_not_configured');

  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_route_test';
  const missing = await webhookRoute.POST(
    request('/api/billing/webhook', { method: 'POST', body: payload }),
  );
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).error, 'invalid_signature');

  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', 'whsec_route_test')
    .update(`${timestamp}.${payload}`)
    .digest('hex');
  const headers = {
    'content-type': 'application/json',
    'stripe-signature': `t=${timestamp},v1=${signature}`,
  };

  const ok = await webhookRoute.POST(
    request('/api/billing/webhook', { method: 'POST', headers, body: payload }),
  );
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { received: true });
  assert.equal(state.processed.has('evt_route_1'), true);

  const duplicate = await webhookRoute.POST(
    request('/api/billing/webhook', { method: 'POST', headers, body: payload }),
  );
  assert.equal(duplicate.status, 200);
  assert.equal(state.processed.size, 1);

  const invalidEventPayload = '{"bad":true}';
  const invalidEventSignature = createHmac('sha256', 'whsec_route_test')
    .update(`${timestamp}.${invalidEventPayload}`)
    .digest('hex');
  const invalidEvent = await webhookRoute.POST(
    request('/api/billing/webhook', {
      method: 'POST',
      headers: { ...headers, 'stripe-signature': `t=${timestamp},v1=${invalidEventSignature}` },
      body: invalidEventPayload,
    }),
  );
  assert.equal(invalidEvent.status, 400);
  assert.equal((await invalidEvent.json()).error, 'invalid_event');
});

test('checkout: 按用户限流，超限返回 429 与 Retry-After', async () => {
  state.session = webSession;
  const headers = { 'content-type': 'application/json' };
  const body = JSON.stringify({ interval: 'month' });
  for (let i = 0; i < 10; i += 1) {
    const res = await checkoutRoute.POST(request('/api/billing/checkout', { method: 'POST', headers, body }));
    assert.equal(res.status, 503);
  }
  const blocked = await checkoutRoute.POST(request('/api/billing/checkout', { method: 'POST', headers, body }));
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('cache-control'), 'no-store');
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  assert.equal((await blocked.json()).error, 'rate_limited');
});

test('portal: 按用户限流，超限返回 429 与 Retry-After', async () => {
  state.session = mobileSession;
  for (let i = 0; i < 20; i += 1) {
    const res = await portalRoute.POST(request('/api/billing/portal', { method: 'POST', body: '{}' }));
    assert.equal(res.status, 503);
  }
  const blocked = await portalRoute.POST(request('/api/billing/portal', { method: 'POST', body: '{}' }));
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  assert.equal((await blocked.json()).error, 'rate_limited');
});
