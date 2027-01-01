/**
 * 浏览器事务绑定：App 用 openAuthSessionAsync 打开系统浏览器时先访问这里。
 * 校验 state 与绑定值后写入 HttpOnly + SameSite=Lax（生产 HTTPS 加 Secure）Cookie，
 * 再跳转到登录页。绑定值只在数据库保存哈希。
 */
import { verifyMobileAuthRequest } from '@lucky/api/mobile-auth';
import { mobileAuthStore } from '@/lib/mobile-auth-db';
import {
  buildMobileAuthCookie,
  genericAuthErrorResponse,
  redirectResponse,
} from '@/lib/mobile-auth-http';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const state = url.searchParams.get('state') ?? '';
    const binding = url.searchParams.get('bind') ?? '';
    const record = await verifyMobileAuthRequest(mobileAuthStore, { state, binding });
    if (!record) return genericAuthErrorResponse();
    const location = `/${record.locale}/login?mobile=${encodeURIComponent(state)}`;
    return redirectResponse(location, 302, [buildMobileAuthCookie(binding, request)]);
  } catch {
    return genericAuthErrorResponse();
  }
}
