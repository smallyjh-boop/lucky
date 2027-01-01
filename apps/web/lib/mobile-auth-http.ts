/** 移动登录浏览器流程的服务端小工具：Cookie、站点地址、重定向与统一错误响应 */
import { MOBILE_AUTH_COOKIE_NAME } from '@lucky/api/mobile-auth';
import { getCookieValue } from '@lucky/api/http-security';
import { NO_STORE_HEADERS } from './api-auth';

export const MOBILE_AUTH_COOKIE_MAX_AGE_SECONDS = 10 * 60;

export function siteBaseUrl(request: Request): string {
  const configured = process.env.BETTER_AUTH_URL ?? process.env.NEXT_PUBLIC_SITE_URL;
  if (configured) return configured.replace(/\/$/, '');
  try {
    return new URL(request.url).origin;
  } catch {
    return '';
  }
}

/** 仅在 HTTPS / 生产环境给 Cookie 加 Secure；内网 http 测试版仍可正常工作 */
export function isSecureRequest(request: Request): boolean {
  const configured = process.env.BETTER_AUTH_URL ?? process.env.NEXT_PUBLIC_SITE_URL;
  if (configured) {
    try {
      if (new URL(configured).protocol === 'https:') return true;
    } catch {
      // 配置无效时继续按请求判断
    }
  }
  const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  if (forwardedProto === 'https') return true;
  try {
    return new URL(request.url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function buildMobileAuthCookie(binding: string, request: Request): string {
  const parts = [
    `${MOBILE_AUTH_COOKIE_NAME}=${binding}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${MOBILE_AUTH_COOKIE_MAX_AGE_SECONDS}`,
  ];
  if (isSecureRequest(request)) parts.push('Secure');
  return parts.join('; ');
}

export function clearMobileAuthCookie(request: Request): string {
  const parts = [`${MOBILE_AUTH_COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isSecureRequest(request)) parts.push('Secure');
  return parts.join('; ');
}

export function getMobileAuthCookie(request: Request): string | null {
  return getCookieValue(request.headers.get('cookie'), MOBILE_AUTH_COOKIE_NAME);
}

export function redirectResponse(location: string, status: 302 | 303 = 302, cookies: string[] = []): Response {
  const headers = new Headers();
  headers.set('Location', location);
  headers.set('Cache-Control', 'no-store');
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(null, { status, headers });
}

/** state 无效/过期/Cookie 不匹配/CSRF 失败统一返回同一个错误，不泄露具体原因 */
export function genericAuthErrorResponse(): Response {
  return Response.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE_HEADERS });
}
