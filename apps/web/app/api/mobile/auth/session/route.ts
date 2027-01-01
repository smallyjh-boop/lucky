/** App 校验收取的会话是否仍然有效（会话过期或被登出时返回 401） */
import { isLocale } from '@lucky/content';
import type { MobileUser } from '@lucky/api';
import { errorResponse, getRequestSession, NO_STORE_HEADERS, unauthorizedResponse } from '@/lib/api-auth';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const session = await getRequestSession(request);
  if (!session) return unauthorizedResponse();
  if (session.session.expiresAt && new Date(session.session.expiresAt).getTime() <= Date.now()) {
    return errorResponse(401, 'session_expired');
  }
  const { user } = session;
  const payload: MobileUser = {
    id: user.id,
    name: user.name,
    email: user.email,
    image: user.image ?? null,
    locale: user.locale && isLocale(user.locale) ? user.locale : 'th',
  };
  return Response.json({ user: payload }, { headers: NO_STORE_HEADERS });
}
