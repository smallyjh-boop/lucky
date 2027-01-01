/** 创建 Stripe Billing Portal Session（管理 / 取消订阅）；登录后调用，返回 { url } */
import { createBillingPortal, readBillingConfig, StripeBillingClient } from '@lucky/api/billing';
import { AUTH_BODY_LIMIT, readTextBodyLimited } from '@lucky/api/http-security';
import {
  errorResponse,
  forbiddenOriginResponse,
  getRequestSession,
  isRequestSameOrigin,
  NO_STORE_HEADERS,
  serverErrorResponse,
  unauthorizedResponse,
} from '@/lib/api-auth';
import { billingStore } from '@/lib/billing-db';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const session = await getRequestSession(request);
    if (!session) return unauthorizedResponse();
    if (session.kind === 'web' && !isRequestSameOrigin(request)) return forbiddenOriginResponse();

    // 允许空请求体（默认语言取账号设置）或 JSON { locale }
    const raw = await readTextBodyLimited(request, AUTH_BODY_LIMIT);
    if (!raw.ok) {
      return raw.reason === 'too_large' ? errorResponse(413, 'payload_too_large') : errorResponse(400, 'invalid_body');
    }
    let body: unknown = {};
    if (raw.text.trim().length > 0) {
      try {
        body = JSON.parse(raw.text) as unknown;
      } catch {
        return errorResponse(400, 'invalid_body');
      }
    }

    const config = readBillingConfig(process.env);
    if (!config.secretKey) return errorResponse(503, 'billing_not_configured');

    const result = await createBillingPortal({
      user: {
        id: session.user.id,
        email: session.user.email,
        name: session.user.name,
        locale: session.user.locale,
      },
      source: session.kind,
      rawBody: body,
      config,
      store: billingStore,
      client: new StripeBillingClient({ secretKey: config.secretKey }),
    });
    if (!result.ok) return errorResponse(result.status, result.error);
    return Response.json({ url: result.value.url }, { headers: NO_STORE_HEADERS });
  } catch {
    return serverErrorResponse();
  }
}
