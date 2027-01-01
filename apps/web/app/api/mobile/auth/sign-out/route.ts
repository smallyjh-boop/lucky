/** App 退出登录：删除服务端会话（Bearer token 失效），App 端同时清掉安全存储 */
import { NO_STORE_HEADERS } from '@/lib/api-auth';
import { auth } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    await auth.api.signOut({ headers: request.headers });
  } catch {
    // 会话已经过期或不存在时仍然返回成功，App 端只需清掉本地存储
  }
  return Response.json({ ok: true }, { headers: NO_STORE_HEADERS });
}
