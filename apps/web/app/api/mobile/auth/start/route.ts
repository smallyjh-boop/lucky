/**
 * App 登录第一步：创建一次性待登录请求（state + PKCE challenge + 浏览器事务绑定），
 * 返回经过 /api/mobile/auth/bind 写入 HttpOnly 绑定 Cookie 的登录页地址。
 * 匿名接口按 IP 限流，并顺带清理过期的授权请求/授权码。
 */
import {
  cleanupExpiredMobileAuth,
  createMobileAuthRequest,
  MobileAuthError,
  parseRedirectAllowlist,
} from '@lucky/api/mobile-auth';
import { AUTH_BODY_LIMIT, clientIpFromHeaders } from '@lucky/api/http-security';
import { errorResponse, NO_STORE_HEADERS, readJsonBody, serverErrorResponse } from '@/lib/api-auth';
import { mobileAuthStore } from '@/lib/mobile-auth-db';
import { buildMobileAuthCookie, siteBaseUrl } from '@/lib/mobile-auth-http';
import { mobileAuthStartRateLimiter } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const ip = clientIpFromHeaders(request.headers, process.env.MOBILE_AUTH_TRUSTED_PROXY_SECRET);
  const limit = mobileAuthStartRateLimiter.check(ip);
  if (!limit.allowed) {
    return errorResponse(429, 'rate_limited', { 'Retry-After': String(limit.retryAfterSeconds) });
  }

  const parsed = await readJsonBody(request, AUTH_BODY_LIMIT);
  if (!parsed.ok) {
    return parsed.status === 413 ? errorResponse(413, 'payload_too_large') : errorResponse(400, 'invalid_request');
  }

  try {
    await cleanupExpiredMobileAuth(mobileAuthStore).catch(() => undefined);
    const allowlist = parseRedirectAllowlist(process.env.MOBILE_AUTH_REDIRECT_URIS);
    const { state, binding } = await createMobileAuthRequest(mobileAuthStore, parsed.body, { allowlist });
    const loginUrl = `${siteBaseUrl(request)}/api/mobile/auth/bind?state=${encodeURIComponent(state)}&bind=${encodeURIComponent(binding)}`;
    const response = Response.json({ state, loginUrl }, { headers: NO_STORE_HEADERS });
    // 浏览器直接调用 start 时也会拿到绑定 Cookie；App 原生 fetch 会在浏览器打开 bind 时由 bind 路由再次写入
    response.headers.append('Set-Cookie', buildMobileAuthCookie(binding, request));
    return response;
  } catch (error) {
    if (error instanceof MobileAuthError) return errorResponse(error.status, error.code);
    return serverErrorResponse();
  }
}
