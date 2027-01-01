/** App 登录第一步：创建一次性待登录请求（state + PKCE challenge），返回 Web 登录页地址 */
import { createMobileAuthRequest, MobileAuthError, parseRedirectAllowlist } from '@lucky/api/mobile-auth';
import { errorResponse, NO_STORE_HEADERS, readJsonBody } from '@/lib/api-auth';
import { mobileAuthStore } from '@/lib/mobile-auth-db';

export const dynamic = 'force-dynamic';

function siteBaseUrl(request: Request): string {
  const configured = process.env.BETTER_AUTH_URL ?? process.env.NEXT_PUBLIC_SITE_URL;
  return (configured ?? new URL(request.url).origin).replace(/\/$/, '');
}

export async function POST(request: Request) {
  const parsed = await readJsonBody(request);
  if (!parsed.ok) return errorResponse(400, 'invalid_request');
  try {
    const allowlist = parseRedirectAllowlist(process.env.MOBILE_AUTH_REDIRECT_URIS);
    const { state, locale } = await createMobileAuthRequest(mobileAuthStore, parsed.body, { allowlist });
    const loginUrl = `${siteBaseUrl(request)}/${locale}/login?mobile=${encodeURIComponent(state)}`;
    return Response.json({ state, loginUrl }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    if (error instanceof MobileAuthError) return errorResponse(error.status, error.code);
    throw error;
  }
}
