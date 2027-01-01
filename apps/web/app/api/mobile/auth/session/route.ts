/** App 校验移动会话是否仍然有效（过期或被登出返回 401）；只接受独立移动会话 Bearer token */
import { isLocale } from '@lucky/content';
import type { MobileUser } from '@lucky/api';
import { getRequestSession, NO_STORE_HEADERS, serverErrorResponse, unauthorizedResponse } from '@/lib/api-auth';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const session = await getRequestSession(request);
    if (!session || session.kind !== 'mobile') return unauthorizedResponse();
    const { user } = session;
    const payload: MobileUser = {
      id: user.id,
      name: user.name,
      email: user.email,
      image: user.image ?? null,
      locale: isLocale(user.locale) ? user.locale : 'th',
    };
    return Response.json({ user: payload }, { headers: NO_STORE_HEADERS });
  } catch {
    return serverErrorResponse();
  }
}
