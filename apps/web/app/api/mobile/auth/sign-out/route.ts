/**
 * App 退出登录：只撤销当前移动会话（按 token 哈希更新 mobile_sessions.revoked_at），
 * 绝不调用 Better Auth signOut / 不触碰同一账号的 Web 浏览器会话。
 * 没有有效 token 或会话已失效时同样返回成功，App 清掉本地安全存储即可。
 */
import { revokeMobileSession } from '@lucky/api/mobile-auth';
import { NO_STORE_HEADERS, serverErrorResponse } from '@/lib/api-auth';
import { mobileAuthStore } from '@/lib/mobile-auth-db';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const authorization = request.headers.get('authorization');
    if (authorization) {
      await revokeMobileSession(mobileAuthStore, authorization).catch(() => false);
    }
    return Response.json({ ok: true }, { headers: NO_STORE_HEADERS });
  } catch {
    return serverErrorResponse();
  }
}
