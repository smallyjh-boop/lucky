/**
 * Stripe Webhook 公开端点：不依赖 Web 会话。
 * 读取原始请求体并校验 Stripe-Signature（STRIPE_WEBHOOK_SECRET），按事件幂等更新 subscriptions。
 * 签名失败 400；未配置密钥 503；内部错误只返回通用 500，不泄露敏感信息。
 */
import {
  handleStripeWebhookEvent,
  isStripeEventLike,
  readBillingConfig,
  verifyStripeSignature,
} from '@lucky/api/billing';
import { readTextBodyLimited } from '@lucky/api/http-security';
import { errorResponse, NO_STORE_HEADERS, serverErrorResponse } from '@/lib/api-auth';
import { billingStore } from '@/lib/billing-db';

export const dynamic = 'force-dynamic';

const WEBHOOK_BODY_LIMIT = 512 * 1024;

export async function POST(request: Request) {
  try {
    const config = readBillingConfig(process.env);
    if (!config.webhookSecret) return errorResponse(503, 'webhook_not_configured');

    const raw = await readTextBodyLimited(request, WEBHOOK_BODY_LIMIT);
    if (!raw.ok) {
      return raw.reason === 'too_large' ? errorResponse(413, 'payload_too_large') : errorResponse(400, 'invalid_body');
    }

    const signature = request.headers.get('stripe-signature');
    if (!verifyStripeSignature(raw.text, signature, config.webhookSecret)) {
      return errorResponse(400, 'invalid_signature');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.text) as unknown;
    } catch {
      return errorResponse(400, 'invalid_body');
    }
    if (!isStripeEventLike(parsed)) return errorResponse(400, 'invalid_event');

    await handleStripeWebhookEvent(billingStore, parsed, config);
    return Response.json({ received: true }, { headers: NO_STORE_HEADERS });
  } catch {
    return serverErrorResponse();
  }
}
