/**
 * 创建 Stripe Checkout Session：登录校验 +（Web）同源校验 + 请求体限制 + interval/price 白名单。
 * 返回 { url } 供 Web 跳转或 App 用 WebBrowser 打开；未配置密钥返回 503。
 */
import {
  createBillingCheckout,
  isStripeConfigured,
  readBillingConfig,
  StripeBillingClient,
} from '@lucky/api/billing';
import { AUTH_BODY_LIMIT } from '@lucky/api/http-security';
import {
  errorResponse,
  forbiddenOriginResponse,
  getRequestSession,
  isRequestSameOrigin,
  NO_STORE_HEADERS,
  readJsonBody,
  serverErrorResponse,
  unauthorizedResponse,
} from '@/lib/api-auth';
import { billingStore } from '@/lib/billing-db';
import { billingCheckoutRateLimiter } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const session = await getRequestSession(request);
    if (!session) return unauthorizedResponse();
    // Cookie 会话写请求必须同源；App 的 Bearer 请求不受浏览器 CSRF 影响
    if (session.kind === 'web' && !isRequestSameOrigin(request)) return forbiddenOriginResponse();

    const throttle = billingCheckoutRateLimiter.check(session.user.id);
    if (!throttle.allowed) {
      return errorResponse(429, 'rate_limited', { 'Retry-After': String(throttle.retryAfterSeconds) });
    }

    const parsed = await readJsonBody(request, AUTH_BODY_LIMIT);
    if (!parsed.ok) {
      return parsed.status === 413 ? errorResponse(413, 'payload_too_large') : errorResponse(400, 'invalid_body');
    }

    const config = readBillingConfig(process.env);
    const secretKey = config.secretKey;
    if (!isStripeConfigured(config) || !secretKey) return errorResponse(503, 'billing_not_configured');

    const result = await createBillingCheckout({
      user: {
        id: session.user.id,
        email: session.user.email,
        name: session.user.name,
        locale: session.user.locale,
      },
      source: session.kind,
      rawBody: parsed.body,
      config,
      store: billingStore,
      client: new StripeBillingClient({ secretKey }),
    });
    if (!result.ok) return errorResponse(result.status, result.error);
    return Response.json({ url: result.value.url }, { headers: NO_STORE_HEADERS });
  } catch {
    return serverErrorResponse();
  }
}
