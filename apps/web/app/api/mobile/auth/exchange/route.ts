/**
 * App 登录第三步：用一次性授权码 + PKCE verifier 换取**独立移动会话 token** 与用户信息。
 * 授权码必须来自已获用户 POST 明确批准的请求且只能使用一次；
 * 服务端只保存移动 token 的哈希（mobile_sessions），不返回也不复用 Web 会话 token。
 */
import { isLocale } from '@lucky/content';
import { cleanupExpiredMobileAuth, exchangeMobileAuthCode, MobileAuthError } from '@lucky/api/mobile-auth';
import type { MobileUser, SupportedLocale } from '@lucky/api';
import { AUTH_BODY_LIMIT } from '@lucky/api/http-security';
import { errorResponse, NO_STORE_HEADERS, readJsonBody, serverErrorResponse } from '@/lib/api-auth';
import { mobileAuthStore } from '@/lib/mobile-auth-db';
import { pool } from '@/lib/db';

export const dynamic = 'force-dynamic';

interface UserRow {
  id: string;
  name: string;
  email: string;
  image: string | null;
  locale: string | null;
}

export async function POST(request: Request) {
  const parsed = await readJsonBody(request, AUTH_BODY_LIMIT);
  if (!parsed.ok) {
    return parsed.status === 413 ? errorResponse(413, 'payload_too_large') : errorResponse(400, 'invalid_request');
  }
  try {
    const result = await exchangeMobileAuthCode(mobileAuthStore, parsed.body);
    await cleanupExpiredMobileAuth(mobileAuthStore).catch(() => undefined);
    const { rows } = await pool.query<UserRow>('SELECT id, name, email, image, locale FROM "user" WHERE id = $1 LIMIT 1', [
      result.userId,
    ]);
    const row = rows[0];
    if (!row) return errorResponse(401, 'invalid_session');
    const locale: SupportedLocale = row.locale && isLocale(row.locale) ? row.locale : result.locale;
    const user: MobileUser = {
      id: row.id,
      name: row.name,
      email: row.email,
      image: row.image ?? null,
      locale,
    };
    return Response.json(
      { token: result.token, expiresAt: result.sessionExpiresAt, user },
      { headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    if (error instanceof MobileAuthError) return errorResponse(error.status, error.code);
    return serverErrorResponse();
  }
}
