/**
 * App 登录授权确认（仅 POST）：
 * 用户在确认页点击「授权登录该 App」提交表单后才会来到这里。
 * 依次校验同源、浏览器事务绑定 Cookie、state、CSRF 与 Web 会话，
 * 原子批准并消费 state，签发一次性短时授权码，303 跳转到 App 深链。
 * 深链里只有授权码和 state，不包含任何会话 token。
 * 任何 state/过期/Cookie/CSRF 失败都返回同一个通用错误，不泄露细节。
 */
import {
  buildMobileDeepLink,
  cleanupExpiredMobileAuth,
  issueMobileAuthCode,
  MobileAuthError,
  verifyMobileAuthCsrfToken,
  verifyMobileAuthRequest,
} from '@lucky/api/mobile-auth';
import { CONSENT_BODY_LIMIT } from '@lucky/api/http-security';
import {
  errorResponse,
  forbiddenOriginResponse,
  getWebSession,
  isRequestSameOrigin,
  readFormBody,
  serverErrorResponse,
} from '@/lib/api-auth';
import { mobileAuthStore } from '@/lib/mobile-auth-db';
import {
  clearMobileAuthCookie,
  genericAuthErrorResponse,
  getMobileAuthCookie,
  redirectResponse,
} from '@/lib/mobile-auth-http';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    if (!isRequestSameOrigin(request)) return forbiddenOriginResponse();

    const parsed = await readFormBody(request, CONSENT_BODY_LIMIT);
    if (!parsed.ok) {
      return parsed.status === 413 ? errorResponse(413, 'payload_too_large') : genericAuthErrorResponse();
    }
    const state = parsed.params.get('state') ?? '';
    const csrf = parsed.params.get('csrf') ?? '';
    const binding = getMobileAuthCookie(request);
    if (!binding) return genericAuthErrorResponse();

    const pending = await verifyMobileAuthRequest(mobileAuthStore, { state, binding });
    if (!pending) return genericAuthErrorResponse();
    if (!verifyMobileAuthCsrfToken(binding, state, csrf)) return genericAuthErrorResponse();

    const session = await getWebSession(request);
    if (!session) {
      return redirectResponse(`/${pending.locale}/login?mobile=${encodeURIComponent(state)}`, 303);
    }

    try {
      const issued = await issueMobileAuthCode(mobileAuthStore, {
        state,
        binding,
        csrf,
        userId: session.user.id,
        deviceInfo: pending.deviceInfo,
      });
      await cleanupExpiredMobileAuth(mobileAuthStore).catch(() => undefined);
      return redirectResponse(buildMobileDeepLink(issued.redirectUri, issued.code, state), 303, [
        clearMobileAuthCookie(request),
      ]);
    } catch (error) {
      if (error instanceof MobileAuthError) return genericAuthErrorResponse();
      return serverErrorResponse();
    }
  } catch {
    return serverErrorResponse();
  }
}
