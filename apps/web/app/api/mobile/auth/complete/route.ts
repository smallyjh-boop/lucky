/**
 * App 登录回调：用户在 Web 登录页完成 Google / LINE / 测试账号登录后跳到这里。
 * 校验 Web 会话 → 消费 state → 生成一次性短时授权码 → 302 到 App 深链。
 * 深链里只有授权码和 state，不包含 Better Auth 的长期会话 token。
 */
import { isLocale } from '@lucky/content';
import {
  buildMobileDeepLink,
  issueMobileAuthCode,
  MobileAuthError,
  sha256Hex,
} from '@lucky/api/mobile-auth';
import type { SupportedLocale } from '@lucky/api';
import { getRequestSession, NO_STORE_HEADERS } from '@/lib/api-auth';
import { mobileAuthStore } from '@/lib/mobile-auth-db';

export const dynamic = 'force-dynamic';

function redirectTo(location: string): Response {
  return new Response(null, { status: 302, headers: { Location: location, ...NO_STORE_HEADERS } });
}

function localeFrom(userLocale: unknown, fallback: SupportedLocale = 'th'): SupportedLocale {
  return typeof userLocale === 'string' && isLocale(userLocale) ? userLocale : fallback;
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const state = url.searchParams.get('state') ?? '';
  const session = await getRequestSession(request);

  if (!session) {
    // 尚未登录：保留 state 跳回登录页；登录页完成后会再回到这里。state 无效则回登录页报错
    const pending = state ? await mobileAuthStore.peekRequest(sha256Hex(state), new Date()).catch(() => null) : null;
    if (pending) return redirectTo(`/${pending.locale}/login?mobile=${encodeURIComponent(state)}`);
    return redirectTo('/th/login?error=1');
  }

  const fallbackLocale = localeFrom(session.user.locale);
  try {
    const { code, redirectUri } = await issueMobileAuthCode(mobileAuthStore, {
      state,
      userId: session.user.id,
      sessionToken: session.session.token,
      sessionExpiresAt: new Date(session.session.expiresAt),
    });
    return redirectTo(buildMobileDeepLink(redirectUri, code, state));
  } catch (error) {
    if (error instanceof MobileAuthError) {
      return redirectTo(`/${fallbackLocale}/login?error=1`);
    }
    throw error;
  }
}
