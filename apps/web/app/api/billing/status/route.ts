/** 订阅状态：同时支持 Web Cookie 会话与 App 移动会话 Bearer；未配置 Stripe 时优雅返回 configured=false */
import { buildBillingStatus, readBillingConfig } from '@lucky/api/billing';
import {
  getRequestSession,
  NO_STORE_HEADERS,
  serverErrorResponse,
  unauthorizedResponse,
} from '@/lib/api-auth';
import { billingStore } from '@/lib/billing-db';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const session = await getRequestSession(request);
    if (!session) return unauthorizedResponse();
    const config = readBillingConfig(process.env);
    const subscription = await billingStore.getLatestSubscription(session.user.id);
    return Response.json(buildBillingStatus(config, subscription), { headers: NO_STORE_HEADERS });
  } catch {
    return serverErrorResponse();
  }
}
